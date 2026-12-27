import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

/**
 * TC-AUTH-13969: Staff login returns uniform 401 responses across unknown, wrong-password,
 * deactivated, and inactive-tenant accounts after equalizing DB tenant lookups, while
 * valid sign-in still succeeds (#13969).
 */

type LoginResponse = { ok?: boolean; error?: string; token?: string }
type CreateResponse = { id?: string }

const GENERIC_LOGIN_ERROR = 'Invalid email or password'

function staffLogin(
  request: APIRequestContext,
  fields: { email: string; password: string; tenantId?: string },
): Promise<APIResponse> {
  const form = new URLSearchParams({
    email: fields.email,
    password: fields.password,
  })
  if (fields.tenantId) form.set('tenantId', fields.tenantId)
  return request.post('/api/auth/login', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
}

async function expectUniform401(response: APIResponse, label: string): Promise<LoginResponse> {
  expect(response.status(), `${label} must return 401`).toBe(401)
  const body = await readJsonSafe<LoginResponse>(response)
  expect(body, `${label} must return the generic 401 body`).toEqual({
    ok: false,
    error: GENERIC_LOGIN_ERROR,
  })
  const setCookie = response.headers()['set-cookie'] ?? ''
  expect(setCookie, `${label} must not set auth_token`).not.toContain('auth_token=')
  expect(setCookie, `${label} must not set session_token`).not.toContain('session_token=')
  return body!
}

test.describe('TC-AUTH-13969: Staff failed sign-in parity and controls', () => {
  test('returns identical 401 responses for unknown, wrong-password, deactivated, and inactive-tenant accounts while preserving valid login', async ({ request }) => {
    const stamp = randomUUID().slice(0, 8)
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(token)
    const password = `Strong#Pass-${stamp}!`
    const activeEmail = `qa-auth-13969-active-${stamp}@example.com`
    const deactivatedEmail = `qa-auth-13969-deactivated-${stamp}@example.com`
    const unknownEmail = `qa-auth-13969-unknown-${stamp}@example.com`

    let activeUserId: string | null = null
    let deactivatedUserId: string | null = null
    let inactiveTenantId: string | null = null
    let inactiveOrgId: string | null = null
    let inactiveTenantUserId: string | null = null

    try {
      const activeCreate = await apiRequest(request, 'POST', '/api/auth/users', {
        token,
        data: { email: activeEmail, password, organizationId },
      })
      expect(activeCreate.status(), 'active test user should be created').toBe(201)
      activeUserId = expectId((await readJsonSafe<CreateResponse>(activeCreate))?.id, 'active user id')

      const deactivatedCreate = await apiRequest(request, 'POST', '/api/auth/users', {
        token,
        data: { email: deactivatedEmail, password, organizationId },
      })
      expect(deactivatedCreate.status(), 'deactivated test user should be created').toBe(201)
      deactivatedUserId = expectId((await readJsonSafe<CreateResponse>(deactivatedCreate))?.id, 'deactivated user id')

      await withClient(async (client) => {
        await client.query('update users set is_confirmed = false where id = $1', [deactivatedUserId])
      })

      const inactiveTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token,
        data: { name: `QA AUTH 13969 Inactive Tenant ${stamp}` },
      })
      expect(inactiveTenantRes.status(), 'temp tenant should be created').toBe(201)
      inactiveTenantId = expectId((await readJsonSafe<CreateResponse>(inactiveTenantRes))?.id, 'temp tenant id')

      const scopeCookie = `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId || '__all__')}`
      const inactiveOrgRes = await request.fetch('/api/directory/organizations', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Cookie: scopeCookie,
        },
        data: { name: `QA AUTH 13969 Inactive Org ${stamp}`, tenantId: inactiveTenantId },
      })
      expect(inactiveOrgRes.status(), 'temp org should be created').toBe(201)
      inactiveOrgId = expectId((await readJsonSafe<CreateResponse>(inactiveOrgRes))?.id, 'temp org id')

      const inactiveTenantEmail = `qa-auth-13969-inactive-tenant-${stamp}@example.com`
      const inactiveTenantUserRes = await apiRequest(request, 'POST', '/api/auth/users', {
        token,
        data: { email: inactiveTenantEmail, password, organizationId: inactiveOrgId },
      })
      expect(inactiveTenantUserRes.status(), 'inactive-tenant user should be created').toBe(201)
      inactiveTenantUserId = expectId((await readJsonSafe<CreateResponse>(inactiveTenantUserRes))?.id, 'inactive-tenant user id')

      await withClient(async (client) => {
        await client.query('update tenants set is_active = false where id = $1', [inactiveTenantId])
      })

      const wrongPasswordBody = await expectUniform401(
        await staffLogin(request, { email: activeEmail, password: `${password}-wrong` }),
        'existing user wrong password',
      )
      const unknownNoTenantBody = await expectUniform401(
        await staffLogin(request, { email: unknownEmail, password: `${password}-wrong` }),
        'unknown email without tenantId',
      )
      const unknownWithTenantBody = await expectUniform401(
        await staffLogin(request, { email: unknownEmail, password: `${password}-wrong`, tenantId }),
        'unknown email with tenantId',
      )
      const deactivatedBody = await expectUniform401(
        await staffLogin(request, { email: deactivatedEmail, password }),
        'deactivated user with valid password',
      )
      const inactiveTenantBody = await expectUniform401(
        await staffLogin(request, { email: inactiveTenantEmail, password }),
        'inactive-tenant user with valid password',
      )

      expect(unknownNoTenantBody).toEqual(wrongPasswordBody)
      expect(unknownWithTenantBody).toEqual(wrongPasswordBody)
      expect(deactivatedBody).toEqual(wrongPasswordBody)
      expect(inactiveTenantBody).toEqual(wrongPasswordBody)

      const validLogin = await staffLogin(request, { email: activeEmail, password })
      expect(validLogin.status(), 'valid staff credentials must still succeed').toBe(200)
      const validBody = await readJsonSafe<LoginResponse>(validLogin)
      expect(validBody?.ok).toBe(true)
      expect(typeof validBody?.token).toBe('string')
      expect(validLogin.headers()['set-cookie'] ?? '').toContain('auth_token=')
    } finally {
      if (inactiveTenantId) {
        await withClient(async (client) => {
          await client.query('update tenants set is_active = true where id = $1', [inactiveTenantId])
        }).catch(() => undefined)
      }
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', activeUserId)
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', deactivatedUserId)
      await deleteGeneralEntityIfExists(request, token, '/api/auth/users', inactiveTenantUserId)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/organizations', inactiveOrgId)
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', inactiveTenantId)
    }
  })
})
