import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

type KeyBody = {
  id?: string
  secret?: string
  tenantId?: string | null
  organizationId?: string | null
  fieldErrors?: { tenantId?: string; organizationId?: string }
}

async function createTenantFixture(
  request: APIRequestContext,
  token: string,
  name: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token,
    data: { name },
  })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  return expectId(body?.id, 'Tenant creation response should include id')
}

async function postWithCookie(
  request: APIRequestContext,
  token: string,
  cookie: string,
  data: Record<string, unknown>,
) {
  return request.fetch('/api/api_keys/keys', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Cookie: cookie,
    },
    data,
  })
}

async function listWithCookie(
  request: APIRequestContext,
  token: string,
  cookie: string,
  search: string,
) {
  return request.fetch(`/api/api_keys/keys?search=${encodeURIComponent(search)}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Cookie: cookie,
    },
  })
}

async function assertKeyAuthenticates(secret: string): Promise<void> {
  await withCredentialIsolatedRequest(async (keyRequest) => {
    let authenticated = await keyRequest.get('/api/api_keys/keys', {
      headers: { 'x-api-key': secret },
    })
    for (let attempt = 0; authenticated.status() === 429 && attempt < 4; attempt++) {
      const retryAfter = Number(authenticated.headers()['retry-after'])
      expect(retryAfter, 'Capacity overload must include retry guidance').toBeGreaterThan(0)
      await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000))
      authenticated = await keyRequest.get('/api/api_keys/keys', {
        headers: { 'x-api-key': secret },
      })
    }
    expect(authenticated.status(), 'Own-tenant tenant-wide key should authenticate without a session').toBe(200)
  })
}

/**
 * TC-APIKEY-010: Align tenant-wide API-key creation with creator tenant (#8444)
 *
 * A superadmin whose account belongs to Tenant A must not be issued an unusable
 * tenant-wide (or organization-bound) API key targeting Tenant B or null.
 * Own-tenant tenant-wide keys (including uppercase tenant UUIDs and non-superadmin
 * creators with unrestricted organization scope) must remain creatable and usable.
 */
test.describe('TC-APIKEY-010: Reject cross-tenant API-key creation before issuance (#8444)', () => {
  test('rejects cross-tenant tenant-wide keys and preserves own-tenant tenant-wide authentication', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId: homeTenantId } = getTokenContext(superadminToken)
    expectId(homeTenantId, 'Superadmin token should carry home tenant')

    const stamp = randomUUID()
    const password = `Qa!${randomUUID()}1`
    const keyIds = new Map<string, { tenantCookie?: string }>()
    let foreignTenantId: string | null = null
    let foreignOrgId: string | null = null
    let homeOrgId: string | null = null
    let homeRoleId: string | null = null
    let homeUserId: string | null = null

    try {
      foreignTenantId = await createTenantFixture(request, superadminToken, `QA APIKEY-010 Foreign ${stamp}`)
      foreignOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA APIKEY-010 Foreign Org ${stamp}`,
        tenantId: foreignTenantId,
      })
      homeOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA APIKEY-010 Home Org ${stamp}`,
        tenantId: homeTenantId,
      })
      homeRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-apikey-010-${stamp}`,
        tenantId: homeTenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: homeRoleId,
        features: ['api_keys.create', 'api_keys.view', 'api_keys.delete'],
        organizations: null,
      })
      const homeEmail = `qa-apikey-010-${stamp}@example.com`
      homeUserId = await createUserFixture(request, superadminToken, {
        email: homeEmail,
        password,
        organizationId: homeOrgId,
        roles: [homeRoleId],
      })
      const homeUserToken = await getAuthToken(request, homeEmail, password)

      const foreignTenantCookie = `om_selected_tenant=${encodeURIComponent(foreignTenantId)}`
      const foreignTenantListCookie = [
        foreignTenantCookie,
        `om_selected_org=${encodeURIComponent(foreignOrgId)}`,
      ].join('; ')
      const rejectedCases: Array<{ label: string; useCookie: boolean; data: Record<string, unknown> }> = [
        {
          label: 'explicit foreign tenant tenant-wide',
          useCookie: false,
          data: { name: `QA APIKEY-010 rejected explicit ${stamp}`, tenantId: foreignTenantId, organizationId: null, roles: [] },
        },
        {
          label: 'explicit foreign tenant with home role',
          useCookie: false,
          data: { name: `QA APIKEY-010 rejected explicit role ${stamp}`, tenantId: foreignTenantId, organizationId: null, roles: [homeRoleId] },
        },
        {
          label: 'selected-tenant cookie tenant-wide',
          useCookie: true,
          data: { name: `QA APIKEY-010 rejected cookie ${stamp}`, organizationId: null, roles: [] },
        },
        {
          label: 'explicit foreign tenant organization-bound',
          useCookie: false,
          data: { name: `QA APIKEY-010 rejected org ${stamp}`, tenantId: foreignTenantId, organizationId: foreignOrgId, roles: [] },
        },
        {
          label: 'explicit null tenant',
          useCookie: false,
          data: { name: `QA APIKEY-010 rejected null ${stamp}`, tenantId: null, organizationId: null, roles: [] },
        },
        {
          label: 'explicit null tenant with home role',
          useCookie: false,
          data: { name: `QA APIKEY-010 rejected null role ${stamp}`, tenantId: null, organizationId: null, roles: [homeRoleId] },
        },
      ]

      const nonSuperadminCrossTenant = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: homeUserToken,
        data: { name: `QA APIKEY-010 forbidden cross-tenant ${stamp}`, tenantId: foreignTenantId, organizationId: null, roles: [] },
      })
      const nonSuperadminBody = await readJsonSafe<KeyBody>(nonSuperadminCrossTenant)
      if (nonSuperadminBody?.id) keyIds.set(nonSuperadminBody.id, { tenantCookie: foreignTenantListCookie })
      expect(nonSuperadminCrossTenant.status(), 'Non-superadmin cross-tenant creation must remain forbidden').toBe(403)
      expect(nonSuperadminBody?.secret).toBeUndefined()

      for (const entry of rejectedCases) {
        const response = entry.useCookie
          ? await postWithCookie(request, superadminToken, foreignTenantCookie, entry.data)
          : await apiRequest(request, 'POST', '/api/api_keys/keys', { token: superadminToken, data: entry.data })
        const body = await readJsonSafe<KeyBody>(response)
        if (body?.id) {
          keyIds.set(body.id, entry.data.tenantId === foreignTenantId || entry.useCookie ? { tenantCookie: foreignTenantListCookie } : {})
        }
        expect(response.status(), `${entry.label} must be rejected`).toBe(400)
        expect(body?.fieldErrors?.tenantId, `${entry.label} must report tenantId field error`).toBeTruthy()
        expect(body?.id, `${entry.label} must not persist an API key`).toBeUndefined()
        expect(body?.secret, `${entry.label} must not disclose a secret`).toBeUndefined()

        const listName = String(entry.data.name)
        const list = entry.data.tenantId === foreignTenantId || entry.useCookie
          ? await listWithCookie(request, superadminToken, foreignTenantListCookie, listName)
          : await apiRequest(request, 'GET', `/api/api_keys/keys?search=${encodeURIComponent(listName)}`, { token: superadminToken })
        expect(list.status()).toBe(200)
        expect((await readJsonSafe<{ items?: unknown[] }>(list))?.items).toEqual([])
      }

      const allowedCases: Array<{ label: string; token: string; tenantId: string; roles: string[] }> = [
        { label: 'superadmin own-tenant', token: superadminToken, tenantId: homeTenantId, roles: [homeRoleId] },
        { label: 'superadmin own-tenant uppercase', token: superadminToken, tenantId: homeTenantId.toUpperCase(), roles: [homeRoleId] },
        { label: 'non-superadmin own-tenant', token: homeUserToken, tenantId: homeTenantId, roles: [homeRoleId] },
      ]

      for (const entry of allowedCases) {
        const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
          token: entry.token,
          data: {
            name: `QA APIKEY-010 allowed ${entry.label} ${stamp}`,
            tenantId: entry.tenantId,
            organizationId: null,
            roles: entry.roles,
          },
        })
        const body = await readJsonSafe<KeyBody>(response)
        if (body?.id) keyIds.set(body.id, {})
        expect(response.status(), `${entry.label} tenant-wide key should remain creatable`).toBe(201)
        expect(body?.tenantId?.toLowerCase() ?? null).toBe(homeTenantId.toLowerCase())
        expect(body?.organizationId).toBeNull()
        const secret = expectId(body?.secret, `${entry.label} creation must return a secret`)
        await assertKeyAuthenticates(secret)
      }
    } finally {
      for (const [id, meta] of keyIds.entries()) {
        if (meta.tenantCookie) {
          await request.fetch(`/api/api_keys/keys?id=${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: {
              Authorization: `Bearer ${superadminToken}`,
              'Content-Type': 'application/json',
              Cookie: meta.tenantCookie,
            },
          }).catch(() => undefined)
        } else {
          await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(id)}`, { token: superadminToken }).catch(() => undefined)
        }
      }
      await deleteUserIfExists(request, superadminToken, homeUserId)
      await deleteRoleIfExists(request, superadminToken, homeRoleId)
      await deleteOrganizationIfExists(request, superadminToken, homeOrgId)
      await deleteOrganizationIfExists(request, superadminToken, foreignOrgId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', foreignTenantId)
    }
  })
})
