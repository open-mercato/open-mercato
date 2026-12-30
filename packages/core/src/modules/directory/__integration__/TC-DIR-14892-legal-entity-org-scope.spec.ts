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
import { deleteUserAclInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'configs', 'directory'],
}

const TENANTS_PATH = '/api/directory/tenants'
const LEGAL_ENTITY_PATH = '/api/directory/legal-entity'

function getSetCookieHeaders(response: Awaited<ReturnType<APIRequestContext['fetch']>>): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: Awaited<ReturnType<APIRequestContext['fetch']>>): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

function cookieHeader(parts: { orgId?: string; tenantId?: string }): Record<string, string> {
  const cookies: string[] = []
  if (parts.tenantId) cookies.push(`om_selected_tenant=${encodeURIComponent(parts.tenantId)}`)
  if (parts.orgId) cookies.push(`om_selected_org=${encodeURIComponent(parts.orgId)}`)
  return { Cookie: cookies.join('; ') }
}

/**
 * TC-DIR-14892: Verify authorized organization scope enforcement on GET/PUT /api/directory/legal-entity
 * (GHSA-gc7f-6wj9-chc2):
 * - Authorized tenant-wide actor with non-home selected org and __all__ succeeds on GET and PUT
 * - Cross-org / unavailable selected org returns 422 organization_selection_invalid
 *   (expiring om_selected_org on GET only, preserving cookie on PUT and never mutating state)
 * - Explicitly empty organization scope (allowedIds: []) returns 403 on GET and PUT without clearing cookie
 * - Feature-scope-restricted actor (feature granted in orgA only, another feature in orgB):
 *   GET succeeds in orgA, returns 403 in orgB; PUT fails closed 403 in both orgs (tenant-wide write)
 * - Non-superadmin attempting scope=instance returns 403
 * - Superadmin preserves scope=instance read even with a stale org cookie, while tenant scope still
 *   enforces valid organization selection (200 for valid org, 422 for stale org)
 */
test.describe('TC-DIR-14892: directory legal-entity authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized organization scope on GET and PUT while preserving superadmin instance scope', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const password = 'StrongSecret123!'
    const staleOrgId = randomUUID()

    let tenantId: string | null = null
    const organizationIds: string[] = []
    const roleIds: string[] = []
    const userIds: string[] = []
    const userAclUserIds: string[] = []

    try {
      // 1. Provision isolated disposable tenant + two organizations (orgA, orgB).
      const tenantRes = await apiRequest(request, 'POST', TENANTS_PATH, {
        token: superadminToken,
        data: { name: `QA Dir 14892 Tenant ${stamp}` },
      })
      expect(tenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'tenant id')

      const orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Dir 14892 Org A ${stamp}`,
        tenantId,
      })
      organizationIds.push(orgAId)

      const orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Dir 14892 Org B ${stamp}`,
        tenantId,
      })
      organizationIds.push(orgBId)

      // 2. Unrestricted tenant-wide legal entity manager (home org = orgA, organizations = null).
      const managerEmail = `qa-dir-14892-mgr-${stamp}@example.test`
      const managerUserId = await createUserFixture(request, superadminToken, {
        email: managerEmail,
        password,
        organizationId: orgAId,
        roles: [],
        name: `QA 14892 Manager ${stamp}`,
      })
      userIds.push(managerUserId)
      userAclUserIds.push(managerUserId)
      await setUserAclInDb({
        userId: managerUserId,
        tenantId,
        features: ['directory.legal_entity.manage'],
        organizations: null,
      })

      // 3. Restricted user allowed only in orgA (home org = orgA, organizations = [orgA]).
      const orgAOnlyEmail = `qa-dir-14892-orga-${stamp}@example.test`
      const orgAOnlyUserId = await createUserFixture(request, superadminToken, {
        email: orgAOnlyEmail,
        password,
        organizationId: orgAId,
        roles: [],
        name: `QA 14892 OrgA Only ${stamp}`,
      })
      userIds.push(orgAOnlyUserId)
      userAclUserIds.push(orgAOnlyUserId)
      await setUserAclInDb({
        userId: orgAOnlyUserId,
        tenantId,
        features: ['directory.legal_entity.manage'],
        organizations: [orgAId],
      })

      // 4. Empty-scope user (home org = orgA, organizations = []).
      const emptyScopeEmail = `qa-dir-14892-empty-${stamp}@example.test`
      const emptyScopeUserId = await createUserFixture(request, superadminToken, {
        email: emptyScopeEmail,
        password,
        organizationId: orgAId,
        roles: [],
        name: `QA 14892 Empty Scope ${stamp}`,
      })
      userIds.push(emptyScopeUserId)
      userAclUserIds.push(emptyScopeUserId)
      await setUserAclInDb({
        userId: emptyScopeUserId,
        tenantId,
        features: ['directory.legal_entity.manage'],
        organizations: [],
      })

      // 5. Feature-scope-restricted user: legal_entity.manage in orgA, unrelated feature in orgB.
      const legalRoleName = `qa-dir-14892-legal-orga-${stamp}`
      const legalRoleId = await createRoleFixture(request, superadminToken, {
        name: legalRoleName,
        tenantId,
      })
      roleIds.push(legalRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: legalRoleId,
        features: ['directory.legal_entity.manage'],
        organizations: [orgAId],
      })

      const orgBViewRoleName = `qa-dir-14892-view-orgb-${stamp}`
      const orgBViewRoleId = await createRoleFixture(request, superadminToken, {
        name: orgBViewRoleName,
        tenantId,
      })
      roleIds.push(orgBViewRoleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBViewRoleId,
        features: ['directory.organizations.view'],
        organizations: [orgBId],
      })

      const featureScopedEmail = `qa-dir-14892-feat-${stamp}@example.test`
      const featureScopedUserId = await createUserFixture(request, superadminToken, {
        email: featureScopedEmail,
        password,
        organizationId: orgAId,
        roles: [legalRoleName, orgBViewRoleName],
        name: `QA 14892 Feature Scoped ${stamp}`,
      })
      userIds.push(featureScopedUserId)

      const managerToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, managerEmail, password))
      const orgAOnlyToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, orgAOnlyEmail, password))
      const emptyScopeToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, emptyScopeEmail, password))
      const featureScopedToken = await withCredentialIsolatedRequest((ctx) =>
        getAuthToken(ctx, featureScopedEmail, password),
      )

      // A. Authorized tenant-wide manager succeeds with non-home selected org (orgB) and __all__.
      const initialSavedName = `Legal Scope Controller ${stamp} Ltd.`
      const putOrgB = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: cookieHeader({ orgId: orgBId }),
        data: {
          name: initialSavedName,
          email: `privacy-${stamp}@example.test`,
        },
      })
      expect(putOrgB.status(), 'Authorized tenant-wide PUT with selected orgB should return 200').toBe(200)
      const putOrgBBody = await readJsonSafe<{ identity?: { name?: string }; scope?: string; updatedAt?: string | null }>(
        putOrgB,
      )
      expect(putOrgBBody?.scope).toBe('tenant')
      expect(putOrgBBody?.identity?.name).toBe(initialSavedName)

      const getOrgB = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: cookieHeader({ orgId: orgBId }),
      })
      expect(getOrgB.status(), 'Authorized GET with selected orgB should return 200').toBe(200)
      expect((await readJsonSafe<{ identity?: { name?: string } }>(getOrgB))?.identity?.name).toBe(initialSavedName)

      const getAllOrgs = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: cookieHeader({ orgId: '__all__' }),
      })
      expect(getAllOrgs.status(), 'Authorized GET with __all__ should return 200').toBe(200)

      const updatedAllOrgsName = `Legal Scope All-Orgs ${stamp} GmbH`
      const putAllOrgs = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: cookieHeader({ orgId: '__all__' }),
        data: { name: updatedAllOrgsName },
      })
      expect(putAllOrgs.status(), 'Authorized PUT with __all__ should return 200').toBe(200)

      // B. Unavailable / stale org selection -> 422 organization_selection_invalid (GET clears cookie, PUT preserves).
      const staleGet = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: cookieHeader({ orgId: staleOrgId }),
      })
      expect(staleGet.status(), 'GET with stale om_selected_org must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(staleGet))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(staleGet), 'GET 422 must expire om_selected_org cookie').toBe(true)

      const stalePut = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: cookieHeader({ orgId: staleOrgId }),
        data: { name: 'Should Never Persist Stale Org' },
      })
      expect(stalePut.status(), 'PUT with stale om_selected_org must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(stalePut))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(stalePut), 'PUT 422 must NOT expire om_selected_org cookie').toBe(false)

      // C. Cross-org selection by orgA-restricted user targeting orgB -> 422 (GET clears cookie, PUT preserves).
      const crossOrgGet = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: orgAOnlyToken,
        headers: cookieHeader({ orgId: orgBId }),
      })
      expect(crossOrgGet.status(), 'orgA-restricted GET selecting orgB must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(crossOrgGet))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(crossOrgGet), 'cross-org GET 422 must expire om_selected_org cookie').toBe(true)

      const crossOrgPut = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: orgAOnlyToken,
        headers: cookieHeader({ orgId: orgBId }),
        data: { name: 'Should Never Persist Cross Org' },
      })
      expect(crossOrgPut.status(), 'orgA-restricted PUT selecting orgB must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(crossOrgPut))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(crossOrgPut), 'cross-org PUT 422 must NOT expire om_selected_org cookie').toBe(false)

      // D. Explicitly empty organization scope -> 403 on GET and PUT, never clears cookie.
      for (const headers of [undefined, cookieHeader({ orgId: orgAId })]) {
        const emptyGet = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
          token: emptyScopeToken,
          ...(headers ? { headers } : {}),
        })
        expect(emptyGet.status(), 'Empty-scope GET must return 403').toBe(403)
        expect(hasExpiredSelectedOrgCookie(emptyGet), 'Empty-scope GET 403 must not expire cookie').toBe(false)

        const emptyPut = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
          token: emptyScopeToken,
          ...(headers ? { headers } : {}),
          data: { name: 'Should Never Persist Empty Scope' },
        })
        expect(emptyPut.status(), 'Empty-scope PUT must return 403').toBe(403)
        expect(hasExpiredSelectedOrgCookie(emptyPut), 'Empty-scope PUT 403 must not expire cookie').toBe(false)
      }

      // E. Feature-scope-restricted user: GET allowed in orgA, 403 in orgB; PUT 403 in both (requires tenant-wide access).
      const featGetOrgA = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: featureScopedToken,
        headers: cookieHeader({ orgId: orgAId }),
      })
      expect(featGetOrgA.status(), 'Feature-scoped GET in authorized orgA should return 200').toBe(200)

      const featGetOrgB = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: featureScopedToken,
        headers: cookieHeader({ orgId: orgBId }),
      })
      expect(featGetOrgB.status(), 'Feature-scoped GET in orgB without feature must return 403').toBe(403)
      expect(hasExpiredSelectedOrgCookie(featGetOrgB), 'Feature-rejected GET 403 must not expire cookie').toBe(false)

      const featPutOrgA = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: featureScopedToken,
        headers: cookieHeader({ orgId: orgAId }),
        data: { name: 'Should Not Write Without Tenant-Wide Access' },
      })
      expect(featPutOrgA.status(), 'Org-scoped PUT must return 403 (requires tenant-wide access)').toBe(403)

      const featPutOrgB = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: featureScopedToken,
        headers: cookieHeader({ orgId: orgBId }),
        data: { name: 'Should Not Write In Feature-Denied Org' },
      })
      expect(featPutOrgB.status(), 'Feature-rejected PUT in orgB must return 403').toBe(403)

      // F. Non-superadmin cannot read or write instance scope.
      const nonSuperInstanceGet = await apiRequest(request, 'GET', `${LEGAL_ENTITY_PATH}?scope=instance`, {
        token: managerToken,
      })
      expect(nonSuperInstanceGet.status(), 'Non-superadmin GET scope=instance must return 403').toBe(403)

      const nonSuperInstancePut = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: managerToken,
        data: { scope: 'instance', name: 'Forbidden Instance Write' },
      })
      expect(nonSuperInstancePut.status(), 'Non-superadmin PUT scope=instance must return 403').toBe(403)

      // Verify none of the rejected PUTs mutated the tenant's saved identity.
      const verifyUnchanged = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: managerToken,
        headers: cookieHeader({ orgId: orgAId }),
      })
      expect(verifyUnchanged.status()).toBe(200)
      expect((await readJsonSafe<{ identity?: { name?: string } }>(verifyUnchanged))?.identity?.name).toBe(
        updatedAllOrgsName,
      )

      // G. Superadmin preserves instance-scope read even with a stale org cookie, while tenant scope enforces org selection.
      const superInstanceGet = await apiRequest(request, 'GET', `${LEGAL_ENTITY_PATH}?scope=instance`, {
        token: superadminToken,
        headers: cookieHeader({ tenantId, orgId: staleOrgId }),
      })
      expect(superInstanceGet.status(), 'Superadmin GET scope=instance must succeed even with stale org cookie').toBe(200)
      const superInstanceBody = await readJsonSafe<{ scope?: string; canManageInstance?: boolean }>(superInstanceGet)
      expect(superInstanceBody?.scope).toBe('instance')
      expect(superInstanceBody?.canManageInstance).toBe(true)

      const superTenantStaleGet = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: superadminToken,
        headers: cookieHeader({ tenantId, orgId: staleOrgId }),
      })
      expect(superTenantStaleGet.status(), 'Superadmin tenant-scoped GET with stale org cookie must return 422').toBe(422)
      expect((await readJsonSafe<{ code?: string }>(superTenantStaleGet))?.code).toBe('organization_selection_invalid')
      expect(hasExpiredSelectedOrgCookie(superTenantStaleGet)).toBe(true)

      const superTenantStalePut = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: superadminToken,
        headers: cookieHeader({ tenantId, orgId: staleOrgId }),
        data: { name: 'Superadmin Stale Should Fail' },
      })
      expect(superTenantStalePut.status(), 'Superadmin tenant-scoped PUT with stale org cookie must return 422').toBe(422)
      expect(hasExpiredSelectedOrgCookie(superTenantStalePut)).toBe(false)

      const superTenantValidName = `Superadmin Valid OrgB ${stamp} Inc.`
      const superTenantValidPut = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: superadminToken,
        headers: cookieHeader({ tenantId, orgId: orgBId }),
        data: { name: superTenantValidName },
      })
      expect(superTenantValidPut.status(), 'Superadmin tenant-scoped PUT with valid orgB should return 200').toBe(200)
      const superTenantValidBody = await readJsonSafe<{ identity?: { name?: string }; scope?: string; canManageInstance?: boolean }>(
        superTenantValidPut,
      )
      expect(superTenantValidBody?.scope).toBe('tenant')
      expect(superTenantValidBody?.canManageInstance).toBe(true)
      expect(superTenantValidBody?.identity?.name).toBe(superTenantValidName)
    } finally {
      if (tenantId) {
        await withClient(async (client) => {
          await client.query('delete from module_configs where tenant_id = $1', [tenantId])
        }).catch(() => undefined)
      }
      for (const userId of userAclUserIds) {
        await deleteUserAclInDb(userId).catch(() => undefined)
      }
      for (const userId of userIds) {
        await deleteUserIfExists(request, superadminToken, userId).catch(() => undefined)
      }
      for (const roleId of roleIds) {
        await deleteRoleIfExists(request, superadminToken, roleId).catch(() => undefined)
      }
      for (const orgId of organizationIds) {
        await deleteOrganizationIfExists(request, superadminToken, orgId).catch(() => undefined)
      }
      await deleteGeneralEntityIfExists(request, superadminToken, TENANTS_PATH, tenantId).catch(() => undefined)
    }
  })
})
