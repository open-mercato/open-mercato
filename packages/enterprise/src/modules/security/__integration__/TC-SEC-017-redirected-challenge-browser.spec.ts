import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  createAdminApiToken,
  createUserFixture,
  deleteUserFixture,
  enrollTotp,
  generateNextTotpCode,
  loginViaApi,
  setAuthCookie,
} from './helpers/securityFixtures'

test.describe('TC-SEC-017: redirected login MFA challenge completes in the browser (#7530)', () => {
  test('keeps the MFA-pending cookie through /login?mfa=sso and verifies the TOTP code', async ({ request, page }) => {
    const adminToken = await createAdminApiToken(request)
    const password = `Valid1!${randomUUID()}`
    let userId: string | null = null

    try {
      const user = await createUserFixture(request, adminToken, { password })
      userId = user.id
      const firstLogin = await loginViaApi(request, user.email, password)
      const { secret } = await enrollTotp(request, firstLogin.token)

      const pendingLogin = await loginViaApi(request, user.email, password) as {
        mfa_required?: boolean
        challenge_id?: string
        token: string
      }
      expect(pendingLogin.mfa_required).toBe(true)
      const challengeId = pendingLogin.challenge_id as string
      expect(typeof challengeId).toBe('string')

      await setAuthCookie(page, pendingLogin.token)
      await page.goto(`/login?mfa=sso&challengeId=${encodeURIComponent(challengeId)}`)

      const panel = page.getByTestId('security-mfa-challenge-panel')
      await expect(panel).toBeVisible()
      await page.waitForLoadState('networkidle')

      const authCookie = (await page.context().cookies()).find((cookie) => cookie.name === 'auth_token')
      expect(authCookie?.value).toBe(pendingLogin.token)

      await panel.locator('#totp-code').fill(generateNextTotpCode(secret))
      const verifyResponse = page.waitForResponse(
        (response) => response.url().includes('/api/security/mfa/verify') && response.request().method() === 'POST',
      )
      await panel.getByRole('button', { name: 'Verify' }).click()
      expect((await verifyResponse).status()).toBe(200)
      await expect(page).toHaveURL(/\/backend(\/|$|\?)/)
    } finally {
      await deleteUserFixture(request, adminToken, userId)
    }
  })
})
