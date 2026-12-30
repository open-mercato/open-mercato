import { expect, test } from '@playwright/test'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

/**
 * TC-PORTAL-14965 [P1]: Deactivating a customer portal user revokes all active
 * sessions so old cookies remain rejected even after the account is reactivated.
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
  sessions?: Array<{ id: string }>
}

type AdminUserUpdate = {
  ok?: boolean
  updatedAt?: string | null
}

test.describe('TC-PORTAL-14965: deactivating a portal user revokes sessions across reactivation', () => {
  test('old portal cookies fail profile and refresh after deactivate -> reactivate, while fresh login works', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    let userId: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {})
      userId = user.id

      // 1. Sign in to the portal and confirm both profile and refresh succeed
      const oldSession = await portalLogin(request, {
        email: user.email,
        password: user.password,
        tenantId,
      })

      const profileBefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(oldSession),
      })
      expect(profileBefore.status(), 'profile succeeds before deactivation').toBe(200)

      const refreshBefore = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${oldSession.sessionToken}` },
      })
      expect(refreshBefore.status(), 'sessions-refresh succeeds before deactivation').toBe(200)

      const detailBeforeRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailBeforeRes.status()).toBe(200)
      const detailBefore = await readJsonSafe<AdminUserDetail>(detailBeforeRes)
      expect(detailBefore?.isActive).toBe(true)
      expect(detailBefore?.sessions?.length, 'active session is visible in admin detail').toBe(1)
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
        headers: portalCookieHeaders(oldSession),
      })
      expect(profileAfterRename.status(), 'session stays valid after non-deactivating update').toBe(200)

      // 3. Deactivate the portal user — must revoke all active sessions immediately
      const deactivateRes = await apiRequest(request, 'PUT', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: renameBody!.updatedAt! },
        data: { isActive: false },
      })
      expect(deactivateRes.status(), 'admin deactivation should succeed').toBe(200)
      const deactivateBody = await readJsonSafe<AdminUserUpdate>(deactivateRes)
      expect(deactivateBody?.updatedAt).toBeTruthy()

      const detailDeactivatedRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailDeactivatedRes.status()).toBe(200)
      const detailDeactivated = await readJsonSafe<AdminUserDetail>(detailDeactivatedRes)
      expect(detailDeactivated?.isActive).toBe(false)
      expect(detailDeactivated?.sessions ?? [], 'deactivation revokes all active sessions').toHaveLength(0)

      const profileWhileInactive = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(oldSession),
      })
      expect(profileWhileInactive.status(), 'profile returns 401 while account is inactive').toBe(401)

      const refreshWhileInactive = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${oldSession.sessionToken}` },
      })
      expect(refreshWhileInactive.status(), 'sessions-refresh returns 401 while account is inactive').toBe(401)

      // 4. Reactivate the portal user — old cookies must NOT start working again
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

      const profileOldCookiesAfterReactivate = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(oldSession),
      })
      expect(
        profileOldCookiesAfterReactivate.status(),
        'old cookies must remain rejected on profile after reactivation',
      ).toBe(401)

      const profileOldJwtOnlyAfterReactivate = await request.get('/api/customer_accounts/portal/profile', {
        headers: { Cookie: `customer_auth_token=${oldSession.authToken}` },
      })
      expect(
        profileOldJwtOnlyAfterReactivate.status(),
        'old JWT-only cookie must remain rejected on profile after reactivation',
      ).toBe(401)

      const refreshOldSessionOnlyAfterReactivate = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${oldSession.sessionToken}` },
      })
      expect(
        refreshOldSessionOnlyAfterReactivate.status(),
        'old session cookie must remain rejected on sessions-refresh after reactivation',
      ).toBe(401)

      const refreshOldBothCookiesAfterReactivate = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: portalCookieHeaders(oldSession),
      })
      expect(
        refreshOldBothCookiesAfterReactivate.status(),
        'old cookie pair must remain rejected on sessions-refresh after reactivation',
      ).toBe(401)

      // 5. Fresh sign-in after reactivation works, while old cookies stay rejected
      const freshSession = await portalLogin(request, {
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
        headers: portalCookieHeaders(oldSession),
      })
      expect(
        profileOldAfterFreshLogin.status(),
        'old cookies stay rejected even after a new session is established',
      ).toBe(401)

      const refreshOldAfterFreshLogin = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${oldSession.sessionToken}` },
      })
      expect(
        refreshOldAfterFreshLogin.status(),
        'old session token stays rejected even after a new session is established',
      ).toBe(401)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })
})
