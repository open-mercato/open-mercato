import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { apiRequestWithSelectedOrg, createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['audit_logs'] }

test.use({ locale: 'en-US' })

test('TC-AUTH-9914: a restored staff user can sign in without an administrator edit', async ({ page, request }, testInfo) => {
  skipIfUndoTestsDisabled()
  const adminToken = await getAuthToken(request, 'admin')
  const { organizationId, tenantId } = getTokenContext(adminToken)
  const email = `qa-restored-${randomUUID()}@example.test`
  const password = `Qa9!${randomUUID()}`
  const name = 'QA Restored Staff'
  let userId: string | null = null
  let auditOperator: ScopedActor | null = null

  try {
    auditOperator = await createMultiOrgAdmin(request, {
      label: 'auth-9914-audit-operator',
      features: ['audit_logs.undo_self', 'audit_logs.undo_tenant'],
    })
    userId = await createUserFixture(request, adminToken, { email, password, name, organizationId, roles: [] })
    const originalUserId = await withCredentialIsolatedRequest(async (loginRequest) => {
      const token = await getAuthToken(loginRequest, email, password)
      return getTokenScope(token).userId
    })
    expect(originalUserId).toBe(userId)

    const deleted = await apiRequest(request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(userId)}`, { token: adminToken })
    expect(deleted.status()).toBe(200)
    const { undoToken } = expectOperation(deleted, 'delete fixture user')

    const undoPath = '/api/audit_logs/audit-logs/actions/undo'
    const wrongScope = await apiRequestWithSelectedOrg(request, 'POST', undoPath, {
      token: auditOperator.token,
      selectedOrgId: expectId(auditOperator.otherOrgId, 'Other organization for the audit operator'),
      data: { undoToken },
    })
    expect(wrongScope.status(), 'undo is unavailable from a different selected organization').toBe(400)
    expect(await readJsonSafe(wrongScope)).toMatchObject({ error: 'Undo token not available' })

    const missingCreateGrant = await apiRequestWithSelectedOrg(request, 'POST', undoPath, {
      token: auditOperator.token,
      selectedOrgId: organizationId,
      data: { undoToken },
    })
    expect(missingCreateGrant.status(), 'audit permissions alone cannot restore a staff account').toBe(403)

    const afterDenials = await apiRequest(request, 'GET', `/api/auth/users?id=${encodeURIComponent(userId)}`, { token: adminToken })
    expect(afterDenials.status()).toBe(200)
    expect(await readJsonSafe(afterDenials)).toMatchObject({ items: [] })
    await undoOk(request, adminToken, undoToken, 'restore fixture user')

    await acknowledgeGlobalNotices(page)
    const profilePath = '/backend/profile/time-zone'
    await page.goto(`/login?redirect=${encodeURIComponent(profilePath)}`)
    const signIn = page.getByRole('button', { name: 'Sign in', exact: true })
    await expect(signIn).toBeEnabled()
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    const [profile] = await Promise.all([
      page.waitForResponse((response) => (
        new URL(response.url()).pathname === '/api/auth/profile'
        && response.request().method() === 'GET'
        && response.ok()
      )),
      signIn.click(),
    ])
    await expect(page).toHaveURL((url) => url.pathname === profilePath)
    await expect(page.getByTestId('profile-time-zone-preview')).toBeVisible()
    expect(await profile.json()).toMatchObject({ email, name })

    const hasEmailHash = await withClient(async (client) => {
      const result = await client.query<{ has_email_hash: boolean }>(
        'select email_hash is not null as has_email_hash from users where id = $1 and tenant_id = $2 and organization_id = $3',
        [userId, tenantId, organizationId],
      )
      return result.rows[0]?.has_email_hash
    })
    expect(hasEmailHash, 'undo restores the email lookup field alongside the user').toBe(true)
    await page.screenshot({ path: testInfo.outputPath('auth-9914-restored-account-sign-in.png'), fullPage: true })
  } finally {
    try {
      await deleteUserIfExists(request, adminToken, userId)
    } finally {
      await auditOperator?.cleanup()
    }
  }
})
