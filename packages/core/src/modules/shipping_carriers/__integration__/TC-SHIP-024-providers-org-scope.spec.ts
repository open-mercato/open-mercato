import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIResponse } from '@playwright/test'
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
import {
  clearUserHomeOrganization,
  deleteUserAclInDb,
  setUserAclInDb,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'shipping_carriers'],
}

const PROVIDERS_PATH = '/api/shipping-carriers/providers'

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

/**
 * TC-SHIP-024: Verify authorized organization scope enforcement on GET /api/shipping-carriers/providers:
 * - Authorized multi-org actor succeeds in a non-home selected org (orgB)
 * - Floating actor (auth.orgId = null) succeeds in an authorized selected org (orgB)
 * - Unrestricted tenant-wide actor and superadmin succeed with om_selected_org=__all__ and valid org
 * - Cross-org, stale nonexistent, or malformed om_selected_org returns 422 organization_selection_invalid
 *   and expires om_selected_org cookie on GET (including for superadmin)
 * - Explicitly empty organization scope (organizations: []) returns 403 without clearing cookie
 * - Feature-scope-restricted actor (home orgB with shipping_carriers.view, non-home orgA with
 *   shipping_carriers.manage) succeeds in orgA and returns 403 in orgB and under __all__ without clearing cookie
 * - Caller holding only shipping_carriers.view receives 403
 * - Unauthenticated caller receives 401 in a cookie-isolated request context
 */
test.describe('TC-SHIP-024: shipping carriers providers authorized organization scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized selected org, __all__, 422 invalid selection, and 403 empty/feature scope', async ({ request }) => {
    const superadminToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, 'superadmin'))
    const { tenantId } = getTokenContext(superadminToken)
    expect(tenantId, 'superadmin token should include tenantId').toBeTruthy()

    const stamp = randomUUID()
    const password = `Aa1!${randomBytes(16).toString('hex')}`

    const createdOrgIds: string[] = []
    const createdRoleIds: string[] = []
    const createdUserIds: string[] = []
    const userAclCleanupIds: string[] = []

    async function loginIsolated(email: string): Promise<string> {
      return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
    }

    async function createRole(
      label: string,
      acl: { features: string[]; organizations: string[] | null },
    ): Promise<string> {
      const roleId = await createRoleFixture(request, superadminToken, {
        name: `TC-SHIP-024 ${label} ${stamp}`,
        tenantId,
      })
      createdRoleIds.push(roleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: acl.features,
        organizations: acl.organizations,
      })
      return roleId
    }

    async function createUserOnly(
      label: string,
      organizationId: string,
      roles: string[],
    ): Promise<{ id: string; email: string }> {
      const email = `tc-ship-024-${label}-${stamp}@example.com`
      const id = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId,
        roles,
      })
      createdUserIds.push(id)
      return { id, email }
    }

    async function createUser(
      label: string,
      organizationId: string,
      roles: string[],
    ): Promise<{ id: string; token: string }> {
      const { id, email } = await createUserOnly(label, organizationId, roles)
      const token = await loginIsolated(email)
      return { id, token }
    }

    try {
      const orgA = await createOrganizationFixture(request, superadminToken, {
        name: `TC-SHIP-024 Org A ${stamp}`,
        tenantId,
      })
      createdOrgIds.push(orgA)
      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-SHIP-024 Org B ${stamp}`,
        tenantId,
      })
      createdOrgIds.push(orgB)
      const orgC = await createOrganizationFixture(request, superadminToken, {
        name: `TC-SHIP-024 Org C ${stamp}`,
        tenantId,
      })
      createdOrgIds.push(orgC)

      const multiOrgManageRoleId = await createRole('multi-org-manage', {
        features: ['shipping_carriers.manage'],
        organizations: [orgA, orgB],
      })
      const unrestrictedManageRoleId = await createRole('unrestricted-manage', {
        features: ['shipping_carriers.manage'],
        organizations: null,
      })
      const featureOrgAManageRoleId = await createRole('feature-orgA-manage', {
        features: ['shipping_carriers.manage'],
        organizations: [orgA],
      })
      const featureOrgBViewRoleId = await createRole('feature-orgB-view', {
        features: ['shipping_carriers.view'],
        organizations: [orgB],
      })
      const viewOnlyRoleId = await createRole('view-only', {
        features: ['shipping_carriers.view'],
        organizations: [orgA],
      })

      const multiOrgUser = await createUser('multi-org', orgA, [multiOrgManageRoleId])
      const unrestrictedUser = await createUser('unrestricted', orgA, [unrestrictedManageRoleId])
      const featureScopedUser = await createUser('feature-scoped', orgB, [
        featureOrgAManageRoleId,
        featureOrgBViewRoleId,
      ])
      const viewOnlyUser = await createUser('view-only', orgA, [viewOnlyRoleId])

      const floatingUserRecord = await createUserOnly('floating', orgA, [multiOrgManageRoleId])
      await clearUserHomeOrganization(floatingUserRecord.id)
      const floatingToken = await loginIsolated(floatingUserRecord.email)
      expect(getTokenContext(floatingToken).organizationId, 'floating user JWT should omit home orgId').toBe('')

      const emptyScopeUserRecord = await createUserOnly('empty-scope', orgA, [multiOrgManageRoleId])
      await setUserAclInDb({
        userId: emptyScopeUserRecord.id,
        tenantId,
        features: ['shipping_carriers.manage'],
        organizations: [],
      })
      userAclCleanupIds.push(emptyScopeUserRecord.id)
      const emptyScopeToken = await loginIsolated(emptyScopeUserRecord.email)

      const nonexistentOrgId = randomUUID()

      // 1. Multi-org user succeeds in authorized non-home orgB, gets 422 on out-of-scope, stale, and malformed orgs
      await withCredentialIsolatedRequest(async (isolated) => {
        const multiOrgBRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: multiOrgUser.token,
          selectedOrgId: orgB,
        })
        expect(multiOrgBRes.status(), 'GET with authorized non-home orgB should return 200').toBe(200)
        const multiOrgBBody = await readJsonSafe<{ providers?: Array<{ providerKey: string }> }>(multiOrgBRes)
        expect(Array.isArray(multiOrgBBody?.providers)).toBe(true)

        const multiOrgCRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: multiOrgUser.token,
          selectedOrgId: orgC,
        })
        expect(multiOrgCRes.status(), 'GET with unauthorized orgC should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(multiOrgCRes))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(multiOrgCRes)).toBe(true)

        const multiOrgStaleRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: multiOrgUser.token,
          selectedOrgId: nonexistentOrgId,
        })
        expect(multiOrgStaleRes.status(), 'GET with stale org should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(multiOrgStaleRes))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(multiOrgStaleRes)).toBe(true)

        const multiOrgMalformedRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: multiOrgUser.token,
          selectedOrgId: 'not-a-uuid',
        })
        expect(multiOrgMalformedRes.status(), 'GET with malformed org cookie should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(multiOrgMalformedRes))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(multiOrgMalformedRes)).toBe(true)
      })

      // 2. Floating user (auth.orgId = null) succeeds in authorized orgB, gets 422 on out-of-scope orgC / malformed org
      await withCredentialIsolatedRequest(async (isolated) => {
        const floatingOrgBRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: floatingToken,
          selectedOrgId: orgB,
        })
        expect(floatingOrgBRes.status(), 'GET for floating user in authorized orgB should return 200').toBe(200)
        const floatingOrgBBody = await readJsonSafe<{ providers?: Array<{ providerKey: string }> }>(floatingOrgBRes)
        expect(Array.isArray(floatingOrgBBody?.providers)).toBe(true)

        const floatingOrgCRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: floatingToken,
          selectedOrgId: orgC,
        })
        expect(floatingOrgCRes.status(), 'GET for floating user in unauthorized orgC should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(floatingOrgCRes))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(floatingOrgCRes)).toBe(true)

        const floatingMalformedRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: floatingToken,
          selectedOrgId: 'not-a-uuid',
        })
        expect(floatingMalformedRes.status(), 'GET for floating user with malformed org cookie should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(floatingMalformedRes))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(floatingMalformedRes)).toBe(true)
      })

      // 3. Unrestricted tenant-wide user succeeds with __all__ and orgB, gets 422 on stale / malformed org
      await withCredentialIsolatedRequest(async (isolated) => {
        const unrestrictedAllRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: unrestrictedUser.token,
          selectedOrgId: '__all__',
        })
        expect(unrestrictedAllRes.status(), 'GET with __all__ for unrestricted user should return 200').toBe(200)

        const unrestrictedOrgBRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: unrestrictedUser.token,
          selectedOrgId: orgB,
        })
        expect(unrestrictedOrgBRes.status(), 'GET with orgB for unrestricted user should return 200').toBe(200)

        const unrestrictedStaleRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: unrestrictedUser.token,
          selectedOrgId: nonexistentOrgId,
        })
        expect(unrestrictedStaleRes.status(), 'GET with stale org for unrestricted user should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(unrestrictedStaleRes))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(unrestrictedStaleRes)).toBe(true)
      })

      // 4. Superadmin succeeds with __all__ and valid org, gets 422 on stale org
      await withCredentialIsolatedRequest(async (isolated) => {
        const superAllRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: superadminToken,
          selectedOrgId: '__all__',
        })
        expect(superAllRes.status(), 'GET with __all__ for superadmin should return 200').toBe(200)

        const superOrgBRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: superadminToken,
          selectedOrgId: orgB,
        })
        expect(superOrgBRes.status(), 'GET with orgB for superadmin should return 200').toBe(200)

        const superStaleRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: superadminToken,
          selectedOrgId: nonexistentOrgId,
        })
        expect(superStaleRes.status(), 'GET with stale org for superadmin should return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(superStaleRes))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(superStaleRes)).toBe(true)
      })

      // 5. Explicitly empty organization scope returns 403 without clearing cookie
      await withCredentialIsolatedRequest(async (isolated) => {
        const emptyScopeRes = await apiRequest(isolated, 'GET', PROVIDERS_PATH, {
          token: emptyScopeToken,
        })
        expect(emptyScopeRes.status(), 'GET with empty organization scope should return 403').toBe(403)
        expect(hasExpiredSelectedOrgCookie(emptyScopeRes)).toBe(false)

        const emptyScopeStaleRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: emptyScopeToken,
          selectedOrgId: nonexistentOrgId,
        })
        expect(emptyScopeStaleRes.status(), 'GET with empty scope + stale org should still return 403').toBe(403)
        expect(hasExpiredSelectedOrgCookie(emptyScopeStaleRes)).toBe(false)
      })

      // 6. Feature-scope-restricted user (home orgB with view only, non-home orgA with manage):
      //    succeeds in non-home orgA and receives 403 in home orgB and under __all__ without clearing cookie
      await withCredentialIsolatedRequest(async (isolated) => {
        const featureOrgARes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: featureScopedUser.token,
          selectedOrgId: orgA,
        })
        expect(featureOrgARes.status(), 'GET in non-home orgA with manage feature should return 200').toBe(200)

        const featureOrgBRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: featureScopedUser.token,
          selectedOrgId: orgB,
        })
        expect(featureOrgBRes.status(), 'GET in home orgB without manage feature should return 403').toBe(403)
        expect(hasExpiredSelectedOrgCookie(featureOrgBRes)).toBe(false)

        const featureAllRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: featureScopedUser.token,
          selectedOrgId: '__all__',
        })
        expect(featureAllRes.status(), 'GET under __all__ resolving to home orgB without manage should return 403').toBe(403)
        expect(hasExpiredSelectedOrgCookie(featureAllRes)).toBe(false)
      })

      // 7. View-only user without shipping_carriers.manage receives 403
      await withCredentialIsolatedRequest(async (isolated) => {
        const viewOnlyRes = await apiRequestWithSelectedOrg(isolated, 'GET', PROVIDERS_PATH, {
          token: viewOnlyUser.token,
          selectedOrgId: orgA,
        })
        expect(viewOnlyRes.status(), 'GET with view-only feature should return 403').toBe(403)
      })

      // 8. Unauthenticated request receives 401 in a clean cookie jar
      await withCredentialIsolatedRequest(async (isolated) => {
        const unauthRes = await isolated.get(PROVIDERS_PATH)
        expect(unauthRes.status(), 'Unauthenticated GET should return 401').toBe(401)
      })
    } finally {
      for (const userId of userAclCleanupIds) {
        await deleteUserAclInDb(userId).catch(() => undefined)
      }
      for (const userId of createdUserIds) {
        await deleteUserIfExists(request, superadminToken, userId)
      }
      for (const roleId of createdRoleIds) {
        await deleteRoleIfExists(request, superadminToken, roleId)
      }
      for (const orgId of createdOrgIds) {
        await deleteOrganizationIfExists(request, superadminToken, orgId)
      }
    }
  })
})
