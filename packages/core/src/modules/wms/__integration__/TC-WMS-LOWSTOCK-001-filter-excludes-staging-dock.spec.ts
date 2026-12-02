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
import { createCrudFixture, ensureRoleFeatures } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type BalanceListResponse = {
  items?: Array<{ catalog_variant_id?: string | null; location_id?: string | null }>
}

type StockEntry = { locationId: string; variantId: string; quantity: number }

/**
 * TC-WMS-LOWSTOCK-001 — the balances list "Low stock" filter counts only
 * reservable stock, like reservations and the catalog stock badge: stock on
 * staging/dock locations does not lift a variant above its reorder point.
 */
test.describe('TC-WMS-LOWSTOCK-001: low-stock balance filter ignores staging and dock stock', () => {
  test('lists a variant whose usable stock is below reorder even with inbound dock stock', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    const locationIds: string[] = []
    const profileIds: string[] = []
    const stock: StockEntry[] = []

    const adjust = async (entry: StockEntry, delta: number, reason: string) =>
      apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
        token: adminToken,
        data: {
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          warehouseId,
          locationId: entry.locationId,
          catalogVariantId: entry.variantId,
          delta,
          reason,
          referenceType: 'manual',
          referenceId: randomUUID(),
          performedBy: scope.userId,
        },
      })

    const addStock = async (entry: StockEntry) => {
      const response = await adjust(entry, entry.quantity, 'TC-WMS-LOWSTOCK-001 seed stock')
      expect(response.ok(), `Failed POST /api/wms/inventory/adjust: ${response.status()}`).toBeTruthy()
      stock.push(entry)
    }

    const createLocation = async (code: string, type: string) => {
      const id = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code,
        type,
        isActive: true,
      })
      locationIds.push(id)
      return id
    }

    const createProfile = async (variantId: string) => {
      const id = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pc',
        defaultStrategy: 'fifo',
        safetyStock: 0,
        reorderPoint: 5,
      })
      profileIds.push(id)
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-LOWSTOCK-001 Product ${suffix}`,
        sku: `TWLS001-${suffix}`,
      })
      const lowVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-LOWSTOCK-001 Low ${suffix}`,
        sku: `TWLS001-L-${suffix}`,
        isDefault: true,
      })
      const healthyVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-LOWSTOCK-001 Healthy ${suffix}`,
        sku: `TWLS001-H-${suffix}`,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-LOWSTOCK-001 Warehouse ${suffix}`,
        code: `TWLS001W${suffix}`,
        timezone: 'UTC',
        isActive: true,
      })
      const binId = await createLocation(`TWLS001B${suffix}`, 'bin')
      const dockId = await createLocation(`TWLS001D${suffix}`, 'dock')
      const stagingId = await createLocation(`TWLS001S${suffix}`, 'staging')

      await createProfile(lowVariantId)
      await createProfile(healthyVariantId)

      await addStock({ locationId: binId, variantId: lowVariantId, quantity: 2 })
      await addStock({ locationId: dockId, variantId: lowVariantId, quantity: 30 })
      await addStock({ locationId: stagingId, variantId: lowVariantId, quantity: 20 })
      await addStock({ locationId: binId, variantId: healthyVariantId, quantity: 20 })

      const listPath = `/api/wms/inventory/balances?warehouseId=${encodeURIComponent(warehouseId)}&lowStock=belowReorder&page=1&pageSize=100`
      const response = await apiRequest(request, 'GET', listPath, { token: adminToken })
      expect(response.status(), `GET ${listPath} failed: ${response.status()}`).toBe(200)
      const body = await readJsonSafe<BalanceListResponse>(response)
      const listedVariantIds = new Set((body?.items ?? []).map((item) => item.catalog_variant_id))

      expect(
        listedVariantIds.has(lowVariantId),
        'usable stock 2 on the bin is at or below reorder point 5; dock and staging stock must not count',
      ).toBe(true)
      expect(listedVariantIds.has(healthyVariantId), 'usable stock 20 is above reorder point 5').toBe(false)
    } finally {
      for (const entry of stock.reverse()) {
        await adjust(entry, -entry.quantity, 'TC-WMS-LOWSTOCK-001 cleanup').catch(() => undefined)
      }
      for (const profileId of profileIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      }
      for (const locationId of locationIds) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
