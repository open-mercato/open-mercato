import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const SETTINGS = '/api/agent_orchestrator/auto-approval/settings'
const ACTIONS = '/api/audit_logs/audit-logs/actions'
const TENANTS = '/api/directory/tenants'

async function openEditor(page: Page, email: string, password: string) {
  const token = await getAuthToken(page.request, email, password)
  await acknowledgeGlobalNotices(page)
  expect((await page.request.post('/api/auth/locale', { data: { locale: 'en' } })).ok()).toBe(true)
  await page.goto('/backend/settings/auto-approval')
  await expect(page.getByRole('switch')).toBeEnabled()
  return token
}

async function toggleAndSave(page: Page, status: number) {
  await page.getByRole('switch').click()
  const saved = page.waitForResponse((response) =>
    new URL(response.url()).pathname === SETTINGS && response.request().method() === 'PUT',
  )
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  expect((await saved).status()).toBe(status)
}

async function checkConflict(winner: Page, stale: Page, enabled: boolean) {
  await toggleAndSave(winner, 200)
  await toggleAndSave(stale, 409)
  const banner = stale.getByTestId('record-conflict-banner')
  await expect(banner).toBeVisible()
  const refreshed = stale.waitForResponse((response) =>
    new URL(response.url()).pathname === SETTINGS && response.request().method() === 'GET',
  )
  await banner.getByRole('button', { name: 'Refresh' }).click()
  expect((await refreshed).status()).toBe(200)
  await expect(banner).toBeHidden()
  await expect(stale.getByRole('switch')).toHaveAttribute('aria-checked', String(enabled))
  await expect(stale.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
}

test('TC-AGENT-AUTO-APPROVAL-001: first and later saves reject stale editors and only managers can undo', async ({
  page, browser, baseURL, request,
}) => {
  const admin = await getAuthToken(request, 'superadmin')
  const suffix = randomUUID()
  const password = `QA-${suffix}!aA1`
  const users: string[] = []
  const roles: string[] = []
  let tenantId: string | null = null
  let organizationId: string | null = null
  const context = await browser.newContext({ baseURL })
  try {
    const tenant = await apiRequest(request, 'POST', TENANTS, { token: admin, data: { name: `QA approval ${suffix}` } })
    expect(tenant.status()).toBe(201)
    tenantId = expectId((await readJsonSafe<{ id: string }>(tenant))?.id, 'Isolated tenant')
    organizationId = await createOrganizationFixture(request, admin, { name: `QA approval ${suffix}`, tenantId })

    const editors = ['agent_orchestrator.agents.view', 'agent_orchestrator.agents.manage', 'audit_logs.view_self', 'audit_logs.undo_self']
    const emails: string[] = []
    for (const label of ['first', 'second', 'auditor']) {
      const roleId = await createRoleFixture(request, admin, { name: `approval-${label}-${suffix}`, tenantId })
      roles.push(roleId)
      const features = label === 'auditor' ? ['audit_logs.undo_self', 'audit_logs.undo_tenant'] : editors
      await setRoleAclFeatures(request, admin, { roleId, features, organizations: [organizationId] })
      const email = `approval-${label}-${suffix}@example.com`
      emails.push(email)
      users.push(await createUserFixture(request, admin, { email, password, organizationId, roles: [roleId] }))
    }

    const second = await context.newPage()
    await openEditor(page, emails[0], password)
    const token = await openEditor(second, emails[1], password)
    const readPolicy = async () => {
      const response = await apiRequest(second.request, 'GET', SETTINGS, { token })
      expect(response.status()).toBe(200)
      return readJsonSafe(response)
    }
    expect(await readPolicy()).toMatchObject({ source: 'default', updatedAt: null, policy: { enabled: true } })
    await checkConflict(page, second, false)
    expect(await readPolicy()).toMatchObject({ source: 'tenant', updatedAt: expect.any(String), policy: { enabled: false } })
    await checkConflict(second, page, true)
    expect(await readPolicy()).toMatchObject({ policy: { enabled: true } })

    const audit = await apiRequest(second.request, 'GET',
      `${ACTIONS}?resourceKind=agent_orchestrator.auto_approval_policy&resourceId=${tenantId}`, { token })
    expect(audit.status()).toBe(200)
    const entry = (await readJsonSafe<{ items: { commandId: string; undoToken: string }[] }>(audit))?.items[0]
    expect(entry?.commandId).toBe('agent_orchestrator.autoApprovalPolicy.update')
    const undoToken = expectId(entry?.undoToken, 'Policy undo token')
    await withCredentialIsolatedRequest(async (isolated) => {
      const auditor = await getAuthToken(isolated, emails[2], password)
      const refused = await apiRequest(isolated, 'POST', `${ACTIONS}/undo`, { token: auditor, data: { undoToken } })
      expect(refused.status()).toBe(403)
    })
    expect(await readPolicy()).toMatchObject({ policy: { enabled: true } })
    const restored = await apiRequest(second.request, 'POST', `${ACTIONS}/undo`, { token, data: { undoToken } })
    expect(restored.status()).toBe(200)
    expect(await readPolicy()).toMatchObject({ policy: { enabled: false } })
  } finally {
    await context.close()
    try {
      if (tenantId) await withClient((client) => client.query(
        "delete from module_configs where tenant_id = $1 and module_id = 'agent_orchestrator' and name = 'auto_approval_policy'",
        [tenantId],
      ))
    } finally {
      for (const userId of users) await deleteUserIfExists(request, admin, userId)
      for (const roleId of roles) await deleteRoleIfExists(request, admin, roleId)
      await deleteOrganizationIfExists(request, admin, organizationId)
      await deleteGeneralEntityIfExists(request, admin, TENANTS, tenantId)
    }
  }
})
