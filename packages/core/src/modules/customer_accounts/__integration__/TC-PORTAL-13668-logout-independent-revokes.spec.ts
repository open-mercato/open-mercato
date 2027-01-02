import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

/**
 * TC-PORTAL-13668 [P1]: Portal logout revokes cookie-backed and JWT-backed sessions
 * independently, so mixed credentials revoke both sessions and an unrecognized or
 * duplicate session cookie never prevents JWT session revocation.
 *
 * Surfaces:
 *   - POST /api/customer_accounts/portal/logout
 *   - GET  /api/customer_accounts/portal/profile
 *   - POST /api/customer_accounts/portal/sessions-refresh
 *   - GET  /api/customer_accounts/admin/users/[id]
 * Source: issue #13668.
 */

type AdminUserDetail = { ok: boolean; sessions?: Array<{ id: string }> }
type OkResponse = { ok: boolean }

test.describe('TC-PORTAL-13668: portal logout independent cookie and JWT session revokes', () => {
  test('revokes both sessions when session cookie and bearer JWT point to different sessions', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)

    let userId: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {})
      userId = user.id

      const sessionA = await portalLogin(request, { email: user.email, password: user.password, tenantId })
      const sessionB = await portalLogin(request, { email: user.email, password: user.password, tenantId })

      const profileABefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(sessionA),
      })
      expect(profileABefore.status(), 'session A authenticates before logout').toBe(200)

      const profileBBefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: { Authorization: `Bearer ${sessionB.authToken}` },
      })
      expect(profileBBefore.status(), 'session B authenticates before logout').toBe(200)

      const detailBeforeRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailBeforeRes.status()).toBe(200)
      const detailBefore = await readJsonSafe<AdminUserDetail>(detailBeforeRes)
      expect(detailBefore?.sessions ?? [], 'both sessions are active before logout').toHaveLength(2)

      const logoutRes = await request.post('/api/customer_accounts/portal/logout', {
        headers: {
          Cookie: `customer_session_token=${sessionA.sessionToken}`,
          Authorization: `Bearer ${sessionB.authToken}`,
        },
      })
      expect(logoutRes.status(), 'logout with mixed session cookie and bearer JWT returns 200').toBe(200)
      expect((await readJsonSafe<OkResponse>(logoutRes))?.ok).toBe(true)

      const setCookie = logoutRes.headers()['set-cookie'] ?? ''
      expect(setCookie).toMatch(/customer_auth_token=;[^\n]*Max-Age=0/i)
      expect(setCookie).toMatch(/customer_session_token=;[^\n]*Max-Age=0/i)

      const profileA = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(sessionA),
      })
      expect(profileA.status(), 'cookie-identified session A is revoked').toBe(401)

      const refreshA = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${sessionA.sessionToken}` },
      })
      expect(refreshA.status(), 'session A cannot refresh after logout').toBe(401)

      const profileB = await request.get('/api/customer_accounts/portal/profile', {
        headers: { Authorization: `Bearer ${sessionB.authToken}` },
      })
      expect(profileB.status(), 'JWT-identified session B is revoked').toBe(401)

      const refreshB = await request.post('/api/customer_accounts/portal/sessions-refresh', {
        headers: { Cookie: `customer_session_token=${sessionB.sessionToken}` },
      })
      expect(refreshB.status(), 'session B cannot refresh after logout').toBe(401)

      const detailAfterRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailAfterRes.status()).toBe(200)
      const detailAfter = await readJsonSafe<AdminUserDetail>(detailAfterRes)
      expect(detailAfter?.sessions ?? [], 'both sessions are removed from active sessions list').toHaveLength(0)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })

  test('revokes both sessions when session cookie and auth cookie point to different sessions', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)

    let userId: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {})
      userId = user.id

      const sessionA = await portalLogin(request, { email: user.email, password: user.password, tenantId })
      const sessionB = await portalLogin(request, { email: user.email, password: user.password, tenantId })

      const profileABefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(sessionA),
      })
      expect(profileABefore.status(), 'session A authenticates before logout').toBe(200)

      const profileBBefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(sessionB),
      })
      expect(profileBBefore.status(), 'session B authenticates before logout').toBe(200)

      const logoutRes = await request.post('/api/customer_accounts/portal/logout', {
        headers: {
          Cookie: `customer_session_token=${sessionA.sessionToken}; customer_auth_token=${sessionB.authToken}`,
        },
      })
      expect(logoutRes.status(), 'logout with mismatched session and auth cookies returns 200').toBe(200)
      expect((await readJsonSafe<OkResponse>(logoutRes))?.ok).toBe(true)

      const profileA = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(sessionA),
      })
      expect(profileA.status(), 'session A is revoked').toBe(401)

      const profileB = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(sessionB),
      })
      expect(profileB.status(), 'session B is revoked').toBe(401)

      const detailAfterRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailAfterRes.status()).toBe(200)
      const detailAfter = await readJsonSafe<AdminUserDetail>(detailAfterRes)
      expect(detailAfter?.sessions ?? [], 'zero active sessions remain').toHaveLength(0)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })

  test('still revokes JWT session when session cookie is unknown or duplicated', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)

    let userId: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {})
      userId = user.id

      const sessionUnknown = await portalLogin(request, { email: user.email, password: user.password, tenantId })
      const profileUnknownBefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: { Authorization: `Bearer ${sessionUnknown.authToken}` },
      })
      expect(profileUnknownBefore.status(), 'session authenticates before logout with unknown cookie').toBe(200)

      const logoutUnknownRes = await request.post('/api/customer_accounts/portal/logout', {
        headers: {
          Cookie: 'customer_session_token=nonexistent-session-token',
          Authorization: `Bearer ${sessionUnknown.authToken}`,
        },
      })
      expect(logoutUnknownRes.status()).toBe(200)

      const profileUnknownAfter = await request.get('/api/customer_accounts/portal/profile', {
        headers: { Authorization: `Bearer ${sessionUnknown.authToken}` },
      })
      expect(profileUnknownAfter.status(), 'JWT session is revoked even when session cookie is unknown').toBe(401)

      const sessionDup = await portalLogin(request, { email: user.email, password: user.password, tenantId })
      const profileDupBefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: { Authorization: `Bearer ${sessionDup.authToken}` },
      })
      expect(profileDupBefore.status(), 'session authenticates before logout with duplicated cookies').toBe(200)

      const logoutDupRes = await request.post('/api/customer_accounts/portal/logout', {
        headers: {
          Cookie: 'customer_session_token=token-one; customer_session_token=token-two',
          Authorization: `Bearer ${sessionDup.authToken}`,
        },
      })
      expect(logoutDupRes.status()).toBe(200)

      const profileDupAfter = await request.get('/api/customer_accounts/portal/profile', {
        headers: { Authorization: `Bearer ${sessionDup.authToken}` },
      })
      expect(profileDupAfter.status(), 'JWT session is revoked even when session cookie is duplicated').toBe(401)

      const detailAfterRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailAfterRes.status()).toBe(200)
      const detailAfter = await readJsonSafe<AdminUserDetail>(detailAfterRes)
      expect(detailAfter?.sessions ?? [], 'zero active sessions remain after unknown/duplicated cookie logouts').toHaveLength(0)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })
})
