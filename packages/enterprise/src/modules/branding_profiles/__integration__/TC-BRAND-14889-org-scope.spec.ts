import { randomUUID } from 'node:crypto'
import { expect, test, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  BRANDING_ADMIN_FEATURES,
  isBrandingProfilesEnabled,
  runCleanups,
  type CleanupList,
} from './helpers/branding'

export const integrationMeta = {
  dependsOnModules: ['branding_profiles', 'directory', 'auth'],
}

const PROFILE_PATH = '/api/branding_profiles/profile'

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (cookie) => cookie.includes('om_selected_org=;') && cookie.includes('Max-Age=0'),
  )
}

test.describe('TC-BRAND-14889: Branding profile route authorized organization scope', () => {
  test('TC-BRAND-14889: enforces authorized organization scope across GET, PUT, and DELETE', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    test.skip(
      !(await isBrandingProfilesEnabled(request, superadminToken)),
      'Enterprise branding_profiles module is disabled',
    )

    const cleanups: CleanupList = []
    const suffix = randomUUID().slice(0, 8)

    try {
      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA Brand Scope ${suffix}` },
      })
      expect(tenantRes.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      const tenantId = expectId(
        (await readJsonSafe<{ id?: string }>(tenantRes))?.id,
        'Tenant fixture requires id',
      )

      cleanups.push({
        name: `branding db rows ${tenantId}`,
        run: () =>
          withClient(async (client) => {
            await client.query('delete from branding_profiles where tenant_id = $1', [tenantId])
            await client.query('delete from branding_logo_assets where tenant_id = $1', [tenantId])
          }),
      })
      cleanups.push({
        name: `tenant ${tenantId}`,
        run: async (req) => {
          await apiRequest(req, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
            token: superadminToken,
          })
        },
      })

      const orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `Brand Scope Org A ${suffix}`,
        tenantId,
      })
      const orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `Brand Scope Org B ${suffix}`,
        tenantId,
      })
      const orgCId = await createOrganizationFixture(request, superadminToken, {
        name: `Brand Scope Org C ${suffix}`,
        tenantId,
      })

      const adminTenantCookie = (organizationId: string) => ({
        Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`,
      })
      for (const orgId of [orgAId, orgBId, orgCId]) {
        cleanups.push({
          name: `org ${orgId}`,
          run: async (req) => {
            await apiRequest(req, 'DELETE', '/api/directory/organizations', {
              token: superadminToken,
              headers: adminTenantCookie(orgId),
              data: { id: orgId },
            })
          },
        })
      }

      const selectOrg = (organizationId: string) => ({
        Cookie: `om_selected_org=${encodeURIComponent(organizationId)}`,
      })
      const selectAllOrgs = { Cookie: 'om_selected_org=__all__' }

      const createActor = async (
        label: string,
        homeOrgId: string,
        roleDefs: Array<{ features: readonly string[]; organizations: string[] | null }>,
      ) => {
        const roleIds: string[] = []
        for (let idx = 0; idx < roleDefs.length; idx += 1) {
          const roleId = await createRoleFixture(request, superadminToken, {
            name: `brand-scope-${label}-${idx}-${suffix}`,
            tenantId,
          })
          cleanups.push({
            name: `role ${roleId}`,
            run: async (req) => {
              await apiRequest(req, 'DELETE', `/api/auth/roles?id=${encodeURIComponent(roleId)}`, {
                token: superadminToken,
                headers: adminTenantCookie(homeOrgId),
              })
            },
          })
          await setRoleAclFeatures(request, superadminToken, {
            roleId,
            features: [...roleDefs[idx].features],
            organizations: roleDefs[idx].organizations,
          })
          roleIds.push(roleId)
        }

        const email = `brand-scope-${label}-${suffix}@example.test`
        const password = `QaScope!${randomUUID().slice(0, 12)}`
        const userId = await createUserFixture(request, superadminToken, {
          email,
          password,
          organizationId: homeOrgId,
          roles: roleIds,
        })
        cleanups.push({
          name: `user ${userId}`,
          run: async (req) => {
            await apiRequest(req, 'DELETE', `/api/auth/users?id=${encodeURIComponent(userId)}`, {
              token: superadminToken,
              headers: adminTenantCookie(homeOrgId),
            })
          },
        })
        return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
      }

      const validPayload = {
        productName: 'Scope Hardened Brand',
        primaryColor: '#0C71C6',
        accentColor: '#7C3AED',
        applyToLogin: true,
        applyToPortal: true,
      }

      // 1. Full-tenant admin (organizations: null)
      const fullAdminToken = await createActor('full-admin', orgAId, [
        { features: BRANDING_ADMIN_FEATURES, organizations: null },
      ])

      const initialSave = await apiRequest(request, 'PUT', PROFILE_PATH, {
        token: fullAdminToken,
        headers: selectOrg(orgAId),
        data: validPayload,
      })
      expect(initialSave.status(), 'Authorized full-tenant admin PUT should succeed').toBe(200)
      const savedProfile = (await readJsonSafe<{ profile?: { updatedAt?: string; productName?: string } }>(initialSave))?.profile
      expect(savedProfile?.productName).toBe('Scope Hardened Brand')
      expect(typeof savedProfile?.updatedAt).toBe('string')

      const allOrgsGet = await apiRequest(request, 'GET', PROFILE_PATH, {
        token: fullAdminToken,
        headers: selectAllOrgs,
      })
      expect(allOrgsGet.status(), 'Unrestricted admin GET with __all__ should return 200').toBe(200)

      // Stale/non-existent or malformed om_selected_org: 422 organization_selection_invalid
      // GET expires cookie; PUT and DELETE preserve cookie.
      const nonExistentOrgId = randomUUID()
      for (const badSelection of [nonExistentOrgId, 'not-a-uuid']) {
        const badGet = await apiRequest(request, 'GET', PROFILE_PATH, {
          token: fullAdminToken,
          headers: selectOrg(badSelection),
        })
        expect(badGet.status(), `GET with invalid selection ${badSelection} should return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(badGet)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(
          hasExpiredSelectedOrgCookie(badGet),
          `GET 422 for ${badSelection} must expire om_selected_org cookie`,
        ).toBe(true)

        const badPut = await apiRequest(request, 'PUT', PROFILE_PATH, {
          token: fullAdminToken,
          headers: {
            ...selectOrg(badSelection),
            [OPTIMISTIC_LOCK_HEADER_NAME]: String(savedProfile?.updatedAt),
          },
          data: { ...validPayload, productName: 'Should Not Save' },
        })
        expect(badPut.status(), `PUT with invalid selection ${badSelection} should return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(badPut)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(
          hasExpiredSelectedOrgCookie(badPut),
          `PUT 422 for ${badSelection} must not expire om_selected_org cookie`,
        ).toBe(false)

        const badDelete = await apiRequest(request, 'DELETE', PROFILE_PATH, {
          token: fullAdminToken,
          headers: {
            ...selectOrg(badSelection),
            [OPTIMISTIC_LOCK_HEADER_NAME]: String(savedProfile?.updatedAt),
          },
        })
        expect(badDelete.status(), `DELETE with invalid selection ${badSelection} should return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(badDelete)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(
          hasExpiredSelectedOrgCookie(badDelete),
          `DELETE 422 for ${badSelection} must not expire om_selected_org cookie`,
        ).toBe(false)
      }

      // 2. Multi-org split-feature user: branding_profiles.view in Org A, dashboards.view in Org B
      const splitFeatureToken = await createActor('split-feature', orgAId, [
        { features: ['branding_profiles.view'], organizations: [orgAId] },
        { features: ['dashboards.view'], organizations: [orgBId] },
      ])

      const splitOrgAGet = await apiRequest(request, 'GET', PROFILE_PATH, {
        token: splitFeatureToken,
        headers: selectOrg(orgAId),
      })
      expect(splitOrgAGet.status(), 'GET with Org A holding branding_profiles.view should return 200').toBe(200)

      const splitOrgBGet = await apiRequest(request, 'GET', PROFILE_PATH, {
        token: splitFeatureToken,
        headers: selectOrg(orgBId),
      })
      expect(splitOrgBGet.status(), 'GET with Org B lacking branding_profiles.view must fail closed 403').toBe(403)
      expect(
        hasExpiredSelectedOrgCookie(splitOrgBGet),
        'Feature-rejected 403 must not expire om_selected_org cookie',
      ).toBe(false)

      const splitOrgCGet = await apiRequest(request, 'GET', PROFILE_PATH, {
        token: splitFeatureToken,
        headers: selectOrg(orgCId),
      })
      expect(splitOrgCGet.status(), 'GET with unauthorized Org C must return 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(splitOrgCGet)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(hasExpiredSelectedOrgCookie(splitOrgCGet)).toBe(true)

      // 3. Org-B-only branding admin whose home organization is Org A
      const orgBOnlyAdminToken = await createActor('orgb-only', orgAId, [
        { features: ['branding_profiles.view', 'branding_profiles.manage'], organizations: [orgBId] },
      ])

      expect(
        (await apiRequest(request, 'GET', PROFILE_PATH, {
          token: orgBOnlyAdminToken,
          headers: selectOrg(orgBId),
        })).status(),
        'Org-B-only admin selecting Org B should read branding profile',
      ).toBe(200)

      expect(
        (await apiRequest(request, 'GET', PROFILE_PATH, {
          token: orgBOnlyAdminToken,
        })).status(),
        'Org-B-only admin without cookie should read via derived authorized org',
      ).toBe(200)

      // Selecting unauthorized home Org A -> 422 (cookie expired on GET only, preserved on PUT/DELETE)
      const homeOrgGet = await apiRequest(request, 'GET', PROFILE_PATH, {
        token: orgBOnlyAdminToken,
        headers: selectOrg(orgAId),
      })
      expect(homeOrgGet.status(), 'Org-B-only admin selecting unauthorized home Org A must get 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(homeOrgGet)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(hasExpiredSelectedOrgCookie(homeOrgGet)).toBe(true)

      const homeOrgPut = await apiRequest(request, 'PUT', PROFILE_PATH, {
        token: orgBOnlyAdminToken,
        headers: selectOrg(orgAId),
        data: validPayload,
      })
      expect(homeOrgPut.status(), 'Org-B-only admin PUT with unauthorized home Org A must get 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(homeOrgPut)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(hasExpiredSelectedOrgCookie(homeOrgPut)).toBe(false)

      const homeOrgDelete = await apiRequest(request, 'DELETE', PROFILE_PATH, {
        token: orgBOnlyAdminToken,
        headers: selectOrg(orgAId),
      })
      expect(homeOrgDelete.status(), 'Org-B-only admin DELETE with unauthorized home Org A must get 422').toBe(422)
      expect(await readJsonSafe<{ code?: string }>(homeOrgDelete)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(hasExpiredSelectedOrgCookie(homeOrgDelete)).toBe(false)

      // Partial-org admin with valid Org B selection is still denied tenant-wide writes (403)
      expect(
        (await apiRequest(request, 'PUT', PROFILE_PATH, {
          token: orgBOnlyAdminToken,
          headers: selectOrg(orgBId),
          data: validPayload,
        })).status(),
        'Partial-org admin PUT must fail closed with 403',
      ).toBe(403)
      expect(
        (await apiRequest(request, 'DELETE', PROFILE_PATH, {
          token: orgBOnlyAdminToken,
          headers: selectOrg(orgBId),
        })).status(),
        'Partial-org admin DELETE must fail closed with 403',
      ).toBe(403)

      // 4. Explicitly empty organization scope -> 403 across GET, PUT, DELETE
      const emptyScopeToken = await createActor('empty-scope', orgAId, [
        { features: ['branding_profiles.view', 'branding_profiles.manage'], organizations: [] },
      ])
      expect(
        (await apiRequest(request, 'GET', PROFILE_PATH, { token: emptyScopeToken })).status(),
        'Empty-org-scope GET without cookie must fail closed 403',
      ).toBe(403)
      const emptyScopeSelectedGet = await apiRequest(request, 'GET', PROFILE_PATH, {
        token: emptyScopeToken,
        headers: selectOrg(orgAId),
      })
      expect(emptyScopeSelectedGet.status(), 'Empty-org-scope GET with cookie must fail closed 403').toBe(403)
      expect(hasExpiredSelectedOrgCookie(emptyScopeSelectedGet)).toBe(false)
      expect(
        (await apiRequest(request, 'PUT', PROFILE_PATH, {
          token: emptyScopeToken,
          data: validPayload,
        })).status(),
        'Empty-org-scope PUT must fail closed 403',
      ).toBe(403)
      expect(
        (await apiRequest(request, 'DELETE', PROFILE_PATH, {
          token: emptyScopeToken,
        })).status(),
        'Empty-org-scope DELETE must fail closed 403',
      ).toBe(403)

      // 5. Authorized full-tenant admin PUT (__all__) and DELETE (orgB) still succeed cleanly
      const updatedSave = await apiRequest(request, 'PUT', PROFILE_PATH, {
        token: fullAdminToken,
        headers: {
          ...selectAllOrgs,
          [OPTIMISTIC_LOCK_HEADER_NAME]: String(savedProfile?.updatedAt),
        },
        data: { ...validPayload, productName: 'Scope Hardened Brand v2' },
      })
      expect(updatedSave.status(), 'Full-tenant admin PUT with __all__ should succeed').toBe(200)
      const updatedProfile = (await readJsonSafe<{ profile?: { updatedAt?: string; productName?: string } }>(updatedSave))?.profile
      expect(updatedProfile?.productName).toBe('Scope Hardened Brand v2')

      const resetRes = await apiRequest(request, 'DELETE', PROFILE_PATH, {
        token: fullAdminToken,
        headers: {
          ...selectOrg(orgBId),
          [OPTIMISTIC_LOCK_HEADER_NAME]: String(updatedProfile?.updatedAt),
        },
      })
      expect(resetRes.status(), 'Full-tenant admin DELETE with valid Org B should succeed').toBe(200)
    } finally {
      await runCleanups(request, cleanups)
    }
  })
})
