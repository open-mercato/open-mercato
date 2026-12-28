import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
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
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DASH-14631 — Dashboard widget assignment endpoints enforce the authorized selected
 * organization instead of raw home `auth.orgId` (GHSA-gc7f-6wj9-chc2 pattern).
 *
 * Scenarios covered:
 * 1. A non-superadmin whose home organization is Org A and who holds
 *    `dashboards.admin.assign-widgets` ONLY in Org B selects Org B (`om_selected_org=orgB`):
 *    - GET /api/dashboards/widgets/catalog succeeds (200).
 *    - GET /api/dashboards/roles/widgets reads Org B scope (never leaks Org A's role widgets).
 *    - PUT /api/dashboards/roles/widgets writes strictly Org B's DashboardRoleWidgets row;
 *      Org A's row and the tenant-wide default (organizationId: null) remain untouched.
 *    - GET/PUT /api/dashboards/users/widgets succeed for a target user in Org B and return 403
 *      for a target user in Org A.
 * 2. Selecting Org A (lacking the feature) or omitting the selection cookie returns 403 on
 *    GET/PUT /api/dashboards/roles/widgets and GET /api/dashboards/widgets/catalog.
 * 3. Selecting an unauthorized Org C returns 403 (when home org lacks the feature) or 422
 *    (when home org has the feature, rejecting the unavailable selection without falling back
 *    to mutating the home org).
 * 4. An org-restricted admin selecting All organizations (`__all__`) never reads or mutates
 *    tenant-wide (`organizationId: null`) role widget defaults.
 */

type RoleWidgetsResponse = {
  widgetIds?: string[]
  hasCustom?: boolean
  scope?: { tenantId: string | null; organizationId: string | null }
}

type WidgetCatalogResponse = {
  items?: Array<{ id?: string }>
}

const API = {
  roleWidgets: '/api/dashboards/roles/widgets',
  userWidgets: '/api/dashboards/users/widgets',
  catalog: '/api/dashboards/widgets/catalog',
}

async function readRoleWidgetsAsSuperadmin(
  iso: APIRequestContext,
  superadminToken: string,
  params: { roleId: string; tenantId: string; organizationId: string | null },
): Promise<RoleWidgetsResponse> {
  const query = new URLSearchParams({ roleId: params.roleId, tenantId: params.tenantId })
  const cookieValue = params.organizationId ?? '__all__'
  if (params.organizationId) {
    query.set('organizationId', params.organizationId)
  }
  const response = await apiRequest(iso, 'GET', `${API.roleWidgets}?${query.toString()}`, {
    token: superadminToken,
    headers: { cookie: `om_selected_org=${cookieValue}` },
  })
  expect(response.status(), `superadmin GET role widgets for org=${cookieValue} should succeed`).toBe(200)
  return (await readJsonSafe<RoleWidgetsResponse>(response)) ?? {}
}

test.describe('TC-DASH-14631: Dashboard role and user widget assignment selected-organization scope (#14631)', () => {
  test('isolates role/user widget assignments to the authorized selected organization and blocks unauthorized/tenant-wide mutations', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    expect(tenantId, 'superadmin token must carry a tenantId').toBeTruthy()
    const resolvedTenantId = tenantId as string

    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const catalogRes = await apiRequest(request, 'GET', API.catalog, { token: superadminToken })
      expect(catalogRes.status(), 'superadmin catalog request should succeed').toBe(200)
      const catalog = await readJsonSafe<WidgetCatalogResponse>(catalogRes)
      const widgetIds = (catalog?.items ?? [])
        .map((item) => item.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      expect(widgetIds.length, 'widget catalog must expose at least 3 widgets').toBeGreaterThanOrEqual(3)
      const [widgetTenant, widgetOrgA, widgetOrgB] = widgetIds

      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId: resolvedTenantId,
        name: `QA 14631 OrgA ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgA))

      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId: resolvedTenantId,
        name: `QA 14631 OrgB ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgB))

      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId: resolvedTenantId,
        name: `QA 14631 OrgC ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgC))

      const targetRoleId = await createRoleFixture(request, superadminToken, {
        tenantId: resolvedTenantId,
        name: `qa-14631-target-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, targetRoleId))

      const viewRoleName = `qa-14631-view-${stamp}`
      const viewRoleId = await createRoleFixture(request, superadminToken, {
        tenantId: resolvedTenantId,
        name: viewRoleName,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, viewRoleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId: viewRoleId,
        features: ['dashboards.view'],
        organizations: [orgA, orgB],
      })

      const assignOrgBRoleName = `qa-14631-assign-b-${stamp}`
      const assignOrgBRoleId = await createRoleFixture(request, superadminToken, {
        tenantId: resolvedTenantId,
        name: assignOrgBRoleName,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, assignOrgBRoleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId: assignOrgBRoleId,
        features: ['dashboards.view', 'dashboards.admin.assign-widgets'],
        organizations: [orgB],
      })

      // Actor 1: home organization = Org A, assign-widgets granted ONLY in Org B.
      const actorHomeAEmail = `qa-14631-home-a-${stamp}@example.test`
      const actorHomeAPass = `Dash14631!${randomUUID()}`
      const actorHomeAId = await createUserFixture(request, superadminToken, {
        email: actorHomeAEmail,
        password: actorHomeAPass,
        organizationId: orgA,
        roles: [viewRoleName, assignOrgBRoleName],
        name: 'QA 14631 Home A Actor',
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, actorHomeAId))
      const actorHomeAToken = await getAuthToken(request, actorHomeAEmail, actorHomeAPass)

      // Actor 2: home organization = Org B, assign-widgets granted ONLY in Org B (no access to Org C).
      const actorHomeBEmail = `qa-14631-home-b-${stamp}@example.test`
      const actorHomeBPass = `Dash14631!${randomUUID()}`
      const actorHomeBId = await createUserFixture(request, superadminToken, {
        email: actorHomeBEmail,
        password: actorHomeBPass,
        organizationId: orgB,
        roles: [assignOrgBRoleName],
        name: 'QA 14631 Home B Actor',
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, actorHomeBId))
      const actorHomeBToken = await getAuthToken(request, actorHomeBEmail, actorHomeBPass)

      // Target users in Org A and Org B for sibling user-widgets route verification.
      const targetUserOrgAId = await createUserFixture(request, superadminToken, {
        email: `qa-14631-target-a-${stamp}@example.test`,
        password: `Dash14631!${randomUUID()}`,
        organizationId: orgA,
        roles: [viewRoleName],
        name: 'QA 14631 Target A',
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, targetUserOrgAId))

      const targetUserOrgBId = await createUserFixture(request, superadminToken, {
        email: `qa-14631-target-b-${stamp}@example.test`,
        password: `Dash14631!${randomUUID()}`,
        organizationId: orgB,
        roles: [viewRoleName],
        name: 'QA 14631 Target B',
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, targetUserOrgBId))

      await withCredentialIsolatedRequest(async (iso) => {
        try {
          // Seed tenant-wide default (organizationId: null) and Org A role widget row as superadmin.
          const seedTenantWide = await apiRequest(iso, 'PUT', API.roleWidgets, {
            token: superadminToken,
            headers: { cookie: 'om_selected_org=__all__' },
            data: { roleId: targetRoleId, widgetIds: [widgetTenant] },
          })
          expect(seedTenantWide.status(), 'seeding tenant-wide role widgets should return 200').toBe(200)

          const seedOrgA = await apiRequest(iso, 'PUT', API.roleWidgets, {
            token: superadminToken,
            headers: { cookie: `om_selected_org=${orgA}` },
            data: { roleId: targetRoleId, widgetIds: [widgetOrgA] },
          })
          expect(seedOrgA.status(), 'seeding Org A role widgets should return 200').toBe(200)

        // 1. Actor (home Org A, assign-widgets ONLY in Org B) selects Org B.
        const orgBHeaders = { cookie: `om_selected_org=${orgB}` }

        const catalogInOrgB = await apiRequest(iso, 'GET', API.catalog, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(catalogInOrgB.status(), 'catalog should succeed when Org B is selected').toBe(200)

        const initialReadInOrgB = await apiRequest(iso, 'GET', `${API.roleWidgets}?roleId=${targetRoleId}`, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(initialReadInOrgB.status(), 'GET role widgets should succeed in selected Org B').toBe(200)
        const initialBody = await readJsonSafe<RoleWidgetsResponse>(initialReadInOrgB)
        expect(initialBody?.scope).toEqual({ tenantId: resolvedTenantId, organizationId: orgB })
        expect(initialBody?.widgetIds, 'must not leak Org A role widgets when Org B is selected').toEqual([widgetTenant])

        // Write role widgets in Org B (also pass forged query/body orgA to ensure non-superadmin override is ignored).
        const writeInOrgB = await apiRequest(iso, 'PUT', API.roleWidgets, {
          token: actorHomeAToken,
          headers: orgBHeaders,
          data: { roleId: targetRoleId, organizationId: orgA, widgetIds: [widgetOrgB] },
        })
        expect(writeInOrgB.status(), 'PUT role widgets should succeed in selected Org B').toBe(200)

        const readAfterWriteInOrgB = await apiRequest(iso, 'GET', `${API.roleWidgets}?roleId=${targetRoleId}&organizationId=${orgA}`, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(readAfterWriteInOrgB.status()).toBe(200)
        expect(await readJsonSafe<RoleWidgetsResponse>(readAfterWriteInOrgB)).toEqual({
          widgetIds: [widgetOrgB],
          hasCustom: true,
          scope: { tenantId: resolvedTenantId, organizationId: orgB },
        })

        // Verify Org A and tenant-wide defaults are completely untouched, and Org B has the new value.
        expect(
          await readRoleWidgetsAsSuperadmin(iso, superadminToken, {
            roleId: targetRoleId,
            tenantId: resolvedTenantId,
            organizationId: orgA,
          }),
        ).toMatchObject({ widgetIds: [widgetOrgA], scope: { tenantId: resolvedTenantId, organizationId: orgA } })

        expect(
          await readRoleWidgetsAsSuperadmin(iso, superadminToken, {
            roleId: targetRoleId,
            tenantId: resolvedTenantId,
            organizationId: null,
          }),
        ).toMatchObject({ widgetIds: [widgetTenant], scope: { tenantId: resolvedTenantId, organizationId: null } })

        expect(
          await readRoleWidgetsAsSuperadmin(iso, superadminToken, {
            roleId: targetRoleId,
            tenantId: resolvedTenantId,
            organizationId: orgB,
          }),
        ).toMatchObject({ widgetIds: [widgetOrgB], scope: { tenantId: resolvedTenantId, organizationId: orgB } })

        // Sibling user widgets route: succeeds for Org B target user, denied for Org A target user.
        const userOrgBWrite = await apiRequest(iso, 'PUT', API.userWidgets, {
          token: actorHomeAToken,
          headers: orgBHeaders,
          data: { userId: targetUserOrgBId, mode: 'override', widgetIds: [widgetOrgB] },
        })
        expect(userOrgBWrite.status(), 'PUT user widgets in selected Org B should succeed').toBe(200)

        const userOrgBRead = await apiRequest(iso, 'GET', `${API.userWidgets}?userId=${targetUserOrgBId}`, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(userOrgBRead.status(), 'GET user widgets in selected Org B should succeed').toBe(200)

        const userOrgAWrite = await apiRequest(iso, 'PUT', API.userWidgets, {
          token: actorHomeAToken,
          headers: orgBHeaders,
          data: { userId: targetUserOrgAId, mode: 'override', widgetIds: [widgetOrgB] },
        })
        expect(userOrgAWrite.status(), 'PUT user widgets for Org A target must return 403').toBe(403)

        // 2. Selecting Org A (or no cookie -> defaults to home Org A) must be denied with 403.
        for (const headers of [{ cookie: `om_selected_org=${orgA}` }, undefined]) {
          const deniedGet = await apiRequest(iso, 'GET', `${API.roleWidgets}?roleId=${targetRoleId}`, {
            token: actorHomeAToken,
            headers,
          })
          expect(deniedGet.status(), 'GET role widgets in Org A must return 403').toBe(403)

          const deniedPut = await apiRequest(iso, 'PUT', API.roleWidgets, {
            token: actorHomeAToken,
            headers,
            data: { roleId: targetRoleId, widgetIds: [widgetOrgB] },
          })
          expect(deniedPut.status(), 'PUT role widgets in Org A must return 403').toBe(403)

          const deniedCatalog = await apiRequest(iso, 'GET', API.catalog, {
            token: actorHomeAToken,
            headers,
          })
          expect(deniedCatalog.status(), 'GET widget catalog in Org A must return 403').toBe(403)
        }

        // 3. Unauthorized Org C selection must be denied and never mutate Org A or Org B.
        const orgCHeaders = { cookie: `om_selected_org=${orgC}` }
        const orgCGetHomeA = await apiRequest(iso, 'GET', `${API.roleWidgets}?roleId=${targetRoleId}`, {
          token: actorHomeAToken,
          headers: orgCHeaders,
        })
        expect(orgCGetHomeA.status(), 'unauthorized Org C selection for home-A actor must return 403').toBe(403)

        const orgCPutHomeA = await apiRequest(iso, 'PUT', API.roleWidgets, {
          token: actorHomeAToken,
          headers: orgCHeaders,
          data: { roleId: targetRoleId, widgetIds: [widgetOrgB] },
        })
        expect(orgCPutHomeA.status(), 'unauthorized Org C PUT for home-A actor must return 403').toBe(403)

        const orgCPutHomeB = await apiRequest(iso, 'PUT', API.roleWidgets, {
          token: actorHomeBToken,
          headers: orgCHeaders,
          data: { roleId: targetRoleId, widgetIds: [widgetOrgA] },
        })
        expect(
          [403, 422].includes(orgCPutHomeB.status()),
          `unauthorized Org C PUT for home-B actor must be rejected (got ${orgCPutHomeB.status()})`,
        ).toBe(true)

        // Verify Org B was not silently overwritten when home-B actor sent unauthorized Org C.
        expect(
          await readRoleWidgetsAsSuperadmin(iso, superadminToken, {
            roleId: targetRoleId,
            tenantId: resolvedTenantId,
            organizationId: orgB,
          }),
        ).toMatchObject({ widgetIds: [widgetOrgB] })

        // 4. Org-restricted admins selecting All organizations (__all__) cannot overwrite tenant-wide defaults.
        const allOrgsHeaders = { cookie: 'om_selected_org=__all__' }
        const allOrgsHomeAPut = await apiRequest(iso, 'PUT', API.roleWidgets, {
          token: actorHomeAToken,
          headers: allOrgsHeaders,
          data: { roleId: targetRoleId, widgetIds: [widgetOrgB] },
        })
        expect(allOrgsHomeAPut.status(), 'org-restricted home-A actor under __all__ must be denied').toBe(403)

        // Home-B restricted admin under __all__ stays bound to Org B, never tenant-wide (organizationId: null).
        const allOrgsHomeBGet = await apiRequest(iso, 'GET', `${API.roleWidgets}?roleId=${targetRoleId}`, {
          token: actorHomeBToken,
          headers: allOrgsHeaders,
        })
        expect(allOrgsHomeBGet.status(), 'org-restricted home-B actor GET under __all__ stays bound to Org B').toBe(200)
        expect(await readJsonSafe<RoleWidgetsResponse>(allOrgsHomeBGet)).toMatchObject({
          widgetIds: [widgetOrgB],
          scope: { tenantId: resolvedTenantId, organizationId: orgB },
        })

        const allOrgsHomeBPut = await apiRequest(iso, 'PUT', API.roleWidgets, {
          token: actorHomeBToken,
          headers: allOrgsHeaders,
          data: { roleId: targetRoleId, widgetIds: [widgetOrgB, widgetOrgA] },
        })
        expect(allOrgsHomeBPut.status(), 'org-restricted home-B actor PUT under __all__ writes only to Org B').toBe(200)

        expect(
          await readRoleWidgetsAsSuperadmin(iso, superadminToken, {
            roleId: targetRoleId,
            tenantId: resolvedTenantId,
            organizationId: null,
          }),
        ).toMatchObject({ widgetIds: [widgetTenant], scope: { tenantId: resolvedTenantId, organizationId: null } })

        expect(
          await readRoleWidgetsAsSuperadmin(iso, superadminToken, {
            roleId: targetRoleId,
            tenantId: resolvedTenantId,
            organizationId: orgA,
          }),
        ).toMatchObject({ widgetIds: [widgetOrgA], scope: { tenantId: resolvedTenantId, organizationId: orgA } })

        expect(
          await readRoleWidgetsAsSuperadmin(iso, superadminToken, {
            roleId: targetRoleId,
            tenantId: resolvedTenantId,
            organizationId: orgB,
          }),
        ).toMatchObject({ widgetIds: [widgetOrgB, widgetOrgA], scope: { tenantId: resolvedTenantId, organizationId: orgB } })
        } finally {
          for (const orgCookie of ['__all__', orgA, orgB]) {
            await apiRequest(iso, 'PUT', API.roleWidgets, {
              token: superadminToken,
              headers: { cookie: `om_selected_org=${orgCookie}` },
              data: { roleId: targetRoleId, widgetIds: [] },
            }).catch(() => undefined)
          }
          await apiRequest(iso, 'PUT', API.userWidgets, {
            token: superadminToken,
            data: { userId: targetUserOrgBId, mode: 'inherit', widgetIds: [] },
          }).catch(() => undefined)
        }
      })
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    }
  })
})
