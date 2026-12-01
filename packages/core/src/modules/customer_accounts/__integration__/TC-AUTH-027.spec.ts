import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['portal'],
}

/**
 * TC-AUTH-027: Password reset confirm stamps emailVerifiedAt (bug_004 regression)
 *
 * Regression test for bug_004 from
 * .ai/reports/2026-04-21-customer-portal-framework-review.md:
 *
 *   1. User signs up via /api/customer_accounts/signup → emailVerifiedAt = null
 *   2. User lets the 24h verify window lapse (or never clicks the link)
 *   3. Login is gated by the new emailVerifiedAt check → 401
 *   4. User does a password reset → password updated, but emailVerifiedAt
 *      was previously NOT stamped → user is still locked out at login
 *
 * Fix: reset-confirm now mirrors the magic-link verify stamp (scoped to
 * emailVerifiedAt IS NULL so it does not overwrite a real timestamp).
 *
 * The staff-generated link is opened directly in the browser so this also
 * covers the organization routing regression in issue #10994.
 */
test.describe('TC-AUTH-027: password-reset confirm verifies the email (bug_004 regression)', () => {
  test('signup → admin reset link → reset-confirm → login succeeds even when never verified', async ({ page, request }) => {
    const stamp = Date.now()
    const customerEmail = `qa-auth-027-${stamp}@test.local`
    const initialPassword = `InitialPass${stamp}!`
    const newPassword = `NewPass${stamp}!`

    let adminToken: string | null = null
    let customerId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId } = getTokenContext(adminToken)

      // 1. User self-signs up — anti-enumeration response is 202 regardless.
      const signupRes = await request.post('/api/customer_accounts/signup', {
        data: {
          email: customerEmail,
          password: initialPassword,
          displayName: `QA Auth 027 ${stamp}`,
          tenantId,
          organizationId,
        },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(signupRes.status(), 'signup must return 202').toBe(202)

      // 2. Confirm the user exists and is *not* email-verified.
      const listRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users?search=${encodeURIComponent(customerEmail)}`, {
        token: adminToken,
      })
      expect(listRes.ok(), 'admin users list should succeed').toBeTruthy()
      const listBody = (await listRes.json()) as { items: Array<{ id: string; email: string; emailVerifiedAt: string | null }> }
      const created = listBody.items.find((u) => u.email.toLowerCase() === customerEmail.toLowerCase())
      expect(created, 'signup should create the user').toBeTruthy()
      customerId = created!.id
      expect(created!.emailVerifiedAt, 'self-signup must leave emailVerifiedAt unset').toBeFalsy()

      // 3. Login attempt with correct password must be blocked by the unverified-email gate.
      const blockedLoginRes = await request.post('/api/customer_accounts/login', {
        data: { email: customerEmail, password: initialPassword, tenantId },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(blockedLoginRes.status(), 'unverified user must fail to log in').toBe(401)

      await login(page, 'admin')
      await page.goto(`/backend/customer_accounts/users/${customerId}`)
      await page.getByRole('button', { name: 'Send Reset Link' }).click()
      const resetLink = page.locator('code').filter({ hasText: /reset-password\?token=/ })
      await expect(resetLink).toBeVisible()
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      await page.getByRole('button', { name: 'Copy', exact: true }).click()
      const displayedLink = await resetLink.innerText()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(displayedLink)
      const resetUrl = new URL(displayedLink)
      expect(resetUrl.pathname).toMatch(/^\/[^/]+\/portal\/reset-password$/)

      await page.goto(resetUrl.href)
      const password = page.getByLabel('New Password', { exact: true })
      await expect(password).toBeEnabled()
      await password.fill(newPassword)
      await page.getByLabel('Confirm New Password', { exact: true }).fill(newPassword)
      await page.getByRole('button', { name: 'Reset Password', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Password Reset Complete' })).toBeVisible()

      // 6. Login with the new password must now succeed — the regression assertion.
      // Without the bug_004 fix, emailVerifiedAt would still be null and login would 401.
      const loginRes = await request.post('/api/customer_accounts/login', {
        data: { email: customerEmail, password: newPassword, tenantId },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(loginRes.status(), 'login after reset-confirm must succeed (bug_004)').toBe(200)
    } finally {
      if (adminToken && customerId) {
        await apiRequest(
          request,
          'DELETE',
          `/api/customer_accounts/admin/users/${customerId}`,
          { token: adminToken },
        ).catch(() => {})
      }
    }
  })
})
