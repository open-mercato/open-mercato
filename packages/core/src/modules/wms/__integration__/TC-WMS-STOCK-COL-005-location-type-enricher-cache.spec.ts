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
  expectOperation,
  redoByLogId,
  skipIfUndoTestsDisabled,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'audit_logs'],
}

type CatalogProductListItem = Record<string, unknown> & {
  _wms?: {
    stockSummary?: Array<{
      catalogVariantId: string
      available: string
    }>
  }
}

type CatalogProductListResponse = {
  items?: CatalogProductListItem[]
}

/**
 * TC-WMS-STOCK-COL-005: the products list Stock column skips staging and dock
 * balances and is cached for 30 seconds, so a location type change, its undo
 * and its redo must each drop the cached enrichment instead of leaving it to
 * the TTL (#14227).
 */
test.describe('TC-WMS-STOCK-COL-005: location type change refreshes the products list Stock column', () => {
  skipIfUndoTestsDisabled()

  test('Stock column follows bin -> dock, its undo and its redo', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const scopeFields = { organizationId: scope.organizationId, tenantId: scope.tenantId }
    const suffix = randomUUID().slice(0, 8)

    const restoreAdminAcl = await ensureRoleFeatures(request, superadminToken, scope.tenantId, 'admin', [
      'wms.view',
      'wms.manage_warehouses',
      'wms.manage_locations',
      'wms.manage_inventory',
      'wms.adjust_inventory',
    ])

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let stocked = false

    const readAvailable = async (): Promise<number | null> => {
      const response = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productId!)}&page=1&pageSize=1`,
        { token: adminToken },
      )
      expect(response.ok(), `GET /api/catalog/products failed: ${response.status()}`).toBeTruthy()
      const body = await readJsonSafe<CatalogProductListResponse>(response)
      const entry = body?.items?.[0]?._wms?.stockSummary?.find((item) => item.catalogVariantId === variantId)
      return entry ? Number(entry.available) : null
    }

    const expectStock = async (available: number, context: string) => {
      await expect.poll(readAvailable, { message: context, timeout: 10_000 }).toBe(available)
    }

    const adjust = async (delta: number) => {
      await postAction<{ movementId?: string }>(request, adminToken, '/api/wms/inventory/adjust', {
        ...scopeFields,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta,
        reason: 'TC-WMS-STOCK-COL-005',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-STOCK-COL-005 Product ${suffix}`,
        sku: `TWSC005-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-STOCK-COL-005 Variant ${suffix}`,
        sku: `TWSC005-V-${suffix}`,
        isDefault: true,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scopeFields,
        name: `TC-WMS-STOCK-COL-005 Warehouse ${suffix}`,
        code: `TWSC005W${suffix}`,
        timezone: 'UTC',
        isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scopeFields,
        warehouseId,
        code: `TWSC005L${suffix}`,
        type: 'bin',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        ...scopeFields,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pc',
        defaultStrategy: 'fifo',
      })
      await adjust(5)
      stocked = true

      await expectStock(5, 'stock on a bin is shown in the Stock column')
      expect(await readAvailable()).toBe(5)

      const update = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: locationId, type: 'dock' },
      })
      expect(update.status()).toBe(200)
      const operation = expectOperation(update, 'wms.locations.update')
      await expectStock(0, 'the update to dock drops the cached 5')

      const undoneLogId = await undoOk(request, adminToken, operation.undoToken, 'wms.locations.update')
      await expectStock(5, 'the undo back to bin drops the cached 0')

      const redo = await redoByLogId(request, adminToken, undoneLogId)
      expect(redo.status()).toBe(200)
      await expectStock(0, 'the redo to dock drops the cached 5')
    } finally {
      try {
        if (stocked && locationId) {
          await apiRequest(request, 'PUT', '/api/wms/locations', {
            token: adminToken,
            data: { id: locationId, type: 'bin' },
          })
          await adjust(-5)
        }
      } catch {
        // best effort; a failed reversal must not hide the test failure or skip the cleanup below
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
