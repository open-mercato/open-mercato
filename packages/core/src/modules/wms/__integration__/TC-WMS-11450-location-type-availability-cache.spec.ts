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
  dependsOnModules: ['wms', 'catalog', 'availability', 'audit_logs'],
}

type AvailabilityCheckResponse = {
  availability?: { availableQuantity?: number | null; canFulfil?: boolean } | null
}

/**
 * TC-WMS-11450 — changing a location's type refreshes cached availability.
 *
 * Availability excludes staging and dock stock and is cached for 60 seconds, so
 * a type change, its undo and its redo must each drop the cached result instead
 * of leaving it to the TTL.
 */
test.describe('TC-WMS-11450: location type change refreshes cached availability', () => {
  skipIfUndoTestsDisabled()

  test('availability follows bin -> dock, its undo and its redo', async ({ request }) => {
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
      'availability.check',
    ])

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let stocked = false

    const checkAvailability = async () => {
      const response = await apiRequest(request, 'POST', '/api/availability/check', {
        token: adminToken,
        data: { productId, variantId, quantity: 1 },
      })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<AvailabilityCheckResponse>(response)
      return {
        availableQuantity: body?.availability?.availableQuantity,
        canFulfil: body?.availability?.canFulfil,
      }
    }

    const expectAvailability = async (availableQuantity: number, context: string) => {
      await expect
        .poll(checkAvailability, { message: context, timeout: 5_000 })
        .toEqual({ availableQuantity, canFulfil: availableQuantity > 0 })
    }

    const adjust = async (delta: number) => {
      await postAction<{ movementId?: string }>(request, adminToken, '/api/wms/inventory/adjust', {
        ...scopeFields,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        delta,
        reason: 'TC-WMS-11450',
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-11450 Product ${suffix}`,
        sku: `TW11450-${suffix}`,
      })
      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-11450 Variant ${suffix}`,
        sku: `TW11450-V-${suffix}`,
        isDefault: true,
      })
      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        ...scopeFields,
        name: `TC-WMS-11450 Warehouse ${suffix}`,
        code: `TW11450W${suffix}`,
        timezone: 'UTC',
        isActive: true,
      })
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        ...scopeFields,
        warehouseId,
        code: `TW11450L${suffix}`,
        type: 'bin',
        isActive: true,
      })
      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        ...scopeFields,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pc',
        defaultStrategy: 'fifo',
        safetyStock: 0,
        reorderPoint: 0,
      })
      await adjust(5)
      stocked = true

      await expectAvailability(5, 'stock on a bin is sellable')

      const update = await apiRequest(request, 'PUT', '/api/wms/locations', {
        token: adminToken,
        data: { id: locationId, type: 'dock' },
      })
      expect(update.status()).toBe(200)
      const operation = expectOperation(update, 'wms.locations.update')
      await expectAvailability(0, 'the update to dock drops the cached 5')

      const undoneLogId = await undoOk(request, adminToken, operation.undoToken, 'wms.locations.update')
      await expectAvailability(5, 'the undo back to bin drops the cached 0')

      const redo = await redoByLogId(request, adminToken, undoneLogId)
      expect(redo.status()).toBe(200)
      await expectAvailability(0, 'the redo to dock drops the cached 5')
    } finally {
      try {
        if (stocked) await adjust(-5)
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
