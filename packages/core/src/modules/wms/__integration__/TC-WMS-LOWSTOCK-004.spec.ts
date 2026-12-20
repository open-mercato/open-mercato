import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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

type StockAdjustment = {
  warehouseId: string
  locationId: string
  variantId: string
  delta: number
}

async function readLowStockCounts(request: APIRequestContext, token: string) {
  const response = await apiRequest(request, 'GET', '/api/wms/dashboard/operational', { token })
  expect(response.ok(), `Expected 200 from dashboard, got ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<OperationalDashboardResponse>(response)
  return {
    lowStock: body?.kpis?.find((kpi) => kpi.id === 'lowStock')?.count ?? -1,
    reorderCritical: body?.kpis?.find((kpi) => kpi.id === 'reorderCritical')?.count ?? -1,
  }
}

async function countLowStockRows(
  request: APIRequestContext,
  token: string,
  variantId: string,
  warehouseId?: string,
) {
  const params = new URLSearchParams({
    lowStock: 'belowReorder',
    catalogVariantId: variantId,
    page: '1',
    pageSize: '25',
  })
  if (warehouseId) params.set('warehouseId', warehouseId)
  const response = await apiRequest(request, 'GET', `/api/wms/inventory/balances?${params.toString()}`, { token })
  expect(response.ok(), `Expected 200 from balances API, got ${response.status()}`).toBeTruthy()
  const body = await readJsonSafe<BalanceListResponse>(response)
  return (body?.items ?? []).length
}

test.describe('TC-WMS-LOWSTOCK-004 all-warehouses low stock uses the total across warehouses', () => {
  test('list filter and dashboard KPIs compare the variant total, not each warehouse', async ({ request }) => {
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
    const warehouseIds: string[] = []
    const locationIds: string[] = []
    const profileIds: string[] = []
    const adjustments: StockAdjustment[] = []

    const adjust = async (adjustment: StockAdjustment) => {
      await postAction(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId: adjustment.warehouseId,
        locationId: adjustment.locationId,
        catalogVariantId: adjustment.variantId,
        delta: adjustment.delta,
        reason: 'Opening balance',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      adjustments.push(adjustment)
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-LOWSTOCK-004 ${suffix}`,
        sku: `TCLS4-P-${suffix}`,
      })
      const splitVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-LOWSTOCK-004 Split ${suffix}`,
        sku: `TCLS4-S-${suffix}`,
      })
      const lowVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-LOWSTOCK-004 Low ${suffix}`,
        sku: `TCLS4-L-${suffix}`,
      })

      for (const label of ['A', 'B']) {
        const warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          name: `TC-WMS-LOWSTOCK-004 ${label} ${suffix}`,
          code: `TCLS4${label}${suffix}`,
          city: 'Lodz',
          country: 'PL',
          timezone: 'Europe/Warsaw',
          isActive: true,
        })
        warehouseIds.push(warehouseId)
        const locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          code: `BIN-${label}-${suffix}`,
          type: 'bin',
          capacityUnits: 100,
          capacityWeight: 500,
          isActive: true,
        })
        locationIds.push(locationId)
      }

      const splitProfileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: splitVariantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
        reorderPoint: 10,
        safetyStock: 5,
      })
      profileIds.push(splitProfileId)
      const lowProfileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: lowVariantId,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
        reorderPoint: 5,
        safetyStock: 3,
      })
      profileIds.push(lowProfileId)

      const baseline = await readLowStockCounts(request, adminToken)

      const [warehouseA, warehouseB] = warehouseIds
      const [locationA, locationB] = locationIds
      await adjust({ warehouseId: warehouseA, locationId: locationA, variantId: splitVariantId, delta: 2 })
      await adjust({ warehouseId: warehouseB, locationId: locationB, variantId: splitVariantId, delta: 50 })
      await adjust({ warehouseId: warehouseA, locationId: locationA, variantId: lowVariantId, delta: 1 })
      await adjust({ warehouseId: warehouseB, locationId: locationB, variantId: lowVariantId, delta: 1 })

      expect(await countLowStockRows(request, adminToken, splitVariantId)).toBe(0)
      expect(await countLowStockRows(request, adminToken, splitVariantId, warehouseA)).toBe(1)
      expect(await countLowStockRows(request, adminToken, lowVariantId)).toBe(2)

      const after = await readLowStockCounts(request, adminToken)
      expect(after.lowStock - baseline.lowStock).toBe(1)
      expect(after.reorderCritical - baseline.reorderCritical).toBe(1)
    } finally {
      for (const adjustment of adjustments.reverse()) {
        await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId: adjustment.warehouseId,
            locationId: adjustment.locationId,
            catalogVariantId: adjustment.variantId,
            delta: -adjustment.delta,
            reason: 'Test cleanup',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scope.userId,
          },
        }).catch(() => undefined)
      }
      for (const profileId of profileIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      }
      for (const locationId of locationIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      }
      for (const warehouseId of warehouseIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      }
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
