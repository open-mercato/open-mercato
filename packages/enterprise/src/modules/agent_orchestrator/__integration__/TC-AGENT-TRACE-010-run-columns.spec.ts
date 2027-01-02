import { expect, test, type Page } from '@playwright/test'
import { randomInt } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteAgentOrchestratorRowsForOrganization,
  insertAgentRunFixtures,
  stampAgentRunColumns,
} from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-TRACE-010: promoted run-level columns on `agent_runs`.
 *
 * Verifies:
 * 1. `GET /api/agent_orchestrator/runs` projects the promoted columns and filters
 *    `entryPoint`, `correlationId`, `invokerUserId` and `integrityOutcome` on them,
 *    org-scoped.
 * 2. The `needs-review` and `not-applicable` facets read `integrity_outcome`.
 * 3. Malformed filters are rejected with HTTP 400.
 * 4. The run detail returns the columns and `rawOutputKey`; `kind=raw_output`
 *    artifact reads are authorized only for the run's own `raw_output_key`.
 * 5. The trace detail manifest card renders the run facts.
 */

const AGENT_ID = 'deals.health_check'

type RunListItem = {
  id: string
  entry_point?: string | null
  correlation_id?: string | null
  invoker_kind?: string | null
  invoker_user_id?: string | null
  integrity_outcome?: string | null
  capture_level?: string | null
}

async function loginAs(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('form[data-auth-ready="1"]', { state: 'visible', timeout: 5_000 })
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByLabel('Password', { exact: true }).press('Enter')
  await expect(page).toHaveURL(/\/backend/, { timeout: 10_000 })
}

test.describe('TC-AGENT-TRACE-010: promoted run columns', () => {
  test('filters, facets, detail and raw-output authorization read the agent_runs columns', async ({ page, request }) => {
    test.slow()

    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = 'StrongSecret123!'
    let tenantId = getTokenContext(superadminToken).tenantId
    if (!tenantId) {
      const existing = await apiRequest(request, 'GET', '/api/directory/organizations?page=1&pageSize=1', { token: superadminToken })
      const body = await readJsonSafe<{ items?: Array<{ tenantId?: string | null }> }>(existing)
      tenantId = body?.items?.[0]?.tenantId ?? ''
    }
    expect(tenantId, 'a tenant id is required to place throwaway orgs').toBeTruthy()

    let orgId: string | null = null
    let otherOrgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    const email = `tc-trace-010-${stamp}@example.com`
    const correlationId = `tc-trace-010-${stamp}`
    const rawOutputKey = `agent-trace-artifacts/tc-trace-010-${stamp}.json`

    try {
      orgId = await createOrganizationFixture(request, superadminToken, { name: `TC-TRACE-010 ${stamp}`, tenantId })
      otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-TRACE-010 Other ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, { name: `tc-trace-010-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: [
          'agent_orchestrator.trace.view',
          'agent_orchestrator.trace.view_content',
          'agent_orchestrator.agents.view',
        ],
        organizations: [orgId],
      })
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgId,
        roles: [roleId],
        name: 'QA TC-AGENT-TRACE-010',
      })

      const now = Date.now()
      const [apiRunId, workflowRunId, abstainRunId, foreignRunId] = await insertAgentRunFixtures([
        { tenantId: tenantId!, organizationId: orgId, agentId: AGENT_ID, status: 'ok', createdAt: new Date(now - 120_000) },
        { tenantId: tenantId!, organizationId: orgId, agentId: AGENT_ID, status: 'ok', createdAt: new Date(now - 90_000) },
        { tenantId: tenantId!, organizationId: orgId, agentId: AGENT_ID, status: 'ok', createdAt: new Date(now - 60_000) },
        { tenantId: tenantId!, organizationId: otherOrgId, agentId: AGENT_ID, status: 'ok', createdAt: new Date(now - 30_000) },
      ])
      await stampAgentRunColumns(apiRunId, {
        invokerKind: 'user',
        invokerUserId: userId,
        entryPoint: 'run_api',
        correlationId,
        captureLevel: 'metadata',
        integrityOutcome: 'needs_review',
        rawOutputKey,
      })
      await stampAgentRunColumns(workflowRunId, {
        invokerKind: 'workflow',
        entryPoint: 'workflow',
        integrityOutcome: 'flagged',
      })
      await stampAgentRunColumns(abstainRunId, { invokerKind: 'user', entryPoint: 'run_api', integrityOutcome: 'not_applicable' })
      await stampAgentRunColumns(foreignRunId, { invokerKind: 'user', entryPoint: 'run_api', correlationId })

      const userToken = await getAuthToken(request, email, password)
      const listIds = async (query: string): Promise<{ status: number; items: RunListItem[] }> => {
        const response = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs?window=24h&${query}`, {
          token: userToken,
        })
        const body = await readJsonSafe<{ items?: RunListItem[] }>(response)
        return { status: response.status(), items: body?.items ?? [] }
      }

      const byCorrelation = await listIds(`correlationId=${encodeURIComponent(correlationId)}`)
      expect(byCorrelation.status).toBe(200)
      expect(byCorrelation.items.map((item) => item.id)).toEqual([apiRunId])
      expect(byCorrelation.items[0]).toMatchObject({
        entry_point: 'run_api',
        correlation_id: correlationId,
        invoker_kind: 'user',
        invoker_user_id: userId,
        integrity_outcome: 'needs_review',
        capture_level: 'metadata',
      })

      const byEntryPoint = await listIds('entryPoint=workflow')
      expect(byEntryPoint.items.map((item) => item.id)).toEqual([workflowRunId])

      const byInvoker = await listIds(`invokerUserId=${userId}`)
      expect(byInvoker.items.map((item) => item.id)).toEqual([apiRunId])

      const byOutcome = await listIds('integrityOutcome=flagged')
      expect(byOutcome.items.map((item) => item.id)).toEqual([workflowRunId])

      const needsReview = await listIds('filter=needs-review')
      expect(needsReview.items.map((item) => item.id)).toEqual([apiRunId])

      const notApplicable = await listIds('filter=not-applicable')
      expect(notApplicable.items.map((item) => item.id)).toEqual([abstainRunId])

      expect((await listIds('invokerUserId=not-a-uuid')).status).toBe(400)
      expect((await listIds('integrityOutcome=bogus')).status).toBe(400)

      const detailResponse = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${apiRunId}`, { token: userToken })
      expect(detailResponse.status()).toBe(200)
      const detail = await readJsonSafe<{ run?: Record<string, unknown>; rawOutputKey?: string | null }>(detailResponse)
      expect(detail?.rawOutputKey).toBe(rawOutputKey)
      expect(detail?.run).toMatchObject({ entryPoint: 'run_api', correlationId, integrityOutcome: 'needs_review' })

      const foreignKey = await apiRequest(
        request,
        'GET',
        `/api/agent_orchestrator/runs/${apiRunId}/artifact?kind=raw_output&key=${encodeURIComponent('agent-trace-artifacts/other.json')}`,
        { token: userToken },
      )
      expect(foreignKey.status()).toBe(404)
      const noRawOutput = await apiRequest(
        request,
        'GET',
        `/api/agent_orchestrator/runs/${workflowRunId}/artifact?kind=raw_output&key=${encodeURIComponent(rawOutputKey)}`,
        { token: userToken },
      )
      expect(noRawOutput.status()).toBe(404)
      const ownKey = await apiRequest(
        request,
        'GET',
        `/api/agent_orchestrator/runs/${apiRunId}/artifact?kind=raw_output&key=${encodeURIComponent(rawOutputKey)}`,
        { token: userToken },
      )
      expect(ownKey.status(), 'the run-owned key passes authorization; the object itself was never stored').toBe(502)

      await loginAs(page, email, password)
      await page.goto(`/backend/traces/${apiRunId}`, { waitUntil: 'domcontentloaded' })
      const manifestCard = page.getByTestId('run-manifest-card')
      await expect(manifestCard).toBeVisible({ timeout: 15_000 })
      await expect(manifestCard).toContainText('run_api')
      await expect(manifestCard).toContainText(correlationId)
      await expect(manifestCard).toContainText('metadata')
    } finally {
      await deleteAgentOrchestratorRowsForOrganization(orgId).catch(() => {})
      await deleteAgentOrchestratorRowsForOrganization(otherOrgId).catch(() => {})
      await deleteUserIfExists(request, superadminToken, userId).catch(() => {})
      await deleteRoleIfExists(request, superadminToken, roleId).catch(() => {})
      await deleteOrganizationIfExists(request, superadminToken, orgId).catch(() => {})
      await deleteOrganizationIfExists(request, superadminToken, otherOrgId).catch(() => {})
    }
  })
})
