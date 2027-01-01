import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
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
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'sales', 'wms', 'wms_sales'],
}

const ALL_ORGS = '__all__'

type IsolatedJsonResult<T = Record<string, unknown>> = {
  status: number
  headers: Record<string, string>
  body: T | null
}

async function isolatedApiCall<T = Record<string, unknown>>(
  fn: (isolated: APIRequestContext) => Promise<APIResponse>,
): Promise<IsolatedJsonResult<T>> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await fn(isolated)
    const body = await readJsonSafe<T>(response)
    return {
      status: response.status(),
      headers: response.headers(),
      body,
    }
  })
}

async function createWarehouseInOrg(
  token: string,
  tenantId: string,
  organizationId: string,
  label: string,
): Promise<string> {
  const result = await isolatedApiCall<{ id?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/warehouses', {
      token,
      selectedOrgId: organizationId,
      data: {
        tenantId,
        organizationId,
        name: label,
        code: `QA-${randomUUID().slice(0, 8)}`,
        isActive: true,
        timezone: 'UTC',
      },
    }),
  )
  expect(
    result.status >= 200 && result.status < 300,
    `Failed POST /api/wms/warehouses in ${organizationId}: ${result.status}`,
  ).toBeTruthy()
  return expectId(result.body?.id, 'Warehouse create response should include id')
}

async function createOrderInOrg(
  token: string,
  organizationId: string,
  stamp: string,
): Promise<string> {
  const result = await isolatedApiCall<{ id?: string; orderId?: string }>((isolated) =>
    apiRequestWithSelectedOrg(isolated, 'POST', '/api/sales/orders', {
      token,
      selectedOrgId: organizationId,
      data: {
        currencyCode: 'USD',
        lines: [
          {
            currencyCode: 'USD',
            quantity: 1,
            name: `TC-WMS-046 line ${stamp}`,
            unitPriceNet: 0,
            unitPriceGross: 0,
          },
        ],
      },
    }),
  )
  expect(
    result.status >= 200 && result.status < 300,
    `Failed POST /api/sales/orders in ${organizationId}: ${result.status}`,
  ).toBeTruthy()
  return expectId(result.body?.id ?? result.body?.orderId, 'Sales order create response should include id')
}

test.describe('TC-WMS-046: wms_sales API routes enforce authorized organization scope', () => {
  test('blocks cross-org access, fails closed on rejected/empty/__all__ scopes, and preserves authorized Org B operations', async ({ request }) => {
    test.setTimeout(120_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(superadminToken)
    const stamp = randomUUID().slice(0, 8)
    const password = `WmsScope!${randomBytes(6).toString('hex')}`

    let orgA: string | null = null
    let orgB: string | null = null
    let orgC: string | null = null
    let scopedRoleId: string | null = null
    let emptyRoleId: string | null = null
    let scopedUserId: string | null = null
    let emptyUserId: string | null = null
    let warehouseAId: string | null = null
    let warehouseBId: string | null = null
    let orderAId: string | null = null
    let orderBId: string | null = null

    try {
      orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-046 Org A ${stamp}`,
      })
      orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-046 Org B ${stamp}`,
      })
      orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `TC-WMS-046 Org C ${stamp}`,
      })

      const scopedRoleName = `qa_wms_sales_org_b_${stamp}`
      scopedRoleId = await createRoleFixture(request, superadminToken, {
        name: scopedRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: scopedRoleId,
        features: ['wms.view', 'wms.manage_reservations', 'sales.orders.view'],
        organizations: [orgB],
      })

      const emptyRoleName = `qa_wms_sales_empty_${stamp}`
      emptyRoleId = await createRoleFixture(request, superadminToken, {
        name: emptyRoleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyRoleId,
        features: ['wms.view', 'wms.manage_reservations'],
        organizations: [],
      })

      const scopedEmail = `qa-wms-sales-scoped-${stamp}@example.com`
      scopedUserId = await createUserFixture(request, superadminToken, {
        email: scopedEmail,
        password,
        organizationId: orgA,
        roles: [scopedRoleName],
        name: `WMS Scoped ${stamp}`,
      })

      const emptyEmail = `qa-wms-sales-empty-${stamp}@example.com`
      emptyUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password,
        organizationId: orgA,
        roles: [emptyRoleName],
        name: `WMS Empty ${stamp}`,
      })

      warehouseAId = await createWarehouseInOrg(superadminToken, tenantId, orgA, `WMS-046 WH A ${stamp}`)
      warehouseBId = await createWarehouseInOrg(superadminToken, tenantId, orgB, `WMS-046 WH B ${stamp}`)
      orderAId = await createOrderInOrg(superadminToken, orgA, stamp)
      orderBId = await createOrderInOrg(superadminToken, orgB, stamp)

      const assignmentPathA = `/api/wms/sales-orders/${encodeURIComponent(orderAId)}/warehouse-assignment`
      const assignmentPathB = `/api/wms/sales-orders/${encodeURIComponent(orderBId)}/warehouse-assignment`
      const rerunPathA = `/api/wms/sales-orders/${encodeURIComponent(orderAId)}/re-run-reservation`
      const rerunPathB = `/api/wms/sales-orders/${encodeURIComponent(orderBId)}/re-run-reservation`

      // Seed an explicit warehouse assignment in Org A via superadmin.
      const seedAssign = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', assignmentPathA, {
          token: superadminToken,
          selectedOrgId: orgA!,
          data: { tenantId, organizationId: orgA, warehouseId: warehouseAId },
        }),
      )
      expect(
        seedAssign.status >= 200 && seedAssign.status < 300,
        `Seed assignment in Org A failed: ${seedAssign.status}`,
      ).toBeTruthy()

      const scopedToken = await getAuthToken(request, scopedEmail, password)
      const emptyToken = await getAuthToken(request, emptyEmail, password)

      // 1. Cross-org isolation: scoped user (home=Org A, authorized=[Org B]) viewing Org B
      // cannot read or mutate Org A's warehouse assignment or re-run Org A's reservations.
      const getOrgAFromOrgB = await isolatedApiCall<{ assignment?: unknown }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', assignmentPathA, {
          token: scopedToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(getOrgAFromOrgB.status).toBe(200)
      expect(getOrgAFromOrgB.body).toEqual({ assignment: null })

      const getOrgAExplicit = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', `${assignmentPathA}?organizationId=${encodeURIComponent(orgA!)}`, {
          token: scopedToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(getOrgAExplicit.status, 'GET with unauthorized home org query param must return 403').toBe(403)

      for (const method of ['PUT', 'PATCH'] as const) {
        const crossOrgWrite = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, method, assignmentPathA, {
            token: scopedToken,
            selectedOrgId: orgB!,
            data: { tenantId, organizationId: orgA, warehouseId: warehouseAId },
          }),
        )
        expect(crossOrgWrite.status, `${method} targeting unauthorized home org must return 403`).toBe(403)
      }

      const crossOrgDelete = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'DELETE', assignmentPathA, {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: { organizationId: orgA },
        }),
      )
      expect(crossOrgDelete.status, 'DELETE targeting unauthorized home org must return 403').toBe(403)

      const crossOrgAssignPost = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/assign-warehouse', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: { salesOrderId: orderAId, tenantId, organizationId: orgA, warehouseId: warehouseAId },
        }),
      )
      expect(crossOrgAssignPost.status, 'POST assign-warehouse targeting unauthorized home org must return 403').toBe(403)

      const crossOrgUnassignPost = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/unassign-warehouse', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: { salesOrderId: orderAId, tenantId, organizationId: orgA },
        }),
      )
      expect(crossOrgUnassignPost.status, 'POST unassign-warehouse targeting unauthorized home org must return 403').toBe(403)

      const crossOrgRerun = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', rerunPathA, {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: { tenantId, organizationId: orgA },
        }),
      )
      expect(crossOrgRerun.status, 'POST re-run-reservation targeting unauthorized home org must return 403').toBe(403)

      // 2. Rejected organization selection (422 organization_selection_invalid):
      // GET clears stale om_selected_org cookie; writes do not clear it.
      for (const rejectedOrgId of [orgA, orgC, randomUUID()]) {
        const rejectedGet = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'GET', assignmentPathA, {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
          }),
        )
        expect(rejectedGet.status, `GET with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedGet.body).toMatchObject({ code: 'organization_selection_invalid' })
        expect(rejectedGet.headers['set-cookie'] ?? '').toContain('om_selected_org=;')

        const rejectedPut = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'PUT', assignmentPathB, {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
            data: { tenantId, organizationId: orgB, warehouseId: warehouseBId },
          }),
        )
        expect(rejectedPut.status, `PUT with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedPut.body).toMatchObject({ code: 'organization_selection_invalid' })
        expect(rejectedPut.headers['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const rejectedDelete = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', assignmentPathB, {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
            data: { organizationId: orgB },
          }),
        )
        expect(rejectedDelete.status, `DELETE with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedDelete.body).toMatchObject({ code: 'organization_selection_invalid' })
        expect(rejectedDelete.headers['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        const rejectedAssign = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/assign-warehouse', {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
            data: { salesOrderId: orderBId, tenantId, organizationId: orgB, warehouseId: warehouseBId },
          }),
        )
        expect(rejectedAssign.status, `POST assign-warehouse with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedAssign.body).toMatchObject({ code: 'organization_selection_invalid' })

        const rejectedUnassign = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/unassign-warehouse', {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
            data: { salesOrderId: orderBId, tenantId, organizationId: orgB },
          }),
        )
        expect(rejectedUnassign.status, `POST unassign-warehouse with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedUnassign.body).toMatchObject({ code: 'organization_selection_invalid' })

        const rejectedRerun = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', rerunPathB, {
            token: scopedToken,
            selectedOrgId: rejectedOrgId,
            data: { tenantId, organizationId: orgB },
          }),
        )
        expect(rejectedRerun.status, `POST re-run-reservation with rejected selection ${rejectedOrgId} must return 422`).toBe(422)
        expect(rejectedRerun.body).toMatchObject({ code: 'organization_selection_invalid' })
      }

      // 3. Explicitly empty organization scope (403) across all wms_sales endpoints.
      const emptyGet = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', assignmentPathA, {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
        }),
      )
      expect(emptyGet.status, 'GET with empty org scope must return 403').toBe(403)

      const emptyPut = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', assignmentPathA, {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
          data: { tenantId, organizationId: orgA, warehouseId: warehouseAId },
        }),
      )
      expect(emptyPut.status, 'PUT with empty org scope must return 403').toBe(403)

      const emptyDelete = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'DELETE', assignmentPathA, {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
          data: {},
        }),
      )
      expect(emptyDelete.status, 'DELETE with empty org scope must return 403').toBe(403)

      const emptyAssign = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/assign-warehouse', {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
          data: { salesOrderId: orderAId, tenantId, warehouseId: warehouseAId },
        }),
      )
      expect(emptyAssign.status, 'POST assign-warehouse with empty org scope must return 403').toBe(403)

      const emptyUnassign = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/unassign-warehouse', {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
          data: { salesOrderId: orderAId, tenantId },
        }),
      )
      expect(emptyUnassign.status, 'POST unassign-warehouse with empty org scope must return 403').toBe(403)

      const emptyRerun = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', rerunPathA, {
          token: emptyToken,
          selectedOrgId: ALL_ORGS,
          data: {},
        }),
      )
      expect(emptyRerun.status, 'POST re-run-reservation with empty org scope must return 403').toBe(403)

      // 4. __all__ selection without explicit organizationId must fail closed with 400
      // organization_scope_required (never fall back to raw home auth.orgId).
      for (const actorToken of [scopedToken, superadminToken]) {
        const allGet = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'GET', assignmentPathA, {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
          }),
        )
        expect(allGet.status, 'GET under __all__ without organizationId must return 400').toBe(400)
        expect(allGet.body).toMatchObject({ code: 'organization_scope_required' })

        const allPut = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'PUT', assignmentPathA, {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: { tenantId, warehouseId: warehouseAId },
          }),
        )
        expect(allPut.status, 'PUT under __all__ without organizationId must return 400').toBe(400)
        expect(allPut.body).toMatchObject({ code: 'organization_scope_required' })

        const allDelete = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'DELETE', assignmentPathA, {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: {},
          }),
        )
        expect(allDelete.status, 'DELETE under __all__ without organizationId must return 400').toBe(400)
        expect(allDelete.body).toMatchObject({ code: 'organization_scope_required' })

        const allAssign = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/assign-warehouse', {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: { salesOrderId: orderAId, tenantId, warehouseId: warehouseAId },
          }),
        )
        expect(allAssign.status, 'POST assign-warehouse under __all__ without organizationId must return 400').toBe(400)
        expect(allAssign.body).toMatchObject({ code: 'organization_scope_required' })

        const allUnassign = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/unassign-warehouse', {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: { salesOrderId: orderAId, tenantId },
          }),
        )
        expect(allUnassign.status, 'POST unassign-warehouse under __all__ without organizationId must return 400').toBe(400)
        expect(allUnassign.body).toMatchObject({ code: 'organization_scope_required' })

        const allRerun = await isolatedApiCall((isolated) =>
          apiRequestWithSelectedOrg(isolated, 'POST', rerunPathA, {
            token: actorToken,
            selectedOrgId: ALL_ORGS,
            data: {},
          }),
        )
        expect(allRerun.status, 'POST re-run-reservation under __all__ without organizationId must return 400').toBe(400)
        expect(allRerun.body).toMatchObject({ code: 'organization_scope_required' })
      }

      // Under __all__, explicitly passing unauthorized home Org A must still return 403.
      const allExplicitOrgAPut = await isolatedApiCall((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', assignmentPathA, {
          token: scopedToken,
          selectedOrgId: ALL_ORGS,
          data: { tenantId, organizationId: orgA, warehouseId: warehouseAId },
        }),
      )
      expect(allExplicitOrgAPut.status, 'PUT under __all__ targeting unauthorized home org must return 403').toBe(403)

      // Confirm Org A's seeded assignment was untouched by all cross-org / __all__ probes.
      const verifyOrgA = await isolatedApiCall<{ assignment?: { warehouseId?: string } | null }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', assignmentPathA, {
          token: superadminToken,
          selectedOrgId: orgA!,
        }),
      )
      expect(verifyOrgA.status).toBe(200)
      expect(verifyOrgA.body?.assignment?.warehouseId).toBe(warehouseAId)

      // 5. Authorized Org B operations succeed for the scoped user.
      const assignOrgB = await isolatedApiCall<{ ok?: boolean; warehouseId?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'PUT', assignmentPathB, {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: { tenantId, organizationId: orgB, warehouseId: warehouseBId },
        }),
      )
      expect(assignOrgB.status, 'Authorized PUT in Org B should succeed').toBe(200)
      expect(assignOrgB.body).toMatchObject({ ok: true, warehouseId: warehouseBId })

      const getOrgB = await isolatedApiCall<{ assignment?: { warehouseId?: string } | null }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'GET', assignmentPathB, {
          token: scopedToken,
          selectedOrgId: orgB!,
        }),
      )
      expect(getOrgB.status).toBe(200)
      expect(getOrgB.body?.assignment?.warehouseId).toBe(warehouseBId)

      const rerunOrgB = await isolatedApiCall<{ ok?: boolean }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', rerunPathB, {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {},
        }),
      )
      expect(rerunOrgB.status, 'Authorized POST re-run-reservation in Org B should succeed').toBe(200)
      expect(rerunOrgB.body).toMatchObject({ ok: true })

      const deleteOrgB = await isolatedApiCall<{ ok?: boolean }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'DELETE', assignmentPathB, {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: {},
        }),
      )
      expect(deleteOrgB.status, 'Authorized DELETE in Org B should succeed').toBe(200)
      expect(deleteOrgB.body).toEqual({ ok: true })

      const assignPostOrgB = await isolatedApiCall<{ ok?: boolean; warehouseId?: string }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/assign-warehouse', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: { salesOrderId: orderBId, warehouseId: warehouseBId },
        }),
      )
      expect(assignPostOrgB.status, 'Authorized POST assign-warehouse in Org B should succeed').toBe(200)
      expect(assignPostOrgB.body).toMatchObject({ ok: true, warehouseId: warehouseBId })

      const unassignPostOrgB = await isolatedApiCall<{ ok?: boolean }>((isolated) =>
        apiRequestWithSelectedOrg(isolated, 'POST', '/api/wms/sales-orders/unassign-warehouse', {
          token: scopedToken,
          selectedOrgId: orgB!,
          data: { salesOrderId: orderBId },
        }),
      )
      expect(unassignPostOrgB.status, 'Authorized POST unassign-warehouse in Org B should succeed').toBe(200)
      expect(unassignPostOrgB.body).toEqual({ ok: true })

      // 6. Localized validation error (Polish locale) for malformed organizationId across POST custom routes.
      const plHeaders = {
        Cookie: `om_selected_org=${orgB!}; locale=pl`,
        'Accept-Language': 'pl',
      }
      const malformedAssign = await isolatedApiCall<{ error?: string; details?: Array<{ path?: unknown[] }> }>((isolated) =>
        apiRequest(isolated, 'POST', '/api/wms/sales-orders/assign-warehouse', {
          token: scopedToken,
          headers: plHeaders,
          data: { salesOrderId: orderBId, warehouseId: warehouseBId, organizationId: 'not-a-uuid' },
        }),
      )
      expect(malformedAssign.status, 'POST assign-warehouse with malformed organizationId must return 400').toBe(400)
      expect(malformedAssign.body).toMatchObject({
        error: 'Walidacja nie powiodła się',
        details: expect.arrayContaining([expect.objectContaining({ path: ['organizationId'] })]),
      })

      const malformedUnassign = await isolatedApiCall<{ error?: string; details?: Array<{ path?: unknown[] }> }>((isolated) =>
        apiRequest(isolated, 'POST', '/api/wms/sales-orders/unassign-warehouse', {
          token: scopedToken,
          headers: plHeaders,
          data: { salesOrderId: orderBId, organizationId: 'not-a-uuid' },
        }),
      )
      expect(malformedUnassign.status, 'POST unassign-warehouse with malformed organizationId must return 400').toBe(400)
      expect(malformedUnassign.body).toMatchObject({
        error: 'Walidacja nie powiodła się',
        details: expect.arrayContaining([expect.objectContaining({ path: ['organizationId'] })]),
      })

      const malformedRerun = await isolatedApiCall<{ error?: string; details?: Array<{ path?: unknown[] }> }>((isolated) =>
        apiRequest(isolated, 'POST', rerunPathB, {
          token: scopedToken,
          headers: plHeaders,
          data: { organizationId: 'not-a-uuid' },
        }),
      )
      expect(malformedRerun.status, 'POST re-run-reservation with malformed organizationId must return 400').toBe(400)
      expect(malformedRerun.body).toMatchObject({
        error: 'Walidacja nie powiodła się',
        details: expect.arrayContaining([expect.objectContaining({ path: ['organizationId'] })]),
      })
    } finally {
      if (orderAId && orgA) {
        await withCredentialIsolatedRequest(async (isolated) => {
          await apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/sales-orders/${encodeURIComponent(orderAId!)}/warehouse-assignment`, {
            token: superadminToken,
            selectedOrgId: orgA!,
            data: { organizationId: orgA },
          }).catch(() => undefined)
          await apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderAId!)}`, {
            token: superadminToken,
            selectedOrgId: orgA!,
          }).catch(() => undefined)
        })
      }
      if (orderBId && orgB) {
        await withCredentialIsolatedRequest(async (isolated) => {
          await apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/sales-orders/${encodeURIComponent(orderBId!)}/warehouse-assignment`, {
            token: superadminToken,
            selectedOrgId: orgB!,
            data: { organizationId: orgB },
          }).catch(() => undefined)
          await apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderBId!)}`, {
            token: superadminToken,
            selectedOrgId: orgB!,
          }).catch(() => undefined)
        })
      }
      if (warehouseAId && orgA) {
        await withCredentialIsolatedRequest(async (isolated) => {
          await apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/warehouses?id=${encodeURIComponent(warehouseAId!)}`, {
            token: superadminToken,
            selectedOrgId: orgA!,
          }).catch(() => undefined)
        })
      }
      if (warehouseBId && orgB) {
        await withCredentialIsolatedRequest(async (isolated) => {
          await apiRequestWithSelectedOrg(isolated, 'DELETE', `/api/wms/warehouses?id=${encodeURIComponent(warehouseBId!)}`, {
            token: superadminToken,
            selectedOrgId: orgB!,
          }).catch(() => undefined)
        })
      }
      await deleteUserIfExists(request, superadminToken, scopedUserId)
      await deleteUserIfExists(request, superadminToken, emptyUserId)
      await deleteRoleIfExists(request, superadminToken, scopedRoleId)
      await deleteRoleIfExists(request, superadminToken, emptyRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgC)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await deleteOrganizationIfExists(request, superadminToken, orgA)
    }
  })
})
