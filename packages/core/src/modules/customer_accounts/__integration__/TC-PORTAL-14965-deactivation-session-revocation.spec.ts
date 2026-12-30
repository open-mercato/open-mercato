import { expect, test } from '@playwright/test'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { readJsonSafe as parseJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

/**
 * TC-PORTAL-14965 [P1]: Deactivating a customer portal user revokes all active
 * sessions so old cookies, refreshed JWTs, and Bearer tokens remain rejected
 * even after the account is reactivated.
 *
 * Surfaces:
 *   - PUT  /api/customer_accounts/admin/users/[id] (`isActive: false` / `true`)
 *   - GET  /api/customer_accounts/admin/users/[id] (sessions list)
 *   - GET  /api/customer_accounts/portal/profile
 *   - POST /api/customer_accounts/portal/sessions-refresh
 * Source: issue #14965.
 */

type AdminUserDetail = {
  ok?: boolean
  isActive?: boolean
  updatedAt?: string | null
  sessions?: Array<{ id: string; userAgent?: string | null }>
}

type AdminUserUpdate = {
  ok?: boolean
  updatedAt?: string | null
}

test.describe('TC-PORTAL-14965: deactivating a portal user revokes sessions across reactivation', () => {
  test('all pre-deactivation portal sessions stay rejected after deactivate -> reactivate, while fresh login works', async ({
    request,
    page,
    playwright,
    baseURL,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    let userId: string | null = null
    const sessionUserAgent = 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
    const portalRequest = await playwright.request.newContext({ baseURL, userAgent: sessionUserAgent })

    try {
      const user = await createCustomerUserFixture(request, adminToken, {})
      userId = user.id

      // 1. Establish two concurrent portal sessions and confirm profile + refresh succeed
      const oldSessionA = await portalLogin(portalRequest, {
        email: user.email,
        password: user.password,
        tenantId,
      })
      const oldSessionB = await portalLogin(portalRequest, {
        email: user.email,
        password: user.password,
        tenantId,
      })

      const profileBefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(oldSessionA),
      })
      expect(profileBefore.status(), 'profile succeeds before deactivation').toBe(200)

      const refreshBefore = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${oldSessionA.sessionToken}` },
      })
      expect(refreshBefore.status(), 'sessions-refresh succeeds before deactivation').toBe(200)
      const refreshedJwtMatch = (refreshBefore.headers()['set-cookie'] ?? '').match(/customer_auth_token=([^;]+)/)
      expect(refreshedJwtMatch, 'sessions-refresh should issue a refreshed customer_auth_token').toBeTruthy()
      const refreshedOldJwt = refreshedJwtMatch![1]

      const detailBeforeRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailBeforeRes.status()).toBe(200)
      const detailBefore = await readJsonSafe<AdminUserDetail>(detailBeforeRes)
      expect(detailBefore?.isActive).toBe(true)
      expect(detailBefore?.sessions?.length, 'both active sessions are visible in admin detail').toBe(2)
      expect(detailBefore?.sessions?.map((session) => session.userAgent)).toEqual([sessionUserAgent, sessionUserAgent])
      expect(detailBefore?.updatedAt).toBeTruthy()

      // 2. Control: non-deactivating update keeps active sessions intact
      const renameRes = await apiRequest(request, 'PUT', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: detailBefore!.updatedAt! },
        data: { displayName: `${user.displayName} Updated`, isActive: true },
      })
      expect(renameRes.status(), 'non-deactivating update should succeed').toBe(200)
      const renameBody = await readJsonSafe<AdminUserUpdate>(renameRes)
      expect(renameBody?.updatedAt).toBeTruthy()

      const profileAfterRename = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(oldSessionA),
      })
      expect(profileAfterRename.status(), 'session stays valid after non-deactivating update').toBe(200)

      // 3. Deactivate the portal user — must revoke all active sessions immediately
      const viewport = { width: 390, height: 844 }
      await page.setViewportSize(viewport)
      await setAuthSessionCookies(page, adminToken, { locale: 'en' })
      await page.goto(`/backend/customer_accounts/users/${user.id}`)
      await expect(page.getByRole('button', { name: 'Save Changes', exact: true })).toBeVisible()
      const enterpriseNotice = page.getByRole('region', { name: 'Enterprise GDPR notice' })
      if (await enterpriseNotice.isVisible()) {
        await enterpriseNotice.getByRole('button', { name: 'Dismiss', exact: true }).click()
      }
      await expect(page.getByText(sessionUserAgent, { exact: true }).first()).toBeVisible()
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
      const revokeButton = page.getByRole('button', { name: 'Revoke', exact: true }).first()
      await revokeButton.scrollIntoViewIfNeeded()
      await expect(revokeButton).toBeInViewport({ ratio: 1 })
      const revokeBounds = await revokeButton.boundingBox()
      expect(revokeBounds).not.toBeNull()
      expect(revokeBounds!.x).toBeGreaterThanOrEqual(0)
      expect(revokeBounds!.x + revokeBounds!.width).toBeLessThanOrEqual(viewport.width)
      await page.getByLabel('Active', { exact: true }).click()
      const deactivateResponse = page.waitForResponse((response) => (
        response.request().method() === 'PUT'
        && new URL(response.url()).pathname === `/api/customer_accounts/admin/users/${user.id}`
      ))
      await page.getByRole('button', { name: 'Save Changes', exact: true }).click()
      const deactivateRes = await deactivateResponse
      expect(deactivateRes.status(), 'admin deactivation should succeed').toBe(200)
      await expect(page.getByText('No active sessions', { exact: true })).toBeVisible()
      const deactivateBody = await parseJsonSafe<AdminUserUpdate>(await deactivateRes.text())
      expect(deactivateBody?.updatedAt).toBeTruthy()

      const detailDeactivatedRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailDeactivatedRes.status()).toBe(200)
      const detailDeactivated = await readJsonSafe<AdminUserDetail>(detailDeactivatedRes)
      expect(detailDeactivated?.isActive).toBe(false)
      expect(detailDeactivated?.sessions ?? [], 'deactivation revokes all active sessions').toHaveLength(0)

      const profileWhileInactive = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(oldSessionA),
      })
      expect(profileWhileInactive.status(), 'profile returns 401 while account is inactive').toBe(401)

      const refreshWhileInactive = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${oldSessionA.sessionToken}` },
      })
      expect(refreshWhileInactive.status(), 'sessions-refresh returns 401 while account is inactive').toBe(401)

      // 4. Reactivate the portal user — old cookies, refreshed JWT, and Bearer token must stay rejected
      const reactivateRes = await apiRequest(request, 'PUT', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: deactivateBody!.updatedAt! },
        data: { isActive: true },
      })
      expect(reactivateRes.status(), 'admin reactivation should succeed').toBe(200)

      const detailReactivatedRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailReactivatedRes.status()).toBe(200)
      const detailReactivated = await readJsonSafe<AdminUserDetail>(detailReactivatedRes)
      expect(detailReactivated?.isActive).toBe(true)
      expect(detailReactivated?.sessions ?? [], 'no old sessions return after reactivation').toHaveLength(0)

      for (const [label, session] of [
        ['session A', oldSessionA],
        ['session B', oldSessionB],
      ] as const) {
        const profileRes = await request.get('/api/customer_accounts/portal/profile', {
          headers: portalCookieHeaders(session),
        })
        expect(profileRes.status(), `old ${label} cookies must remain rejected on profile after reactivation`).toBe(401)

        const bearerRes = await request.get('/api/customer_accounts/portal/profile', {
          headers: { Authorization: `Bearer ${session.authToken}` },
        })
        expect(bearerRes.status(), `old ${label} Bearer JWT must remain rejected after reactivation`).toBe(401)

        const refreshRes = await request.post('/api/customer_accounts/portal/sessions-refresh', {
          headers: { Cookie: `customer_session_token=${session.sessionToken}` },
        })
        expect(
          refreshRes.status(),
          `old ${label} session cookie must remain rejected on sessions-refresh after reactivation`,
        ).toBe(401)
      }

      const refreshedOldJwtRes = await request.get('/api/customer_accounts/portal/profile', {
        headers: { Cookie: `customer_auth_token=${refreshedOldJwt}` },
      })
      expect(
        refreshedOldJwtRes.status(),
        'JWT refreshed prior to deactivation must remain rejected after reactivation',
      ).toBe(401)

      // 5. Fresh sign-in after reactivation works, while old cookies stay rejected
      const freshSession = await portalLogin(portalRequest, {
        email: user.email,
        password: user.password,
        tenantId,
      })

      const profileFresh = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(freshSession),
      })
      expect(profileFresh.status(), 'fresh session authenticates after reactivation').toBe(200)

      const refreshFresh = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${freshSession.sessionToken}` },
      })
      expect(refreshFresh.status(), 'fresh session can refresh after reactivation').toBe(200)

      const profileOldAfterFreshLogin = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(oldSessionA),
      })
      expect(
        profileOldAfterFreshLogin.status(),
        'old cookies stay rejected even after a new session is established',
      ).toBe(401)

      const refreshOldAfterFreshLogin = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${oldSessionB.sessionToken}` },
      })
      expect(
        refreshOldAfterFreshLogin.status(),
        'old session token stays rejected even after a new session is established',
      ).toBe(401)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
      await portalRequest.dispose()
    }
  })
})
