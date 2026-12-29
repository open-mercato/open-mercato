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
  fetchBalance,
  fetchMovements,
  postAction,
  toNumber,
} from './helpers/wmsFixtures'

export const integrationMeta = {
  dependsOnModules: ['wms', 'catalog'],
}

type CycleCountResult = { ok?: boolean; adjustmentDelta?: string; movementId?: string | null }

test.describe('TC-WMS-11344: Cycle count replays by request, not by the computed delta', () => {
  test('a different count under one reference posts, and a retried count replays its stored movement', async ({ request }) => {
    test.slow()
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
      'wms.cycle_count',
    ])

    let productId: string | null = null
    let warehouseId: string | null = null
    let locationId: string | null = null
    const variantIds: string[] = []

    try {
      productId = await createProductFixture(request, adminToken, {
        title: `TC-WMS-11344 ${suffix}`,
        sku: `TCW11344-${suffix}`,
      })
      const firstVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-11344 A ${suffix}`,
        sku: `TCW11344A-${suffix}`,
      })
      const secondVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-11344 B ${suffix}`,
        sku: `TCW11344B-${suffix}`,
      })
      const thirdVariantId = await createVariantFixture(request, adminToken, {
        productId,
        name: `TC-WMS-11344 C ${suffix}`,
        sku: `TCW11344C-${suffix}`,
      })
      variantIds.push(firstVariantId, secondVariantId, thirdVariantId)

      warehouseId = await createCrudFixture(request, adminToken, '/api/wms/warehouses', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        name: `TC-WMS-11344 Warehouse ${suffix}`,
        code: `TCW11344${suffix}`,
        city: 'Gdansk',
        country: 'PL',
        timezone: 'Europe/Warsaw',
        isActive: true,
      })
      const bucketWarehouseId = warehouseId
      locationId = await createCrudFixture(request, adminToken, '/api/wms/locations', {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId,
        code: `CC-${suffix}`,
        type: 'bin',
        isActive: true,
      })
      const bucketLocationId = locationId
      const bucket = {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        warehouseId: bucketWarehouseId,
        locationId: bucketLocationId,
        performedBy: scope.userId,
      }

      const adjust = (catalogVariantId: string, delta: number) =>
        postAction(request, adminToken, '/api/wms/inventory/adjust', {
          ...bucket,
          catalogVariantId,
          delta,
          reason: 'TC-WMS-11344 adjust',
          referenceId: randomUUID(),
        })

      const count = async (catalogVariantId: string, countedQuantity: number, referenceId: string) => {
        const response = await apiRequest(request, 'POST', '/api/wms/inventory/cycle-count', {
          token: adminToken,
          data: { ...bucket, catalogVariantId, countedQuantity, autoAdjust: true, reason: 'TC-WMS-11344 count', referenceId },
        })
        expect(response.status()).toBe(200)
        return (await readJsonSafe<CycleCountResult>(response)) ?? {}
      }

      const onHand = async (catalogVariantId: string) =>
        toNumber((await fetchBalance(request, adminToken, bucketWarehouseId, catalogVariantId))?.quantity_on_hand)

      const countMovements = (catalogVariantId: string, referenceId: string) =>
        fetchMovements(request, adminToken, {
          warehouseId: bucketWarehouseId,
          catalogVariantId,
          referenceId,
          type: 'cycle_count',
        })

      const recountReference = randomUUID()
      await adjust(firstVariantId, 10)
      for (const countedQuantity of [null, '', false, '0.00001']) {
        const response = await apiRequest(request, 'POST', '/api/wms/inventory/cycle-count', {
          token: adminToken,
          data: {
            ...bucket, catalogVariantId: firstVariantId, countedQuantity, autoAdjust: true,
            reason: 'TC-WMS-11344 invalid count', referenceId: recountReference,
          },
        })
        expect(response.status()).toBe(400)
      }
      const invalidMove = await apiRequest(request, 'POST', '/api/wms/inventory/move', {
        token: adminToken,
        data: {
          ...bucket, catalogVariantId: firstVariantId, quantity: 1, reason: 'Transfer', referenceId: randomUUID(),
          requireDistinctLocations: true,
          fromLocationId: bucketLocationId, toLocationId: bucketLocationId.toUpperCase(),
        },
      })
      expect(invalidMove.status()).toBe(400)
      const legacyMove = {
        ...bucket, catalogVariantId: firstVariantId, quantity: '1.23456', reason: 'Legacy transfer', referenceId: randomUUID(),
        fromLocationId: bucketLocationId, toLocationId: bucketLocationId.toUpperCase(),
      }
      const transfer = async () => {
        const response = await apiRequest(request, 'POST', '/api/wms/inventory/move', { token: adminToken, data: legacyMove })
        expect(response.status()).toBe(200)
        const result = await readJsonSafe<{ movementId?: string }>(response)
        expect(result?.movementId).toBeTruthy()
        return result?.movementId
      }
      const movementId = await transfer()
      expect(await transfer()).toBe(movementId)
      expect(await onHand(firstVariantId)).toBe(10)
      expect(await countMovements(firstVariantId, recountReference)).toHaveLength(0)
      const firstCount = await count(firstVariantId, 8, recountReference)
      expect(firstCount.adjustmentDelta).toBe('-2')
      expect(firstCount.movementId).toBeTruthy()
      await adjust(firstVariantId, 5)
      expect(await onHand(firstVariantId)).toBe(13)

      const recount = await count(firstVariantId, 11, recountReference)
      expect(recount.adjustmentDelta).toBe('-2')
      expect(recount.movementId).toBeTruthy()
      expect(recount.movementId).not.toBe(firstCount.movementId)
      expect(await onHand(firstVariantId)).toBe(11)
      const recountMovements = await countMovements(firstVariantId, recountReference)
      expect(recountMovements.map((movement) => toNumber(movement.quantity)).sort((a, b) => a - b)).toEqual([-2, -2])

      const retryReference = randomUUID()
      await adjust(secondVariantId, 12)
      const original = await count(secondVariantId, 10, retryReference)
      expect(original.adjustmentDelta).toBe('-2')
      expect(original.movementId).toBeTruthy()
      expect(await onHand(secondVariantId)).toBe(10)

      const immediateRetry = await count(secondVariantId, 10, retryReference)
      expect(immediateRetry).toMatchObject({ adjustmentDelta: '-2', movementId: original.movementId })
      expect(await onHand(secondVariantId)).toBe(10)

      await adjust(secondVariantId, -3)
      const lateRetry = await count(secondVariantId, 10, retryReference)
      expect(lateRetry).toMatchObject({ adjustmentDelta: '-2', movementId: original.movementId })
      expect(await onHand(secondVariantId)).toBe(7)
      const retryMovements = await countMovements(secondVariantId, retryReference)
      expect(retryMovements).toHaveLength(1)
      expect(retryMovements[0]?.id).toBe(original.movementId)

      const zeroDeltaReference = randomUUID()
      await adjust(thirdVariantId, 9)
      const zeroCount = await count(thirdVariantId, 9, zeroDeltaReference)
      expect(zeroCount.adjustmentDelta).toBe('0')
      expect(zeroCount.movementId).toBeTruthy()
      expect(await onHand(thirdVariantId)).toBe(9)

      await adjust(thirdVariantId, 4)
      expect(await onHand(thirdVariantId)).toBe(13)

      const zeroRetry = await count(thirdVariantId, 9, zeroDeltaReference)
      expect(zeroRetry).toMatchObject({ adjustmentDelta: '0', movementId: zeroCount.movementId })
      expect(await onHand(thirdVariantId)).toBe(13)
      const zeroMovements = await countMovements(thirdVariantId, zeroDeltaReference)
      expect(zeroMovements).toHaveLength(1)
      expect(zeroMovements[0]?.id).toBe(zeroCount.movementId)
    } finally {
      try {
        if (warehouseId && locationId) {
          for (const variantId of variantIds) {
            const balance = await fetchBalance(request, adminToken, warehouseId, variantId)
            const currentOnHand = toNumber(balance?.quantity_on_hand)
            if (currentOnHand > 0) {
              await postAction(request, adminToken, '/api/wms/inventory/adjust', {
                organizationId: scope.organizationId,
                tenantId: scope.tenantId,
                warehouseId,
                locationId,
                catalogVariantId: variantId,
                delta: -currentOnHand,
                reason: 'TC-WMS-11344 cleanup',
                referenceId: randomUUID(),
                performedBy: scope.userId,
              })
            }
          }
        }
      } finally {
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/locations', locationId)
        await deleteGeneralEntityIfExists(request, adminToken, '/api/wms/warehouses', warehouseId)
        await deleteCatalogProductIfExists(request, adminToken, productId)
        await restoreAdminAcl()
      }
    }
  })
})
