import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/catalogFixtures'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { buildClaimableUserTaskDefinitionPayload, createWorkflowDefinitionFixture, deleteWorkflowDefinitionIfExists, cancelWorkflowInstanceIfExists, pollWorkflowInstance, findInstanceUserTask, startWorkflowInstanceFixture, type UserTaskDetail } from '@open-mercato/core/modules/core/__integration__/helpers/workflowsFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createApiKeyFixture } from '@open-mercato/core/helpers/integration/apiKeysFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectId } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'

/**
 * TC-WF-030: Checkout demo reaches customer information
 *
 * Guards issue #4179 end-to-end on whatever state the tenant is in:
 * - Fresh installs have no persisted `workflows.checkout-demo` row; the runtime
 *   handlers resolve the virtual code definition via the code-registry fallback
 *   in `findDefinitionForInstance`.
 * - Upgraded tenants keep their persisted legacy row, repaired in place by
 *   Migration20260715120000 to match the maintained self-contained payload.
 * The test deliberately does NOT materialize a DB row first — that would mask
 * the cold-start path a new install actually exercises.
 */

type StartResponse = {
  data?: { instance?: { id?: string } }
}

test.describe('TC-WF-030: Checkout demo regression', () => {
  test('persisted Customer Information task belongs to the authenticated starter and only they can complete it', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const features = ['workflows.definitions.view', 'workflows.instances.view', 'workflows.instances.create',
      'workflows.tasks.view', 'workflows.tasks.complete']
    const actors: ScopedActor[] = []
    let customerId: string | null = null
    let productId: string | null = null
    let instanceId: string | null = null
    const stamp = Date.now()
    try {
      const starter = await createMinimalRoleUser(request, { features, label: 'checkout-starter' })
      actors.push(starter)
      const other = await createMinimalRoleUser(request, { features, label: 'checkout-other' })
      actors.push(other)
      expect(other.homeOrgId).toBe(starter.homeOrgId)
      expect(other.userId).not.toBe(starter.userId)
      customerId = await createCompanyFixture(request, adminToken, `QA Checkout Owner ${stamp}`)
      productId = await createProductFixture(request, adminToken, { title: `QA Checkout Owner ${stamp}`, sku: `QA-OWNER-${stamp}` })
      instanceId = await startWorkflowInstanceFixture(request, starter.token, {
        workflowId: 'workflows.checkout-demo',
        metadata: { initiatedBy: other.userId },
        initialContext: {
          customerId, customer: { id: customerId, name: 'QA Checkout', email: 'checkout@example.com' },
          cartId: `qa-cart-${stamp}`, currency: 'USD',
          cart: { items: [{ id: productId, name: 'QA product', quantity: 1 }], itemCount: 1, currency: 'USD' },
          payment: { id: `qa-payment-${stamp}`, methodId: 'pm_demo_visa', method: 'Credit Card' },
        },
      })
      const pending = await findInstanceUserTask(request, starter.token, instanceId)
      const taskId = expectId(pending?.id, 'Checkout should persist a Customer Information task')
      const taskPath = `/api/workflows/tasks/${encodeURIComponent(taskId)}`
      const readTask = async () => {
        const response = await apiRequest(request, 'GET', taskPath, { token: starter.token })
        expect(response.status()).toBe(200)
        return (await readJsonSafe<{ data?: UserTaskDetail }>(response))?.data
      }
      const persisted = await readTask()
      expect(persisted?.stepId).toBe('customer_info')
      expect(persisted?.workflowInstanceId).toBe(instanceId)
      expect(persisted?.assignedTo).toBe(starter.userId)
      expect(persisted?.status).toBe('PENDING')
      const formData = { fullName: 'QA Checkout', email: 'checkout@example.com', phone: '123456789', comment: 'Ownership regression' }
      const denied = await apiRequest(request, 'POST', `${taskPath}/complete`, { token: other.token, data: { formData } })
      expect(denied.status()).toBe(404)
      expect((await readTask())?.status).toBe('PENDING')
      const completed = await apiRequest(request, 'POST', `${taskPath}/complete`, { token: starter.token, data: { formData } })
      expect(completed.status()).toBe(200)
      const reloaded = await readTask()
      expect(reloaded?.status).toBe('COMPLETED')
      expect(reloaded?.completedBy).toBe(starter.userId)
      expect(reloaded?.formData).toMatchObject(formData)
    } finally {
      await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', customerId)
      for (const actor of actors.reverse()) await actor.cleanup()
    }
  })

  test('an API-key starter keeps audit identity and leaves a role-claimable human task', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const humanId = getTokenScope(token).userId
    const base = buildClaimableUserTaskDefinitionPayload(Date.now(), '-api-key')
    const definition = { ...base, definition: { ...base.definition, steps: base.definition.steps.map((step) =>
      step.stepId === 'review' ? { ...step, userTaskConfig: {
        ...step.userTaskConfig, assignedTo: '{{workflow.initiatedBy}}', assignedToRoles: ['admin'],
      } } : step,
    ) } }
    let definitionId: string | null = null
    let instanceId: string | null = null
    let keyId: string | null = null
    try {
      definitionId = await createWorkflowDefinitionFixture(request, token, definition)
      const key = await createApiKeyFixture(request, token, `QA workflow machine ${Date.now()}`, ['admin'])
      keyId = key.id
      expect(key.secret.length).toBeGreaterThan(0)
      await withCredentialIsolatedRequest(async (isolated) => {
        const response = await isolated.post('/api/workflows/instances', {
          headers: { authorization: `ApiKey ${key.secret}` },
          data: { workflowId: definition.workflowId, metadata: { initiatedBy: humanId } },
        })
        expect(response.status()).toBe(201)
        const body = await readJsonSafe<{ data?: { instance?: { id: string; metadata?: { initiatedBy?: string } } } }>(response)
        instanceId = expectId(body?.data?.instance?.id, 'Machine workflow instance created')
        expect(body?.data?.instance?.metadata?.initiatedBy).toBe(`api_key:${key.id}`)
      })
      const pending = await findInstanceUserTask(request, token, expectId(instanceId, 'Instance id'), { statuses: ['PENDING'] })
      const taskId = expectId(pending?.id, 'Role-queue task created')
      const taskPath = `/api/workflows/tasks/${taskId}`
      const readTask = async () => {
        const response = await apiRequest(request, 'GET', taskPath, { token })
        expect(response.status()).toBe(200)
        return (await readJsonSafe<{ data?: UserTaskDetail & { assignedToRoles?: string[]; claimedBy?: string } }>(response))?.data
      }
      expect(await readTask()).toMatchObject({ assignedTo: null, assignedToRoles: ['admin'], status: 'PENDING' })
      const claim = await apiRequest(request, 'POST', `${taskPath}/claim`, { token })
      expect(claim.status()).toBe(200)
      expect(await readTask()).toMatchObject({ claimedBy: humanId, status: 'IN_PROGRESS' })
    } finally {
      try {
        await cancelWorkflowInstanceIfExists(request, token, instanceId)
        await deleteWorkflowDefinitionIfExists(request, token, definitionId)
      } finally {
        if (keyId) {
          const response = await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, { token })
          expect(response.ok()).toBe(true)
        }
      }
    }
  })

  test('checkout advances past Cart Validation without an external inventory webhook', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const customerName = `QA Checkout Customer ${stamp}`
    const productTitle = `QA Checkout Product ${stamp}`
    let customerId: string | null = null
    let productId: string | null = null
    let instanceId: string | null = null

    try {
      customerId = await createCompanyFixture(request, token, customerName)
      productId = await createProductFixture(request, token, {
        title: productTitle,
        sku: `QA-CHECKOUT-${stamp}`,
      })

      await login(page, 'admin')
      await page.goto('/checkout-demo')

      await page.locator('#customer-select').click()
      await page.getByRole('option', { name: customerName, exact: true }).click()

      await page.locator('#product-select').click()
      await page.getByRole('option', { name: new RegExp(`^${productTitle}\\b`) }).click()

      const startButton = page.getByRole('button', { name: 'Start Checkout Workflow', exact: true })
      await expect(startButton).toBeEnabled()
      const [startResponse] = await Promise.all([
        page.waitForResponse((response) =>
          response.url().endsWith('/api/workflows/instances')
          && response.request().method() === 'POST'),
        startButton.click(),
      ])
      expect(startResponse.status()).toBe(201)
      const started = await startResponse.json() as StartResponse
      instanceId = started?.data?.instance?.id ?? null
      const startedInstanceId = expectId(instanceId, 'Checkout demo should return a started workflow instance id')

      // Every checkout-demo transition is `trigger: 'auto'`, so the executor walks
      // START -> Cart Validation -> Customer Information on its own and parks on the
      // USER_TASK. The demo's manual progression is only a fallback for a stalled
      // executor, and it must be driven off the *server's* current step: clicking it
      // against a page that still renders the previous step advances the instance one
      // step too far, skipping the user task and leaving the run paused on payment
      // confirmation — the race that made this spec flaky in CI.
      const advanceButton = page.getByRole('button', { name: 'Advance to Next Step →', exact: true })
      const stepsBeforeCustomerInfo = new Set(['start', 'cart_validation'])

      // Poll budgets stay well inside the spec's 20 s timeout: they only elapse in full
      // when the executor really has stalled, which is exactly when the manual fallback
      // is supposed to fire. A healthy run leaves `start`/`cart_validation` in well
      // under a second and never waits.
      const stallBudgetsMs = [4_000, 3_000]

      for (let attempt = 0; attempt < stallBudgetsMs.length; attempt += 1) {
        const snapshot = await pollWorkflowInstance(
          request,
          token,
          startedInstanceId,
          (instance) => !stepsBeforeCustomerInfo.has(instance.currentStepId ?? ''),
          // The elapsed budget IS the signal here — it means the executor
          // stalled and the manual fallback below should fire — so this is the
          // one caller that reads the last snapshot instead of throwing.
          { timeoutMs: stallBudgetsMs[attempt], onTimeout: 'returnLast' },
        )
        if (!stepsBeforeCustomerInfo.has(snapshot?.currentStepId ?? '')) break
        await expect(advanceButton).toBeVisible()
        await Promise.all([
          page.waitForResponse((response) =>
            response.url().includes(`/api/workflows/instances/${startedInstanceId}/advance`)
            && response.request().method() === 'POST'),
          advanceButton.click(),
        ])
      }

      await expect(page.getByRole('heading', { name: 'Customer Information Required', exact: true })).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Order Failed' })).toHaveCount(0)
      await expect(page.getByText(/CALL_WEBHOOK rejected unsafe URL|reason=invalid_url/)).toHaveCount(0)
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteCatalogProductIfExists(request, token, productId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', customerId)
    }
  })
})
