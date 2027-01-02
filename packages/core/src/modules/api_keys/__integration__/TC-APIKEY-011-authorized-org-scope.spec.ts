import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['api_keys', 'auth', 'directory', 'customers'],
}

type KeyListBody = {
  items?: Array<{ id?: string; organizationId?: string | null }>
}

type KeyCreateBody = {
  id?: string
  organizationId?: string | null
  error?: string
  code?: string
}

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

async function createKeyInOrg(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string | null,
  data: { name: string; tenantId?: string; organizationId?: string | null; roles?: string[] },
): Promise<APIResponse> {
  if (selectedOrgId === null) {
    return apiRequest(request, 'POST', '/api/api_keys/keys', { token, data })
  }
  return apiRequestWithSelectedOrg(request, 'POST', '/api/api_keys/keys', {
    token,
    selectedOrgId,
    data,
  })
}

async function listKeysInOrg(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string | null,
  search: string,
): Promise<APIResponse> {
  const path = `/api/api_keys/keys?search=${encodeURIComponent(search)}`
  if (selectedOrgId === null) {
    return apiRequest(request, 'GET', path, { token })
  }
  return apiRequestWithSelectedOrg(request, 'GET', path, {
    token,
    selectedOrgId,
  })
}

async function deleteKeyInOrg(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string | null,
  keyId: string,
): Promise<APIResponse> {
  const path = `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`
  if (selectedOrgId === null) {
    return apiRequest(request, 'DELETE', path, { token })
  }
  return apiRequestWithSelectedOrg(request, 'DELETE', path, {
    token,
    selectedOrgId,
  })
}

/**
 * TC-APIKEY-011: Enforce authorized organization scope across API key list,
 * create role-grant checks, and delete operations:
 * - An actor whose home org is orgA but who holds api_keys.{view,create,delete}
 *   only in orgB cannot list, create for, or delete keys in orgA or tenant-wide.
 * - Cross-org role grant: an actor with home orgB, api_keys.create in [orgA, orgB],
 *   and customers.people.view only in orgA cannot use om_selected_org=orgA to grant
 *   the orgA feature role onto an orgB API key.
 * - Invalid/stale om_selected_org selection returns 422 organization_selection_invalid
 *   (clearing cookie on GET, not clearing on writes).
 * - Superadmin visibility of org-scoped and tenant-wide keys remains preserved.
 */
test.describe('TC-APIKEY-011: API keys authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized org scope on list, create role-grant, and delete', async ({ request }) => {
    const superadminToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, 'superadmin'))
    const { tenantId } = getTokenContext(superadminToken)
    expectId(tenantId, 'Superadmin token should carry tenantId')

    const stamp = randomUUID()
    const search = `qa-tc-apikey-011-${stamp}`
    const password = `Qa!${randomUUID()}1`
    const createdKeyIds = new Set<string>()
    const createdUserIds: string[] = []
    const createdRoleIds: string[] = []
    let orgA: string | null = null
    let orgB: string | null = null

    try {
      orgA = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-APIKEY-011 Org A ${stamp}`,
        tenantId,
      })
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-APIKEY-011 Org B ${stamp}`,
        tenantId,
      })

      // Roles for seeding keys in orgA and orgB
      const seedRoleOrgA = await createRoleFixture(request, superadminToken, {
        name: `qa-apikey-011-seed-a-${stamp}`,
        tenantId,
      })
      createdRoleIds.push(seedRoleOrgA)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: seedRoleOrgA,
        features: ['api_keys.create', 'api_keys.view'],
        organizations: [orgA],
      })

      const seedRoleOrgB = await createRoleFixture(request, superadminToken, {
        name: `qa-apikey-011-seed-b-${stamp}`,
        tenantId,
      })
      createdRoleIds.push(seedRoleOrgB)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: seedRoleOrgB,
        features: ['api_keys.create', 'api_keys.view'],
        organizations: [orgB],
      })

      // Cross-org actor: home org = orgA, api_keys.* ONLY in orgB
      const apiKeysOnlyInOrgBRole = await createRoleFixture(request, superadminToken, {
        name: `qa-apikey-011-keys-b-${stamp}`,
        tenantId,
      })
      createdRoleIds.push(apiKeysOnlyInOrgBRole)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: apiKeysOnlyInOrgBRole,
        features: ['api_keys.view', 'api_keys.create', 'api_keys.delete'],
        organizations: [orgB],
      })

      // Feature role scoped ONLY to orgA (used both as actor's orgA grant and grant target)
      const orgACustomerRole = await createRoleFixture(request, superadminToken, {
        name: `qa-apikey-011-cust-a-${stamp}`,
        tenantId,
      })
      createdRoleIds.push(orgACustomerRole)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgACustomerRole,
        features: ['customers.people.view'],
        organizations: [orgA],
      })

      // Multi-org API-key role across [orgA, orgB] (without customers.people.view)
      const apiKeysBothOrgsRole = await createRoleFixture(request, superadminToken, {
        name: `qa-apikey-011-keys-ab-${stamp}`,
        tenantId,
      })
      createdRoleIds.push(apiKeysBothOrgsRole)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: apiKeysBothOrgsRole,
        features: ['api_keys.view', 'api_keys.create', 'api_keys.delete'],
        organizations: [orgA, orgB],
      })

      const seedAEmail = `qa-apikey-011-seeda-${stamp}@example.com`
      const seedAUserId = await createUserFixture(request, superadminToken, {
        email: seedAEmail,
        password,
        organizationId: orgA,
        roles: [seedRoleOrgA],
      })
      createdUserIds.push(seedAUserId)

      const seedBEmail = `qa-apikey-011-seedb-${stamp}@example.com`
      const seedBUserId = await createUserFixture(request, superadminToken, {
        email: seedBEmail,
        password,
        organizationId: orgB,
        roles: [seedRoleOrgB],
      })
      createdUserIds.push(seedBUserId)

      // Actor 1: home org A, api_keys.* only in org B
      const crossOrgEmail = `qa-apikey-011-cross-${stamp}@example.com`
      const crossOrgUserId = await createUserFixture(request, superadminToken, {
        email: crossOrgEmail,
        password,
        organizationId: orgA,
        roles: [apiKeysOnlyInOrgBRole],
      })
      createdUserIds.push(crossOrgUserId)

      // Actor 2: home org B, api_keys.* in [orgA, orgB], customers.people.view ONLY in orgA
      const multiOrgEmail = `qa-apikey-011-multi-${stamp}@example.com`
      const multiOrgUserId = await createUserFixture(request, superadminToken, {
        email: multiOrgEmail,
        password,
        organizationId: orgB,
        roles: [apiKeysBothOrgsRole, orgACustomerRole],
      })
      createdUserIds.push(multiOrgUserId)

      const seedAToken = await withCredentialIsolatedRequest((iso) => getAuthToken(iso, seedAEmail, password))
      const seedBToken = await withCredentialIsolatedRequest((iso) => getAuthToken(iso, seedBEmail, password))
      const crossOrgToken = await withCredentialIsolatedRequest((iso) => getAuthToken(iso, crossOrgEmail, password))
      const multiOrgToken = await withCredentialIsolatedRequest((iso) => getAuthToken(iso, multiOrgEmail, password))

      // Seed keys: one in orgA, one in orgB, one tenant-wide
      const resKeyA = await createKeyInOrg(request, seedAToken, orgA, {
        name: `${search} org-a`,
        tenantId,
        organizationId: orgA,
      })
      expect(resKeyA.status(), 'Seed key in orgA should succeed').toBe(201)
      const keyInOrgA = expectId((await readJsonSafe<KeyCreateBody>(resKeyA))?.id, 'keyInOrgA id')
      createdKeyIds.add(keyInOrgA)

      const resKeyB = await createKeyInOrg(request, seedBToken, orgB, {
        name: `${search} org-b`,
        tenantId,
        organizationId: orgB,
      })
      expect(resKeyB.status(), 'Seed key in orgB should succeed').toBe(201)
      const keyInOrgB = expectId((await readJsonSafe<KeyCreateBody>(resKeyB))?.id, 'keyInOrgB id')
      createdKeyIds.add(keyInOrgB)

      const resTenantKey = await createKeyInOrg(request, superadminToken, null, {
        name: `${search} tenant-wide`,
        tenantId,
        organizationId: null,
      })
      expect(resTenantKey.status(), 'Seed tenant-wide key should succeed').toBe(201)
      const tenantWideKey = expectId((await readJsonSafe<KeyCreateBody>(resTenantKey))?.id, 'tenantWideKey id')
      createdKeyIds.add(tenantWideKey)

      // 1. LIST scoping for crossOrgActor (home org A, api_keys.view only in org B)
      const listInOrgB = await listKeysInOrg(request, crossOrgToken, orgB, search)
      expect(listInOrgB.status(), 'Listing in authorized orgB should succeed').toBe(200)
      const listedIdsInOrgB = ((await readJsonSafe<KeyListBody>(listInOrgB))?.items ?? [])
        .map((item) => item.id)
        .filter((id): id is string => typeof id === 'string')
      expect(listedIdsInOrgB, 'Actor with api_keys.view only in orgB must see only orgB key').toEqual([keyInOrgB])

      const listWithAll = await listKeysInOrg(request, crossOrgToken, '__all__', search)
      expect(listWithAll.status(), 'Listing under __all__ for orgB-only actor should succeed within orgB scope').toBe(200)
      const listedIdsWithAll = ((await readJsonSafe<KeyListBody>(listWithAll))?.items ?? [])
        .map((item) => item.id)
        .filter((id): id is string => typeof id === 'string')
      expect(listedIdsWithAll, '__all__ must not fall back to home orgA or expose tenant-wide keys').toEqual([keyInOrgB])

      // Stale / nonexistent org cookie must return 422 and clear cookie on GET
      const staleOrgId = randomUUID()
      const listStale = await listKeysInOrg(request, crossOrgToken, staleOrgId, search)
      expect(listStale.status(), 'Stale om_selected_org must return 422 on GET').toBe(422)
      const staleListBody = await readJsonSafe<KeyCreateBody>(listStale)
      expect(staleListBody?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(listStale), 'GET 422 must expire stale om_selected_org cookie').toBe(true)

      // Selecting unauthorized home orgA must be rejected (422 or 403) without returning orgA keys
      const listInHomeOrgA = await listKeysInOrg(request, crossOrgToken, orgA, search)
      expect([403, 422], 'Selecting unauthorized home orgA must be rejected').toContain(listInHomeOrgA.status())

      // 2. CREATE scoping for crossOrgActor (home org A, api_keys.create only in org B)
      const createForHomeOrgA = await createKeyInOrg(request, crossOrgToken, orgB, {
        name: `${search} forbidden-org-a`,
        organizationId: orgA,
      })
      const createForHomeOrgABody = await readJsonSafe<KeyCreateBody>(createForHomeOrgA)
      if (createForHomeOrgABody?.id) createdKeyIds.add(createForHomeOrgABody.id)
      expect(createForHomeOrgA.status(), 'Cannot create key targeting home orgA using orgB api_keys.create').toBe(403)

      const createTenantWide = await createKeyInOrg(request, crossOrgToken, orgB, {
        name: `${search} forbidden-tenant-wide`,
        organizationId: null,
      })
      const createTenantWideBody = await readJsonSafe<KeyCreateBody>(createTenantWide)
      if (createTenantWideBody?.id) createdKeyIds.add(createTenantWideBody.id)
      expect(createTenantWide.status(), 'Restricted orgB actor cannot create tenant-wide key').toBe(403)

      const createWithAllOmittedOrg = await createKeyInOrg(request, crossOrgToken, '__all__', {
        name: `${search} forbidden-omitted-org`,
      })
      const createWithAllBody = await readJsonSafe<KeyCreateBody>(createWithAllOmittedOrg)
      if (createWithAllBody?.id) createdKeyIds.add(createWithAllBody.id)
      expect(createWithAllOmittedOrg.status(), 'Omitting organizationId under __all__ must not fall back to home orgA').toBe(403)

      const createWithStaleOrg = await createKeyInOrg(request, crossOrgToken, staleOrgId, {
        name: `${search} stale-create`,
        organizationId: orgB,
      })
      const createWithStaleBody = await readJsonSafe<KeyCreateBody>(createWithStaleOrg)
      if (createWithStaleBody?.id) createdKeyIds.add(createWithStaleBody.id)
      expect(createWithStaleOrg.status(), 'POST with stale om_selected_org must return 422').toBe(422)
      expect(createWithStaleBody?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(createWithStaleOrg), 'POST 422 must not clear om_selected_org cookie').toBe(false)

      // 3. Cross-org role-grant scoping for multiOrgActor (home org B, api_keys.create in [orgA, orgB],
      //    customers.people.view ONLY in orgA)
      const crossOrgRoleGrantViaOrgACookie = await createKeyInOrg(request, multiOrgToken, orgA, {
        name: `${search} cross-org-role-grant`,
        organizationId: orgB,
        roles: [orgACustomerRole],
      })
      const crossOrgRoleGrantBody = await readJsonSafe<KeyCreateBody>(crossOrgRoleGrantViaOrgACookie)
      if (crossOrgRoleGrantBody?.id) createdKeyIds.add(crossOrgRoleGrantBody.id)
      expect(
        crossOrgRoleGrantViaOrgACookie.status(),
        'Must check grantable roles against target orgB, not selected orgA',
      ).toBe(403)

      const crossOrgRoleGrantViaOrgBCookie = await createKeyInOrg(request, multiOrgToken, orgB, {
        name: `${search} cross-org-role-grant-b`,
        organizationId: orgB,
        roles: [orgACustomerRole],
      })
      const crossOrgRoleGrantBBody = await readJsonSafe<KeyCreateBody>(crossOrgRoleGrantViaOrgBCookie)
      if (crossOrgRoleGrantBBody?.id) createdKeyIds.add(crossOrgRoleGrantBBody.id)
      expect(
        crossOrgRoleGrantViaOrgBCookie.status(),
        'Must reject granting orgA-only feature role on an orgB key',
      ).toBe(403)

      const validOrgBKey = await createKeyInOrg(request, multiOrgToken, orgB, {
        name: `${search} multi-valid-b`,
        organizationId: orgB,
        roles: [],
      })
      expect(validOrgBKey.status(), 'Multi-org actor should create a valid orgB key without out-of-scope roles').toBe(201)
      const validOrgBKeyBody = await readJsonSafe<KeyCreateBody>(validOrgBKey)
      if (validOrgBKeyBody?.id) createdKeyIds.add(validOrgBKeyBody.id)
      expect(validOrgBKeyBody?.organizationId).toBe(orgB)

      // 4. DELETE scoping for crossOrgActor (home org A, api_keys.delete only in org B)
      const deleteHomeOrgKey = await deleteKeyInOrg(request, crossOrgToken, orgB, keyInOrgA)
      expect(deleteHomeOrgKey.status(), 'OrgB-only actor must not delete home orgA key').toBe(404)

      const deleteTenantKey = await deleteKeyInOrg(request, crossOrgToken, orgB, tenantWideKey)
      expect(deleteTenantKey.status(), 'OrgB-only actor must not delete tenant-wide key').toBe(404)

      const deleteWithStaleOrg = await deleteKeyInOrg(request, crossOrgToken, staleOrgId, keyInOrgB)
      expect(deleteWithStaleOrg.status(), 'DELETE with stale om_selected_org must return 422').toBe(422)
      expect(hasExpiredSelectedOrgCookie(deleteWithStaleOrg), 'DELETE 422 must not clear om_selected_org cookie').toBe(false)

      // Confirm orgA key and tenant-wide key still exist for superadmin
      const superadminListInOrgA = await listKeysInOrg(request, superadminToken, orgA, search)
      expect(superadminListInOrgA.status()).toBe(200)
      const superadminIdsInOrgA = ((await readJsonSafe<KeyListBody>(superadminListInOrgA))?.items ?? [])
        .map((item) => item.id)
        .filter((id): id is string => typeof id === 'string')
      expect(superadminIdsInOrgA).toEqual(expect.arrayContaining([keyInOrgA, tenantWideKey]))

      // OrgB-only actor CAN delete keyInOrgB when orgB is selected
      const deleteAllowedOrgBKey = await deleteKeyInOrg(request, crossOrgToken, orgB, keyInOrgB)
      expect(deleteAllowedOrgBKey.status(), 'OrgB-only actor should delete authorized orgB key').toBe(200)
      createdKeyIds.delete(keyInOrgB)
    } finally {
      for (const keyId of createdKeyIds) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, {
          token: superadminToken,
        }).catch(() => undefined)
      }
      for (const userId of createdUserIds) {
        await deleteUserIfExists(request, superadminToken, userId)
      }
      for (const roleId of createdRoleIds) {
        await deleteRoleIfExists(request, superadminToken, roleId)
      }
      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await deleteOrganizationIfExists(request, superadminToken, orgA)
    }
  })
})
