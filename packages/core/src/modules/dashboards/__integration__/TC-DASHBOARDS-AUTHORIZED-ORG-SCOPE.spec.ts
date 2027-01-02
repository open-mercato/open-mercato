import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['dashboards', 'customers', 'directory', 'auth'],
}

const API = {
  analyticsCatalog: '/api/dashboards/analytics/catalog',
  customMetricAi: '/api/dashboards/analytics/custom-metric/ai',
  filterValues: '/api/dashboards/analytics/filter-values',
  attention: '/api/dashboards/attention',
  generate: '/api/dashboards/generate',
  insights: '/api/dashboards/insights',
  layout: '/api/dashboards/layout',
  usersWidgets: '/api/dashboards/users/widgets',
  widgetData: '/api/dashboards/widgets/data',
  widgetDataBatch: '/api/dashboards/widgets/data/batch',
}

const ALL_DASHBOARD_FEATURES = [
  'dashboards.view',
  'dashboards.configure',
  'dashboards.catalog.view',
  'dashboards.insights.view',
  'dashboards.admin.assign-widgets',
  'analytics.view',
  'customers.deals.view',
]

function isoDateDaysAgo(daysAgo: number): string {
  const date = new Date(Date.now() - daysAgo * 86_400_000)
  return date.toISOString().slice(0, 10)
}

test.describe('TC-DASHBOARDS-AUTHORIZED-ORG-SCOPE: fail-closed authorized organization scope on dashboard API routes', () => {
  test('enforces authorized organization scope, blocks cross-org access, rejects stale selection cookies, and handles empty scope', async ({ request }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superToken)
    expect(tenantId, 'superadmin token must carry tenantId').toBeTruthy()
    const resolvedTenantId = tenantId as string

    const stamp = randomUUID().slice(0, 8)
    const staleOrgId = randomUUID()
    const cleanups: Array<() => Promise<unknown>> = []

    const fromDate = isoDateDaysAgo(30)
    const toDate = isoDateDaysAgo(0)
    const insightsPath = `${API.insights}?from=${fromDate}&to=${toDate}`
    const dealSumRequest = {
      entityType: 'customers:deals',
      metric: { field: 'valueAmount', aggregate: 'sum' },
    }
    const statusOrgA = `qa-dash-orga-${stamp}`
    const statusOrgB = `qa-dash-orgb-${stamp}`

    try {
      const orgA = await createOrganizationFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: `QA DashScope OrgA ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, orgA))

      const orgB = await createOrganizationFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: `QA DashScope OrgB ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, orgB))

      const orgC = await createOrganizationFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: `QA DashScope OrgC ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, orgC))

      const orgParent = await createOrganizationFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: `QA DashScope Parent ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, orgParent))

      const orgChild = await createOrganizationFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: `QA DashScope Child ${stamp}`,
        parentId: orgParent,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, orgChild))

      // Seed distinct deals in Org A (111) and Org B (222) so any cross-org leak is observable.
      const dealARes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/deals', {
        token: superToken,
        selectedOrgId: orgA,
        data: {
          title: `QA DashScope Deal A ${stamp}`,
          valueAmount: 111,
          valueCurrency: 'USD',
          status: statusOrgA,
        },
      })
      expect(dealARes.status(), 'create deal in Org A').toBe(201)
      const dealAId = expectId((await readJsonSafe<{ id?: string }>(dealARes))?.id, 'dealAId')
      cleanups.push(() => deleteEntityIfExists(request, superToken, '/api/customers/deals', dealAId))

      const dealBRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/deals', {
        token: superToken,
        selectedOrgId: orgB,
        data: {
          title: `QA DashScope Deal B ${stamp}`,
          valueAmount: 222,
          valueCurrency: 'USD',
          status: statusOrgB,
        },
      })
      expect(dealBRes.status(), 'create deal in Org B').toBe(201)
      const dealBId = expectId((await readJsonSafe<{ id?: string }>(dealBRes))?.id, 'dealBId')
      cleanups.push(() => deleteEntityIfExists(request, superToken, '/api/customers/deals', dealBId))

      const dealParentRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/deals', {
        token: superToken,
        selectedOrgId: orgParent,
        data: {
          title: `QA DashScope Deal Parent ${stamp}`,
          valueAmount: 400,
          valueCurrency: 'USD',
          status: `qa-dash-parent-${stamp}`,
        },
      })
      expect(dealParentRes.status(), 'create deal in Parent Org').toBe(201)
      const dealParentId = expectId((await readJsonSafe<{ id?: string }>(dealParentRes))?.id, 'dealParentId')
      cleanups.push(() => deleteEntityIfExists(request, superToken, '/api/customers/deals', dealParentId))

      const dealChildRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/deals', {
        token: superToken,
        selectedOrgId: orgChild,
        data: {
          title: `QA DashScope Deal Child ${stamp}`,
          valueAmount: 55,
          valueCurrency: 'USD',
          status: `qa-dash-child-${stamp}`,
        },
      })
      expect(dealChildRes.status(), 'create deal in Child Org').toBe(201)
      const dealChildId = expectId((await readJsonSafe<{ id?: string }>(dealChildRes))?.id, 'dealChildId')
      cleanups.push(() => deleteEntityIfExists(request, superToken, '/api/customers/deals', dealChildId))

      const orgAViewRoleName = `qa-dash-scope-orga-view-${stamp}`
      const orgAViewRoleId = await createRoleFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: orgAViewRoleName,
      })
      cleanups.push(() => deleteRoleIfExists(request, superToken, orgAViewRoleId))
      await setRoleAclFeatures(request, superToken, {
        roleId: orgAViewRoleId,
        features: ['dashboards.view'],
        organizations: [orgA],
      })

      const orgBRoleName = `qa-dash-scope-orgb-${stamp}`
      const orgBRoleId = await createRoleFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: orgBRoleName,
      })
      cleanups.push(() => deleteRoleIfExists(request, superToken, orgBRoleId))
      await setRoleAclFeatures(request, superToken, {
        roleId: orgBRoleId,
        features: ALL_DASHBOARD_FEATURES,
        organizations: [orgB],
      })

      const emptyScopeRoleName = `qa-dash-scope-empty-${stamp}`
      const emptyScopeRoleId = await createRoleFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: emptyScopeRoleName,
      })
      cleanups.push(() => deleteRoleIfExists(request, superToken, emptyScopeRoleId))
      await setRoleAclFeatures(request, superToken, {
        roleId: emptyScopeRoleId,
        features: ALL_DASHBOARD_FEATURES,
        organizations: [],
      })

      const parentChildRoleName = `qa-dash-scope-parent-child-${stamp}`
      const parentChildRoleId = await createRoleFixture(request, superToken, {
        tenantId: resolvedTenantId,
        name: parentChildRoleName,
      })
      cleanups.push(() => deleteRoleIfExists(request, superToken, parentChildRoleId))
      await setRoleAclFeatures(request, superToken, {
        roleId: parentChildRoleId,
        features: ALL_DASHBOARD_FEATURES,
        organizations: [orgParent, orgChild],
      })

      // Actor 1: home = Org A (only dashboards.view in Org A), full analytics/configure/assign features ONLY in Org B.
      const actorHomeAEmail = `qa-dash-home-a-${stamp}@example.test`
      const actorHomeAPass = `DashScope1!${randomUUID()}`
      const actorHomeAId = await createUserFixture(request, superToken, {
        email: actorHomeAEmail,
        password: actorHomeAPass,
        organizationId: orgA,
        roles: [orgAViewRoleName, orgBRoleName],
        name: 'QA DashScope Home A',
      })
      cleanups.push(() => deleteUserIfExists(request, superToken, actorHomeAId))
      const actorHomeAToken = await getAuthToken(request, actorHomeAEmail, actorHomeAPass)

      // Actor 2: home = Org B, features granted ONLY in Org B (used to verify stale/unauthorized orgC cookie -> 422).
      const actorHomeBEmail = `qa-dash-home-b-${stamp}@example.test`
      const actorHomeBPass = `DashScope1!${randomUUID()}`
      const actorHomeBId = await createUserFixture(request, superToken, {
        email: actorHomeBEmail,
        password: actorHomeBPass,
        organizationId: orgB,
        roles: [orgBRoleName],
        name: 'QA DashScope Home B',
      })
      cleanups.push(() => deleteUserIfExists(request, superToken, actorHomeBId))
      const actorHomeBToken = await getAuthToken(request, actorHomeBEmail, actorHomeBPass)

      // Actor 3: empty organization scope (`organizations: []`).
      const actorEmptyEmail = `qa-dash-empty-${stamp}@example.test`
      const actorEmptyPass = `DashScope1!${randomUUID()}`
      const actorEmptyId = await createUserFixture(request, superToken, {
        email: actorEmptyEmail,
        password: actorEmptyPass,
        organizationId: orgA,
        roles: [emptyScopeRoleName],
        name: 'QA DashScope Empty',
      })
      cleanups.push(() => deleteUserIfExists(request, superToken, actorEmptyId))
      const actorEmptyToken = await getAuthToken(request, actorEmptyEmail, actorEmptyPass)

      // Actor 4: authorized for both parent and child organizations.
      const actorParentChildEmail = `qa-dash-parent-child-${stamp}@example.test`
      const actorParentChildPass = `DashScope1!${randomUUID()}`
      const actorParentChildId = await createUserFixture(request, superToken, {
        email: actorParentChildEmail,
        password: actorParentChildPass,
        organizationId: orgParent,
        roles: [parentChildRoleName],
        name: 'QA DashScope Parent Child',
      })
      cleanups.push(() => deleteUserIfExists(request, superToken, actorParentChildId))
      const actorParentChildToken = await getAuthToken(request, actorParentChildEmail, actorParentChildPass)

      // Target users for users/widgets checks.
      const targetUserOrgAId = await createUserFixture(request, superToken, {
        email: `qa-dash-target-a-${stamp}@example.test`,
        password: `DashScope1!${randomUUID()}`,
        organizationId: orgA,
        roles: [orgBRoleName],
        name: 'QA DashScope Target A',
      })
      cleanups.push(() => deleteUserIfExists(request, superToken, targetUserOrgAId))

      const targetUserOrgBId = await createUserFixture(request, superToken, {
        email: `qa-dash-target-b-${stamp}@example.test`,
        password: `DashScope1!${randomUUID()}`,
        organizationId: orgB,
        roles: [orgBRoleName],
        name: 'QA DashScope Target B',
      })
      cleanups.push(() => deleteUserIfExists(request, superToken, targetUserOrgBId))

      await withCredentialIsolatedRequest(async (iso) => {
        const orgBHeaders = { cookie: `om_selected_org=${orgB}` }
        const orgAHeaders = { cookie: `om_selected_org=${orgA}` }
        const staleHeaders = { cookie: `om_selected_org=${staleOrgId}` }
        const orgCHeaders = { cookie: `om_selected_org=${orgC}` }

        // 1. Positive control: Actor 1 (home Org A, authorized in Org B) with om_selected_org=orgB
        // accesses strictly Org B data and never leaks Org A's deal.
        const catalogOk = await apiRequest(iso, 'GET', API.analyticsCatalog, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(catalogOk.status(), 'catalog in authorized org B').toBe(200)
        const catalogBody = await readJsonSafe<{ entities?: Array<{ entityType: string }> }>(catalogOk)
        expect(catalogBody?.entities?.some((e) => e.entityType === 'customers:deals')).toBe(true)

        const customMetricOk = await apiRequest(iso, 'POST', API.customMetricAi, {
          token: actorHomeAToken,
          headers: orgBHeaders,
          data: { prompt: 'Total deal value' },
        })
        expect(customMetricOk.status(), 'custom-metric/ai in authorized org B').toBe(200)

        const filterValuesOk = await apiRequest(iso, 'POST', API.filterValues, {
          token: actorHomeAToken,
          headers: orgBHeaders,
          data: { entityTypes: ['customers:deals'], filterId: 'status' },
        })
        expect(filterValuesOk.status(), 'filter-values in authorized org B').toBe(200)
        const filterValuesBody = await readJsonSafe<{ items?: Array<{ value: string }> }>(filterValuesOk)
        const values = (filterValuesBody?.items ?? []).map((item) => item.value)
        expect(values, 'filter-values should include Org B deal status').toContain(statusOrgB)
        expect(values, 'filter-values must never leak Org A deal status').not.toContain(statusOrgA)

        const widgetDataOk = await apiRequest(iso, 'POST', API.widgetData, {
          token: actorHomeAToken,
          headers: orgBHeaders,
          data: dealSumRequest,
        })
        expect(widgetDataOk.status(), 'widgets/data in authorized org B').toBe(200)
        expect((await readJsonSafe<{ value?: number }>(widgetDataOk))?.value).toBe(222)

        const widgetBatchOk = await apiRequest(iso, 'POST', API.widgetDataBatch, {
          token: actorHomeAToken,
          headers: orgBHeaders,
          data: { requests: [{ id: 'deals-sum', request: dealSumRequest }] },
        })
        expect(widgetBatchOk.status(), 'widgets/data/batch in authorized org B').toBe(200)
        expect(await readJsonSafe<{ results?: Array<{ id: string; ok: boolean; data?: { value?: number } }> }>(widgetBatchOk))
          .toMatchObject({
            results: [{ id: 'deals-sum', ok: true, data: { value: 222 } }],
          })

        const attentionOk = await apiRequest(iso, 'GET', API.attention, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(attentionOk.status(), 'attention in authorized org B').toBe(200)

        const generateOk = await apiRequest(iso, 'POST', API.generate, {
          token: actorHomeAToken,
          headers: orgBHeaders,
          data: { goal: 'Deals overview' },
        })
        expect(generateOk.status(), 'generate in authorized org B').toBe(200)

        const insightsOk = await apiRequest(iso, 'GET', insightsPath, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(insightsOk.status(), 'insights in authorized org B').toBe(200)

        const layoutOk = await apiRequest(iso, 'GET', API.layout, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(layoutOk.status(), 'layout in authorized org B').toBe(200)
        expect((await readJsonSafe<{ context?: { organizationId?: string | null } }>(layoutOk))?.context?.organizationId).toBe(orgB)

        const userWidgetsOrgBOk = await apiRequest(iso, 'GET', `${API.usersWidgets}?userId=${targetUserOrgBId}`, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(userWidgetsOrgBOk.status(), 'users/widgets for Org B target').toBe(200)

        const userWidgetsOrgADenied = await apiRequest(iso, 'GET', `${API.usersWidgets}?userId=${targetUserOrgAId}`, {
          token: actorHomeAToken,
          headers: orgBHeaders,
        })
        expect(userWidgetsOrgADenied.status(), 'users/widgets for Org A target must be denied').toBe(403)

        // 2. Cross-org feature isolation: Actor 1 has dashboards.view in Org A, and all other
        // dashboard/analytics/assign features ONLY in Org B. Selecting Org A must deny every
        // Org-B-only feature route with 403 and keep layout/attention scoped strictly to Org A.
        const orgAChecks: Array<Promise<{ name: string; status: number }>> = [
          apiRequest(iso, 'GET', API.analyticsCatalog, { token: actorHomeAToken, headers: orgAHeaders })
            .then((r) => ({ name: 'GET analytics/catalog', status: r.status() })),
          apiRequest(iso, 'POST', API.customMetricAi, { token: actorHomeAToken, headers: orgAHeaders, data: { prompt: 'Deals' } })
            .then((r) => ({ name: 'POST custom-metric/ai', status: r.status() })),
          apiRequest(iso, 'POST', API.filterValues, { token: actorHomeAToken, headers: orgAHeaders, data: { entityTypes: ['customers:deals'], filterId: 'status' } })
            .then((r) => ({ name: 'POST filter-values', status: r.status() })),
          apiRequest(iso, 'POST', API.widgetData, { token: actorHomeAToken, headers: orgAHeaders, data: dealSumRequest })
            .then((r) => ({ name: 'POST widgets/data', status: r.status() })),
          apiRequest(iso, 'POST', API.widgetDataBatch, { token: actorHomeAToken, headers: orgAHeaders, data: { requests: [{ id: 'd', request: dealSumRequest }] } })
            .then((r) => ({ name: 'POST widgets/data/batch', status: r.status() })),
          apiRequest(iso, 'POST', API.generate, { token: actorHomeAToken, headers: orgAHeaders, data: { goal: 'Deals overview' } })
            .then((r) => ({ name: 'POST generate', status: r.status() })),
          apiRequest(iso, 'GET', insightsPath, { token: actorHomeAToken, headers: orgAHeaders })
            .then((r) => ({ name: 'GET insights', status: r.status() })),
          apiRequest(iso, 'GET', `${API.usersWidgets}?userId=${targetUserOrgAId}`, { token: actorHomeAToken, headers: orgAHeaders })
            .then((r) => ({ name: 'GET users/widgets', status: r.status() })),
        ]
        for (const check of await Promise.all(orgAChecks)) {
          expect(check.status, `${check.name} in Org A (feature only in Org B) must return 403`).toBe(403)
        }

        const layoutOrgA = await apiRequest(iso, 'GET', API.layout, {
          token: actorHomeAToken,
          headers: orgAHeaders,
        })
        expect(layoutOrgA.status(), 'layout in Org A (dashboards.view granted) succeeds').toBe(200)
        expect((await readJsonSafe<{ context?: { organizationId?: string | null } }>(layoutOrgA))?.context?.organizationId).toBe(orgA)

        // 3. Rejected om_selected_org cookie (stale UUID and inaccessible Org C) for Actor 2 (home=Org B):
        // GET routes must return 422 organization_selection_invalid AND clear om_selected_org cookie;
        // POST routes must return 422 organization_selection_invalid without falling back to home Org B.
        for (const [label, headers] of [
          ['stale UUID', staleHeaders],
          ['inaccessible Org C', orgCHeaders],
        ] as const) {
          for (const [name, path] of [
            ['GET analytics/catalog', API.analyticsCatalog],
            ['GET attention', API.attention],
            ['GET insights', insightsPath],
            ['GET layout', API.layout],
            ['GET users/widgets', `${API.usersWidgets}?userId=${targetUserOrgBId}`],
          ] as const) {
            const res = await apiRequest(iso, 'GET', path, { token: actorHomeBToken, headers })
            expect(res.status(), `${name} with ${label} must return 422`).toBe(422)
            expect(await readJsonSafe<{ code?: string }>(res), `${name} with ${label} body`).toMatchObject({
              code: 'organization_selection_invalid',
            })
            const setCookie = res.headers()['set-cookie'] ?? ''
            expect(setCookie, `${name} with ${label} must clear om_selected_org cookie`).toContain('om_selected_org=;')
            expect(setCookie, `${name} with ${label} cookie must expire immediately`).toContain('Max-Age=0')
          }

          for (const [name, path, data] of [
            ['POST custom-metric/ai', API.customMetricAi, { prompt: 'Total deal value' }],
            ['POST filter-values', API.filterValues, { entityTypes: ['customers:deals'], filterId: 'status' }],
            ['POST generate', API.generate, { goal: 'Deals overview' }],
            ['POST widgets/data', API.widgetData, dealSumRequest],
            ['POST widgets/data/batch', API.widgetDataBatch, { requests: [{ id: 'd', request: dealSumRequest }] }],
          ] as const) {
            const res = await apiRequest(iso, 'POST', path, { token: actorHomeBToken, headers, data })
            expect(res.status(), `${name} with ${label} must return 422`).toBe(422)
            expect(await readJsonSafe<{ code?: string }>(res), `${name} with ${label} body`).toMatchObject({
              code: 'organization_selection_invalid',
            })
          }
        }

        // 4. Empty organization scope (`organizations: []`): must fail closed with 403 across all routes.
        for (const [name, method, path, data] of [
          ['GET analytics/catalog', 'GET', API.analyticsCatalog, undefined],
          ['POST custom-metric/ai', 'POST', API.customMetricAi, { prompt: 'Total deal value' }],
          ['POST filter-values', 'POST', API.filterValues, { entityTypes: ['customers:deals'], filterId: 'status' }],
          ['GET attention', 'GET', API.attention, undefined],
          ['POST generate', 'POST', API.generate, { goal: 'Deals overview' }],
          ['GET insights', 'GET', insightsPath, undefined],
          ['POST widgets/data', 'POST', API.widgetData, dealSumRequest],
          ['POST widgets/data/batch', 'POST', API.widgetDataBatch, { requests: [{ id: 'd', request: dealSumRequest }] }],
        ] as const) {
          const res = await apiRequest(iso, method, path, { token: actorEmptyToken, data })
          expect(res.status(), `${name} with empty scope must return 403`).toBe(403)
        }

        // 5. Superadmin positive control: scoped org selection isolates Org A (111) vs Org B (222),
        // and __all__ aggregates both (>= 333).
        const superOrgARes = await apiRequest(iso, 'POST', API.widgetData, {
          token: superToken,
          headers: orgAHeaders,
          data: dealSumRequest,
        })
        expect(superOrgARes.status(), 'superadmin widgets/data in Org A').toBe(200)
        expect((await readJsonSafe<{ value?: number }>(superOrgARes))?.value).toBe(111)

        const superOrgBRes = await apiRequest(iso, 'POST', API.widgetData, {
          token: superToken,
          headers: orgBHeaders,
          data: dealSumRequest,
        })
        expect(superOrgBRes.status(), 'superadmin widgets/data in Org B').toBe(200)
        expect((await readJsonSafe<{ value?: number }>(superOrgBRes))?.value).toBe(222)

        const superAllRes = await apiRequest(iso, 'POST', API.widgetData, {
          token: superToken,
          headers: { cookie: 'om_selected_org=__all__' },
          data: dealSumRequest,
        })
        expect(superAllRes.status(), 'superadmin widgets/data under __all__').toBe(200)
        expect((await readJsonSafe<{ value?: number }>(superAllRes))?.value ?? 0).toBeGreaterThanOrEqual(788)

        // 6. Parent + authorized child isolation: selecting parent must return only parent total (400),
        // not parent + child (455), consistently across both single and batch widget data routes.
        const parentHeaders = { cookie: `om_selected_org=${orgParent}` }
        const childHeaders = { cookie: `om_selected_org=${orgChild}` }

        const parentSingleRes = await apiRequest(iso, 'POST', API.widgetData, {
          token: actorParentChildToken,
          headers: parentHeaders,
          data: dealSumRequest,
        })
        expect(parentSingleRes.status(), 'widgets/data for selected parent with authorized child').toBe(200)
        expect((await readJsonSafe<{ value?: number }>(parentSingleRes))?.value).toBe(400)

        const parentBatchRes = await apiRequest(iso, 'POST', API.widgetDataBatch, {
          token: actorParentChildToken,
          headers: parentHeaders,
          data: { requests: [{ id: 'parent-deals-sum', request: dealSumRequest }] },
        })
        expect(parentBatchRes.status(), 'widgets/data/batch for selected parent with authorized child').toBe(200)
        expect(await readJsonSafe<{ results?: Array<{ id: string; ok: boolean; data?: { value?: number } }> }>(parentBatchRes))
          .toMatchObject({
            results: [{ id: 'parent-deals-sum', ok: true, data: { value: 400 } }],
          })

        const childSingleRes = await apiRequest(iso, 'POST', API.widgetData, {
          token: actorParentChildToken,
          headers: childHeaders,
          data: dealSumRequest,
        })
        expect(childSingleRes.status(), 'widgets/data for selected authorized child').toBe(200)
        expect((await readJsonSafe<{ value?: number }>(childSingleRes))?.value).toBe(55)

        const childBatchRes = await apiRequest(iso, 'POST', API.widgetDataBatch, {
          token: actorParentChildToken,
          headers: childHeaders,
          data: { requests: [{ id: 'child-deals-sum', request: dealSumRequest }] },
        })
        expect(childBatchRes.status(), 'widgets/data/batch for selected authorized child').toBe(200)
        expect(await readJsonSafe<{ results?: Array<{ id: string; ok: boolean; data?: { value?: number } }> }>(childBatchRes))
          .toMatchObject({
            results: [{ id: 'child-deals-sum', ok: true, data: { value: 55 } }],
          })
      })
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup().catch(() => undefined)
      }
    }
  })
})
