import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createProductFixture,
  createVariantFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  deleteGeneralEntityIfExists,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCrudFixture,
  ensureRoleFeatures,
  postAction,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type OperationalDashboardResponse = {
  kpis?: Array<{ id?: string; count?: number }>
}

type BalanceListResponse = {
  items?: Array<{ catalog_variant_id?: string | null }>
}

const STOCK_QUANTITY = 3

test.describe('TC-WMS-LOWSTOCK-003 reorder-critical KPI follows the belowSafety list', () => {
  test('counts a variant whose safety stock is above its reorder point', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(
      request,
      superadminToken,
      scope.tenantId,
      'admin',
      [
        'wms.view',
        'wms.manage_warehouses',
        'wms.manage_locations',
        'wms.manage_inventory',
        'wms.adjust_inventory',
      ],
    )

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let stockAdjusted = false

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-LOWSTOCK-003 ${suffix}`,
        sku: `TCLS3-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-LOWSTOCK-003 Variant ${suffix}`,
        sku: `TCLS3-V-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-LOWSTOCK-003 Warehouse ${suffix}`,
        code: `TCLS3W${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })

      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `BIN-${suffix}`,
        type: 'bin',
        capacityUnits: 100,
        capacityWeight: 500,
        isActive: true,
      })

      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
        reorderPoint: 2,
        safetyStock: 5,
      })

      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta: STOCK_QUANTITY,
        reason: 'Opening balance',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      stockAdjusted = true

      const listVariantIds = async (lowStock: 'belowReorder' | 'belowSafety') => {
        const response = await apiRequest(
          request,
          'GET',
          `/api/wms/inventory/balances?lowStock=${lowStock}&warehouseId=${encodeURIComponent(warehouseId ?? '')}&page=1&pageSize=25`,
          { token: adminToken },
        )
        expect(response.ok(), `Expected 200 from balances API, got ${response.status()}`).toBeTruthy()
        const body = await readJsonSafe<BalanceListResponse>(response)
        return (body?.items ?? []).map((item) => item.catalog_variant_id)
      }

      expect(await listVariantIds('belowSafety')).toEqual([variantId])
      expect(await listVariantIds('belowReorder')).toEqual([])

      const dashboardResponse = await apiRequest(
        request,
        'GET',
        `/api/wms/dashboard/operational?warehouseId=${encodeURIComponent(warehouseId)}`,
        { token: adminToken },
      )
      expect(dashboardResponse.ok(), `Expected 200, got ${dashboardResponse.status()}`).toBeTruthy()
      const dashboardBody = await readJsonSafe<OperationalDashboardResponse>(dashboardResponse)
      const lowStock = dashboardBody?.kpis?.find((kpi) => kpi.id === 'lowStock')
      const reorderCritical = dashboardBody?.kpis?.find((kpi) => kpi.id === 'reorderCritical')
      expect(reorderCritical?.count).toBe(1)
      expect(lowStock?.count).toBe(0)
    } finally {
      if (stockAdjusted && warehouseId && locationId && variantId) {
        await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
            locationId,
            catalogVariantId: variantId,
            delta: -STOCK_QUANTITY,
            reason: 'Test cleanup',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scope.userId,
          },
        }).catch(() => undefined)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
