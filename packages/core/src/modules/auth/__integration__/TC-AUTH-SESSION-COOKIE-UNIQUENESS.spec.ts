import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

test('TC-AUTH-SESSION-COOKIE-UNIQUENESS: real staff API and server page reject ambiguous cookies', async ({ request, playwright, baseURL }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const { organizationId } = getTokenContext(adminToken)
  expect(organizationId).toBeTruthy()
  const suffix = randomUUID()
  const email = `cookie-boundary-${suffix}@example.test`
  const password = `Cookie-boundary-${suffix}`
  let roleId: string | null = null
  let userId: string | null = null
  const client = await playwright.request.newContext({ baseURL: process.env.BASE_URL || baseURL })
  try {
    roleId = await createRoleFixture(request, adminToken, { name: `cookie-boundary-${suffix}` })
    await setRoleAclFeatures(request, adminToken, { roleId, features: ['*'] })
    userId = await createUserFixture(request, adminToken, { email, password, organizationId: organizationId!, roles: [roleId] })
    const token = await getAuthToken(client, email, password)
    const state = await client.storageState()
    const authCookie = state.cookies.find((cookie) => /^(?:__Host-|__Secure-)?auth_token$/.test(cookie.name))
    expect(authCookie).toBeDefined()
    const cookieName = authCookie!.name
    const validCookie = `${cookieName}=${token}`
    const single = await client.get('/api/auth/profile', { headers: { cookie: validCookie } })
    expect(single.status()).toBe(200)
    const page = await client.get('/backend/profile', { headers: { cookie: validCookie }, maxRedirects: 0 })
    expect(page.status()).toBe(200)
    for (const duplicate of [`${cookieName}=invalid; ${validCookie}`, `${validCookie}; ${cookieName}=invalid`]) {
      const denied = await client.get('/api/auth/profile', { headers: { cookie: duplicate }, maxRedirects: 0 })
      expect(denied.status()).toBe(401)
      const redirected = await client.get('/backend/profile', { headers: { cookie: duplicate }, maxRedirects: 0 })
      expect([303, 307, 308]).toContain(redirected.status())
      const location = new URL(redirected.headers().location, process.env.BASE_URL || baseURL)
      expect(location.pathname).toMatch(/^\/(login|api\/auth\/session\/refresh)$/)
    }
    const logout = await apiRequest(client, 'POST', '/api/auth/logout', { token })
    expect([200, 303]).toContain(logout.status())
  } finally {
    await client.dispose()
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})
