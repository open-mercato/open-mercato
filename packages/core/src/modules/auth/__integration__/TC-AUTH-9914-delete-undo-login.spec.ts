import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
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

  try {
    userId = await createUserFixture(request, adminToken, { email, password, name, organizationId, roles: [] })
    const originalUserId = await withCredentialIsolatedRequest(async (loginRequest) => {
      const token = await getAuthToken(loginRequest, email, password)
      return getTokenScope(token).userId
    })
    expect(originalUserId).toBe(userId)

    const deleted = await apiRequest(request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(userId)}`, { token: adminToken })
    expect(deleted.status()).toBe(200)
    const { undoToken } = expectOperation(deleted, 'delete fixture user')
    await undoOk(request, adminToken, undoToken, 'restore fixture user')

    await acknowledgeGlobalNotices(page)
    const profilePath = '/backend/profile/time-zone'
    await page.goto(`/login?redirect=${encodeURIComponent(profilePath)}`)
    const signIn = page.getByRole('button', { name: 'Sign in', exact: true })
    await expect(signIn).toBeEnabled()
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    await signIn.click()
    await expect(page).toHaveURL((url) => url.pathname === profilePath)
    await expect(page.getByTestId('profile-time-zone-preview')).toBeVisible()
    const profile = await page.request.get('/api/auth/profile')
    expect(profile.status()).toBe(200)
    expect(await readJsonSafe<{ email: string; name: string }>(profile)).toMatchObject({ email, name })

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
    await deleteUserIfExists(request, adminToken, userId)
  }
})
