import { randomBytes, randomUUID } from 'node:crypto'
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
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  OMNIBUS_CONFIG_PATH,
  cleanupOmnibusTenantActor,
  createOmnibusTenantActor,
  uniqueStamp,
  type OmnibusTenantActor,
} from './omnibusHelpers'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'catalog'],
}

const CATALOG_SETTINGS_PATH = '/api/catalog/settings'
const AI_CATEGORIZATION_SETTINGS_PATH = '/api/catalog/ai-categorization/settings'

const DEFAULT_AI_SETTINGS = {
  enabled: false,
  applyMode: 'suggest' as const,
  autoApplyThreshold: 0.85,
  autoSuggestOnCreate: false,
}

function getSetCookieHeaders(response: Awaited<ReturnType<APIRequestContext['fetch']>>): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

/**
 * TC-CAT-14881: Verify GHSA-gc7f-6wj9-chc2 cross-organization scope enforcement across:
 * - GET / PATCH /api/catalog/config/omnibus
 * - GET / PUT /api/catalog/settings
 * - GET / PUT /api/catalog/ai-categorization/settings
 *
 * Self-contained: provisions a disposable tenant with 3 organizations and scoped users via API,
 * never touches the shared demo tenant's settings, and cleans up all fixtures in `finally`.
 */
test.describe('TC-CAT-14881: catalog omnibus, settings, and ai-categorization settings org scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized organization scope, RBAC, 422 selectionRejected, and 403 empty scope across all 3 routes', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()

    let tenantActor: OmnibusTenantActor | null = null
    const extraOrgs: string[] = []
    const extraRoles: string[] = []
    const extraUsers: string[] = []

    const createActor = async (
      tenantId: string,
      label: string,
      homeOrgId: string,
      roleSpecs: Array<{ features: string[]; organizations: string[] | null }>,
    ): Promise<string> => {
      const roleIds: string[] = []
      for (let idx = 0; idx < roleSpecs.length; idx++) {
        const roleId = await createRoleFixture(request, superadminToken, {
          name: `cat-14881-${label}-${idx}-${stamp}`,
          tenantId,
        })
        extraRoles.push(roleId)
        await setRoleAclFeatures(request, superadminToken, {
          roleId,
          features: roleSpecs[idx].features,
          organizations: roleSpecs[idx].organizations,
        })
        roleIds.push(roleId)
      }
      const email = `cat-14881-${label}-${stamp}@test.invalid`
      const password = `Fixture-${randomBytes(16).toString('hex')}-Aa1!`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: homeOrgId,
        roles: roleIds,
      })
      extraUsers.push(userId)
      return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
    }

    try {
      tenantActor = await createOmnibusTenantActor(request, superadminToken, stamp, ['catalog.*'])
      const { tenantId, organizationId: orgAId, token: tenantAdminToken } = tenantActor

      const orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA CAT 14881 OrgB ${stamp}`,
        tenantId,
      })
      extraOrgs.push(orgBId)

      const orgCId = await createOrganizationFixture(request, superadminToken, {
        name: `QA CAT 14881 OrgC ${stamp}`,
        tenantId,
      })
      extraOrgs.push(orgCId)

      const selectOrg = (orgId: string): Record<string, string> => ({
        Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(orgId)}`,
      })
      const selectAllOrgs: Record<string, string> = {
        Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
      }

      // Seed Omnibus config in the disposable tenant under orgA.
      const seedOmnibus = await apiRequest(request, 'PATCH', OMNIBUS_CONFIG_PATH, {
        token: tenantAdminToken,
        headers: selectOrg(orgAId),
        data: { enabled: false, lookbackDays: 45 },
      })
      expect(seedOmnibus.status(), 'seeding omnibus config should succeed').toBe(200)

      // 1. User with catalog read in home Org A, non-catalog role in Org B (no catalog in Org B).
      const orgACatalogOrgBOtherToken = await createActor(tenantId, 'home-a-only', orgAId, [
        { features: ['catalog.settings.view', 'catalog.products.view'], organizations: [orgAId] },
        { features: ['directory.organizations.view'], organizations: [orgBId] },
      ])

      // Selecting Org A: all 3 GET routes succeed.
      const omniOrgA = await apiRequest(request, 'GET', OMNIBUS_CONFIG_PATH, {
        token: orgACatalogOrgBOtherToken,
        headers: selectOrg(orgAId),
      })
      expect(omniOrgA.status()).toBe(200)
      expect(await readJsonSafe<{ lookbackDays?: number }>(omniOrgA)).toMatchObject({ lookbackDays: 45 })

      const settingsOrgA = await apiRequest(request, 'GET', CATALOG_SETTINGS_PATH, {
        token: orgACatalogOrgBOtherToken,
        headers: selectOrg(orgAId),
      })
      expect(settingsOrgA.status()).toBe(200)

      const aiSettingsOrgA = await apiRequest(request, 'GET', AI_CATEGORIZATION_SETTINGS_PATH, {
        token: orgACatalogOrgBOtherToken,
        headers: selectOrg(orgAId),
      })
      expect(aiSettingsOrgA.status()).toBe(200)

      // Selecting Org B (no catalog access): MUST NOT fall back to home Org A -> 403 on all 3 GETs.
      const omniOrgBLeak = await apiRequest(request, 'GET', OMNIBUS_CONFIG_PATH, {
        token: orgACatalogOrgBOtherToken,
        headers: selectOrg(orgBId),
      })
      expect(omniOrgBLeak.status(), 'GET omnibus must deny when selected Org B lacks catalog access').toBe(403)

      const settingsOrgB = await apiRequest(request, 'GET', CATALOG_SETTINGS_PATH, {
        token: orgACatalogOrgBOtherToken,
        headers: selectOrg(orgBId),
      })
      expect(settingsOrgB.status(), 'GET catalog settings must deny when selected Org B lacks catalog.products.view').toBe(403)

      const aiSettingsOrgB = await apiRequest(request, 'GET', AI_CATEGORIZATION_SETTINGS_PATH, {
        token: orgACatalogOrgBOtherToken,
        headers: selectOrg(orgBId),
      })
      expect(aiSettingsOrgB.status(), 'GET ai-categorization settings must deny when selected Org B lacks catalog.products.view').toBe(403)

      // Selecting unauthorized Org C: 422 organization_selection_invalid + expire om_selected_org on GET.
      for (const path of [OMNIBUS_CONFIG_PATH, CATALOG_SETTINGS_PATH, AI_CATEGORIZATION_SETTINGS_PATH]) {
        const res = await apiRequest(request, 'GET', path, {
          token: orgACatalogOrgBOtherToken,
          headers: selectOrg(orgCId),
        })
        expect(res.status(), `GET ${path} with unauthorized Org C should return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(res)).toMatchObject({ code: 'organization_selection_invalid' })
        expect(
          getSetCookieHeaders(res).some((cookie) => cookie.includes('om_selected_org=;') && cookie.includes('Max-Age=0')),
          `GET ${path} 422 must expire om_selected_org cookie`,
        ).toBe(true)
      }

      // 2. Org-B-only catalog admin whose home organization is Org A (no access in Org A).
      const orgBOnlyCatalogToken = await createActor(tenantId, 'orgb-only', orgAId, [
        {
          features: ['catalog.settings.view', 'catalog.settings.manage', 'catalog.products.view'],
          organizations: [orgBId],
        },
      ])

      // Selecting Org B: GET succeeds across all 3 routes (not falsely denied by home Org A).
      const omniOrgBAllowed = await apiRequest(request, 'GET', OMNIBUS_CONFIG_PATH, {
        token: orgBOnlyCatalogToken,
        headers: selectOrg(orgBId),
      })
      expect(omniOrgBAllowed.status(), 'Org-B-only catalog admin selecting Org B must read omnibus config').toBe(200)
      expect(await readJsonSafe<{ lookbackDays?: number }>(omniOrgBAllowed)).toMatchObject({ lookbackDays: 45 })

      expect(
        (await apiRequest(request, 'GET', CATALOG_SETTINGS_PATH, {
          token: orgBOnlyCatalogToken,
          headers: selectOrg(orgBId),
        })).status(),
        'Org-B-only catalog admin selecting Org B must read catalog settings',
      ).toBe(200)
      expect(
        (await apiRequest(request, 'GET', AI_CATEGORIZATION_SETTINGS_PATH, {
          token: orgBOnlyCatalogToken,
          headers: selectOrg(orgBId),
        })).status(),
        'Org-B-only catalog admin selecting Org B must read ai-categorization settings',
      ).toBe(200)

      // Without om_selected_org cookie: derives single authorized org (Org B) -> 200 across all 3 routes.
      const omniOrgBNoCookie = await apiRequest(request, 'GET', OMNIBUS_CONFIG_PATH, {
        token: orgBOnlyCatalogToken,
      })
      expect(omniOrgBNoCookie.status(), 'Org-B-only catalog admin without cookie should read via single allowed org').toBe(200)
      expect((await apiRequest(request, 'GET', CATALOG_SETTINGS_PATH, { token: orgBOnlyCatalogToken })).status()).toBe(200)
      expect((await apiRequest(request, 'GET', AI_CATEGORIZATION_SETTINGS_PATH, { token: orgBOnlyCatalogToken })).status()).toBe(200)

      // Selecting home Org A (outside role scope [Org B]): 422 + expire cookie across all 3 routes.
      for (const path of [OMNIBUS_CONFIG_PATH, CATALOG_SETTINGS_PATH, AI_CATEGORIZATION_SETTINGS_PATH]) {
        const homeRejected = await apiRequest(request, 'GET', path, {
          token: orgBOnlyCatalogToken,
          headers: selectOrg(orgAId),
        })
        expect(homeRejected.status(), `GET ${path} with unauthorized home Org A should return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(homeRejected)).toMatchObject({ code: 'organization_selection_invalid' })
        expect(
          getSetCookieHeaders(homeRejected).some((cookie) => cookie.includes('om_selected_org=;') && cookie.includes('Max-Age=0')),
          `GET ${path} 422 must expire om_selected_org cookie`,
        ).toBe(true)
      }

      // Partial-org admin still blocked from tenant-wide writes with 403.
      expect(
        (await apiRequest(request, 'PATCH', OMNIBUS_CONFIG_PATH, {
          token: orgBOnlyCatalogToken,
          headers: selectOrg(orgBId),
          data: { lookbackDays: 60 },
        })).status(),
      ).toBe(403)
      expect(
        (await apiRequest(request, 'PUT', CATALOG_SETTINGS_PATH, {
          token: orgBOnlyCatalogToken,
          headers: selectOrg(orgBId),
          data: { unitPriceDisplayEnabled: false },
        })).status(),
      ).toBe(403)
      expect(
        (await apiRequest(request, 'PUT', AI_CATEGORIZATION_SETTINGS_PATH, {
          token: orgBOnlyCatalogToken,
          headers: selectOrg(orgBId),
          data: { settings: DEFAULT_AI_SETTINGS },
        })).status(),
      ).toBe(403)

      // 3. Explicitly empty organization scope (`organizations: []`) -> 403 across all 3 routes.
      const emptyScopeToken = await createActor(tenantId, 'empty-scope', orgAId, [
        {
          features: ['catalog.settings.view', 'catalog.settings.manage', 'catalog.products.view'],
          organizations: [],
        },
      ])

      for (const headers of [undefined, selectOrg(orgAId)]) {
        expect((await apiRequest(request, 'GET', OMNIBUS_CONFIG_PATH, { token: emptyScopeToken, ...(headers ? { headers } : {}) })).status()).toBe(403)
        expect((await apiRequest(request, 'PATCH', OMNIBUS_CONFIG_PATH, { token: emptyScopeToken, ...(headers ? { headers } : {}), data: { lookbackDays: 60 } })).status()).toBe(403)
        expect((await apiRequest(request, 'GET', CATALOG_SETTINGS_PATH, { token: emptyScopeToken, ...(headers ? { headers } : {}) })).status()).toBe(403)
        expect((await apiRequest(request, 'PUT', CATALOG_SETTINGS_PATH, { token: emptyScopeToken, ...(headers ? { headers } : {}), data: { unitPriceDisplayEnabled: false } })).status()).toBe(403)
        expect((await apiRequest(request, 'GET', AI_CATEGORIZATION_SETTINGS_PATH, { token: emptyScopeToken, ...(headers ? { headers } : {}) })).status()).toBe(403)
        expect((await apiRequest(request, 'PUT', AI_CATEGORIZATION_SETTINGS_PATH, { token: emptyScopeToken, ...(headers ? { headers } : {}), data: { settings: DEFAULT_AI_SETTINGS } })).status()).toBe(403)
      }

      // 4. Tenant-wide admin with stale/nonexistent org selection -> 422 on GET (expires cookie) and writes (does NOT expire cookie).
      const staleOrgId = randomUUID()
      for (const path of [OMNIBUS_CONFIG_PATH, CATALOG_SETTINGS_PATH, AI_CATEGORIZATION_SETTINGS_PATH]) {
        const getRes = await apiRequest(request, 'GET', path, {
          token: tenantAdminToken,
          headers: selectOrg(staleOrgId),
        })
        expect(getRes.status(), `GET ${path} with stale org should return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(getRes)).toMatchObject({ code: 'organization_selection_invalid' })
        expect(
          getSetCookieHeaders(getRes).some((cookie) => cookie.includes('om_selected_org=;') && cookie.includes('Max-Age=0')),
          `GET ${path} 422 should expire stale om_selected_org cookie`,
        ).toBe(true)
      }

      const staleWrites = [
        await apiRequest(request, 'PATCH', OMNIBUS_CONFIG_PATH, {
          token: tenantAdminToken,
          headers: selectOrg(staleOrgId),
          data: { lookbackDays: 90 },
        }),
        await apiRequest(request, 'PUT', CATALOG_SETTINGS_PATH, {
          token: tenantAdminToken,
          headers: selectOrg(staleOrgId),
          data: { unitPriceDisplayEnabled: false },
        }),
        await apiRequest(request, 'PUT', AI_CATEGORIZATION_SETTINGS_PATH, {
          token: tenantAdminToken,
          headers: selectOrg(staleOrgId),
          data: { settings: DEFAULT_AI_SETTINGS },
        }),
      ]
      for (const writeRes of staleWrites) {
        expect(writeRes.status(), 'write with stale org selection should return 422').toBe(422)
        expect(await readJsonSafe<{ code?: string }>(writeRes)).toMatchObject({ code: 'organization_selection_invalid' })
        expect(
          getSetCookieHeaders(writeRes).some((cookie) => cookie.includes('om_selected_org=')),
          'write 422 must NOT expire om_selected_org cookie',
        ).toBe(false)
      }

      // Confirm rejected writes did not mutate stored settings.
      const verifyOmnibus = await apiRequest(request, 'GET', OMNIBUS_CONFIG_PATH, {
        token: tenantAdminToken,
        headers: selectAllOrgs,
      })
      expect(verifyOmnibus.status()).toBe(200)
      expect(await readJsonSafe<{ lookbackDays?: number }>(verifyOmnibus)).toMatchObject({ lookbackDays: 45 })

      // Valid writes under selected Org B and __all__ succeed for tenant-wide admin.
      expect(
        (await apiRequest(request, 'PATCH', OMNIBUS_CONFIG_PATH, {
          token: tenantAdminToken,
          headers: selectOrg(orgBId),
          data: { lookbackDays: 50 },
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequest(request, 'PUT', CATALOG_SETTINGS_PATH, {
          token: tenantAdminToken,
          headers: selectOrg(orgBId),
          data: { unitPriceDisplayEnabled: false },
        })).status(),
      ).toBe(200)
      expect(
        (await apiRequest(request, 'PUT', AI_CATEGORIZATION_SETTINGS_PATH, {
          token: tenantAdminToken,
          headers: selectAllOrgs,
          data: { settings: DEFAULT_AI_SETTINGS },
        })).status(),
      ).toBe(200)

      // 5. Soft-deleted organization grant MUST NOT grant GET /api/catalog/config/omnibus under multi-org / __all__ scope.
      const deletedOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA CAT 14881 DeletedOrg ${stamp}`,
        tenantId,
      })
      extraOrgs.push(deletedOrgId)
      const deletedOrgGrantToken = await createActor(tenantId, 'deleted-org-grant', orgCId, [
        { features: ['catalog.settings.view'], organizations: [deletedOrgId] },
        { features: ['directory.organizations.view'], organizations: [orgAId, orgBId] },
      ])
      await deleteOrganizationIfExists(request, superadminToken, deletedOrgId)

      const deletedOrgAllScope = await apiRequest(request, 'GET', OMNIBUS_CONFIG_PATH, {
        token: deletedOrgGrantToken,
        headers: selectAllOrgs,
      })
      expect(
        deletedOrgAllScope.status(),
        'GET omnibus must deny when catalog.settings.view is only granted on a soft-deleted organization',
      ).toBe(403)

      // 6. Superadmin operating in the disposable tenant: valid org & __all__ succeed; stale org returns 422 (GET expires cookie, writes do not).
      for (const headers of [selectOrg(orgAId), selectAllOrgs]) {
        expect((await apiRequest(request, 'GET', OMNIBUS_CONFIG_PATH, { token: superadminToken, headers })).status()).toBe(200)
        expect((await apiRequest(request, 'GET', CATALOG_SETTINGS_PATH, { token: superadminToken, headers })).status()).toBe(200)
        expect((await apiRequest(request, 'GET', AI_CATEGORIZATION_SETTINGS_PATH, { token: superadminToken, headers })).status()).toBe(200)
      }
      for (const path of [OMNIBUS_CONFIG_PATH, CATALOG_SETTINGS_PATH, AI_CATEGORIZATION_SETTINGS_PATH]) {
        const superadminStaleGet = await apiRequest(request, 'GET', path, {
          token: superadminToken,
          headers: selectOrg(staleOrgId),
        })
        expect(superadminStaleGet.status(), `superadmin GET ${path} with stale org should return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(superadminStaleGet)).toMatchObject({ code: 'organization_selection_invalid' })
        expect(
          getSetCookieHeaders(superadminStaleGet).some((cookie) => cookie.includes('om_selected_org=;') && cookie.includes('Max-Age=0')),
        ).toBe(true)
      }
      const superadminStalePatch = await apiRequest(request, 'PATCH', OMNIBUS_CONFIG_PATH, {
        token: superadminToken,
        headers: selectOrg(staleOrgId),
        data: { lookbackDays: 75 },
      })
      expect(superadminStalePatch.status()).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(superadminStalePatch)).toMatchObject({ code: 'organization_selection_invalid' })
      expect(getSetCookieHeaders(superadminStalePatch).some((cookie) => cookie.includes('om_selected_org='))).toBe(false)
    } finally {
      for (const userId of extraUsers) {
        await deleteUserIfExists(request, superadminToken, userId)
      }
      for (const roleId of extraRoles) {
        await deleteRoleIfExists(request, superadminToken, roleId)
      }
      for (const orgId of extraOrgs) {
        await deleteOrganizationIfExists(request, superadminToken, orgId)
      }
      await cleanupOmnibusTenantActor(request, superadminToken, tenantActor)
    }
  })
})
