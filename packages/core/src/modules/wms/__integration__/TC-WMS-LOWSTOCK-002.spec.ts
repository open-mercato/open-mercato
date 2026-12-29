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
  items?: Array<{ id?: string }>
}

test.describe('TC-WMS-LOWSTOCK-002 low-stock KPI ignores warehouses without stock rows', () => {
  test('dashboard KPI and low-stock list agree for a warehouse the variant was never stocked in', async ({ request }) => {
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
    let stockedWarehouseId: string | null = null
    let emptyWarehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let stockAdjusted = false

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-LOWSTOCK-002 ${suffix}`,
        sku: `TCLS2-P-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-LOWSTOCK-002 Variant ${suffix}`,
        sku: `TCLS2-V-${suffix}`,
      })

      stockedWarehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-LOWSTOCK-002 Stocked ${suffix}`,
        code: `TCLS2S${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })

      emptyWarehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-LOWSTOCK-002 Empty ${suffix}`,
        code: `TCLS2E${suffix}`,
        city: 'Lodz',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })

      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId: stockedWarehouseId,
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
        reorderPoint: 5,
        safetyStock: 2,
      })

      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId: stockedWarehouseId,
        locationId,
        catalogVariantId: variantId,
        delta: 10,
        reason: 'Opening balance',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      stockAdjusted = true

      const dashboardResponse = await apiRequest(
        request,
        'GET',
        `/api/wms/dashboard/operational?warehouseId=${encodeURIComponent(emptyWarehouseId)}`,
        { token: adminToken },
      )
      expect(dashboardResponse.ok(), `Expected 200, got ${dashboardResponse.status()}`).toBeTruthy()
      const dashboardBody = await readJsonSafe<OperationalDashboardResponse>(dashboardResponse)
      const lowStock = dashboardBody?.kpis?.find((kpi) => kpi.id === 'lowStock')
      const reorderCritical = dashboardBody?.kpis?.find((kpi) => kpi.id === 'reorderCritical')
      expect(lowStock?.count).toBe(0)
      expect(reorderCritical?.count).toBe(0)

      const listResponse = await apiRequest(
        request,
        'GET',
        `/api/wms/inventory/balances?lowStock=belowReorder&warehouseId=${encodeURIComponent(emptyWarehouseId)}&page=1&pageSize=25`,
        { token: adminToken },
      )
      expect(listResponse.ok(), `Expected 200 from balances API, got ${listResponse.status()}`).toBeTruthy()
      const listBody = await readJsonSafe<BalanceListResponse>(listResponse)
      expect(listBody?.items ?? []).toHaveLength(0)
    } finally {
      if (stockAdjusted && stockedWarehouseId && locationId && variantId) {
        await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId: stockedWarehouseId,
            locationId,
            catalogVariantId: variantId,
            delta: -10,
            reason: 'Test cleanup',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scope.userId,
          },
        }).catch(() => undefined)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', emptyWarehouseId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', stockedWarehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
