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
import { createCrudFixture, ensureRoleFeatures, postAction } from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog', 'availability'],
}

const CHECK_API_BASE = '/api/availability/check'
const RESERVE_API_BASE = '/api/wms/inventory/reserve'

type AvailabilityCheckResponse = {
  availability?: {
    state?: string
    availableQuantity?: number | null
    canFulfil?: boolean
  } | null
}

/**
 * TC-WMS-AVAIL-003 — stock in a held or expired lot is not sellable.
 *
 * `wms.inventory.reserve` only allocates from lots that are `available` and
 * not expired, so the availability provider must not report stock in other
 * lots as fulfillable: whatever `POST /api/availability/check` reports as
 * fulfillable, the reserve call right after it must accept.
 */
test.describe('TC-WMS-AVAIL-003: wms availability provider — held and expired lots are not sellable', () => {
  test('reports only stock in eligible lots and reserve accepts the reported quantity', async ({ request }) => {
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
      'wms.manage_reservations',
      'availability.check',
    ])

    let productId: string | null = null
    let variantId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    let profileId: string | null = null
    let reservationId: string | null = null
    const lotIds: string[] = []
    const appliedAdjustments: Array<{ lotId: string; delta: number }> = []

    const check = async (quantity: number): Promise<AvailabilityCheckResponse['availability']> => {
      const response = await apiRequest(request, 'POST', CHECK_API_BASE, {
        token: adminToken,
        data: { productId, variantId, quantity },
      })
      expect(response.status(), `POST ${CHECK_API_BASE} failed: ${response.status()}`).toBe(200)
      const body = await readJsonSafe<AvailabilityCheckResponse>(response)
      return body?.availability ?? null
    }

    const adjust = async (lotId: string, delta: number, reason: string): Promise<void> => {
      await postAction<{ movementId?: string }>(request, adminToken, '/api/wms/inventory/adjust', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        locationId,
        catalogVariantId: variantId,
        lotId,
        delta,
        reason,
        referenceType: 'manual',
        referenceId: randomUUID(),
        performedBy: scope.userId,
      })
      appliedAdjustments.push({ lotId, delta })
    }

    const createLot = async (lotNumber: string, extra: Record<string, unknown>): Promise<string> => {
      const lotId = await createCrudFixture(request, adminToken, '/api/wms/lots', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogVariantId: variantId,
        sku: `TWAV003-V-${suffix}`,
        lotNumber,
        ...extra,
      })
      lotIds.push(lotId)
      return lotId
    }

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-AVAIL-003 Product ${suffix}`,
        sku: `TWAV003-${suffix}`,
      })

      variantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-AVAIL-003 Variant ${suffix}`,
        sku: `TWAV003-V-${suffix}`,
        isDefault: true,
      })

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-AVAIL-003 Warehouse ${suffix}`,
        code: `TWAV003W${suffix}`,
        timezone: 'UTC',
        isActive: true,
      })

      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `TWAV003B${suffix}`,
        type: 'bin',
        isActive: true,
      })

      profileId = await createCrudFixture(request, adminToken, '/api/wms/inventory-profiles', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        catalogProductId: productId,
        catalogVariantId: variantId,
        defaultUom: 'pc',
        defaultStrategy: 'fifo',
        trackLot: true,
        safetyStock: 0,
        reorderPoint: 0,
      })

      const availableLotId = await createLot(`AVL-${suffix}`, { status: 'available' })
      const heldLotId = await createLot(`HLD-${suffix}`, { status: 'hold' })
      const expiredLotId = await createLot(`EXP-${suffix}`, {
        status: 'available',
        expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      })

      await adjust(availableLotId, 5, 'TC-WMS-AVAIL-003 available lot stock')
      await adjust(heldLotId, 7, 'TC-WMS-AVAIL-003 held lot stock')
      await adjust(expiredLotId, 11, 'TC-WMS-AVAIL-003 expired lot stock')

      const reservable = await check(5)
      expect(reservable?.availableQuantity, 'only the 5 in the available lot are sellable; held and expired lots are not').toBe(5)
      expect(reservable?.state).toBe('in_stock')
      expect(reservable?.canFulfil).toBe(true)

      const overReservable = await check(6)
      expect(overReservable?.state, 'a request above the eligible lot stock cannot be met from held or expired lots').toBe('out_of_stock')
      expect(overReservable?.canFulfil).toBe(false)

      const holdLotResponse = await apiRequest(request, 'PUT', '/api/wms/lots', {
        token: adminToken,
        data: { id: availableLotId, status: 'hold' },
      })
      expect(holdLotResponse.ok(), `putting lot on hold failed: ${holdLotResponse.status()}`).toBeTruthy()
      await expect
        .poll(async () => (await check(1))?.availableQuantity ?? -1, { timeout: 10_000 })
        .toBe(0)

      const restoreLotResponse = await apiRequest(request, 'PUT', '/api/wms/lots', {
        token: adminToken,
        data: { id: availableLotId, status: 'available' },
      })
      expect(restoreLotResponse.ok(), `restoring lot to available failed: ${restoreLotResponse.status()}`).toBeTruthy()
      await expect
        .poll(async () => (await check(5))?.availableQuantity ?? -1, { timeout: 10_000 })
        .toBe(5)

      const reservePayload = (quantity: number) => ({
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        catalogVariantId: variantId,
        quantity,
        sourceType: 'order',
        sourceId: randomUUID(),
      })

      const overReserve = await apiRequest(request, 'POST', RESERVE_API_BASE, {
        token: adminToken,
        data: reservePayload(6),
      })
      expect(overReserve.status(), 'reserve refuses the quantity availability reported as out_of_stock').toBe(409)
      expect((await readJsonSafe<{ error?: string }>(overReserve))?.error).toBe('insufficient_stock')

      const reserved = await postAction<{ ok: true; reservationId: string }>(
        request,
        adminToken,
        RESERVE_API_BASE,
        reservePayload(5),
      )
      reservationId = reserved.reservationId
      expect(reservationId, 'reserve accepts the quantity availability reported as fulfillable').toBeTruthy()
    } finally {
      if (reservationId) {
        await apiRequest(request, 'POST', '/api/wms/inventory/release', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            reservationId,
            reason: 'TC-WMS-AVAIL-003 cleanup',
          },
        })
      }
      for (const applied of appliedAdjustments.splice(0).reverse()) {
        await apiRequest(request, 'POST', '/api/wms/inventory/adjust', {
          token: adminToken,
          data: {
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            warehouseId,
            locationId,
            catalogVariantId: variantId,
            lotId: applied.lotId,
            delta: -applied.delta,
            reason: 'TC-WMS-AVAIL-003 cleanup reversal',
            referenceType: 'manual',
            referenceId: randomUUID(),
            performedBy: scope.userId,
          },
        }).catch(() => null)
      }
      for (const lotId of lotIds.reverse()) {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/lots', lotId)
      }
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/inventory-profiles', profileId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
      await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
      await deleteCatalogProductIfExists(request, adminToken, productId)
      await restoreAdminAcl()
    }
  })
})
