import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { parseDecryptedFieldValue, type TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { SeedScope } from '@open-mercato/shared/lib/perfSeed'
import { InventoryBalance, InventoryMovement, InventoryReservation } from '@open-mercato/core/modules/wms/data/entities'

const CHUNK_SIZE = 1_000
const TOLERANCE = 0.000001
const FAILURE_LIMIT = 25

function relationId(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null
  if (value && typeof value === 'object' && 'id' in value && typeof value.id === 'string') {
    return value.id.length > 0 ? value.id : null
  }
  return null
}

function bucketKey(warehouseId: string, locationId: string, variantId: string, lotId: string | null, serial: unknown): string {
  return JSON.stringify([warehouseId, locationId, variantId, lotId, typeof serial === 'string' ? serial.trim() : ''])
}

export async function verifyEncryptedWmsInventory(input: {
  em: EntityManager
  scope: SeedScope
  warehouseIds: readonly string[]
  service: TenantDataEncryptionService | null
  failures: string[]
}): Promise<void> {
  const { em, scope, warehouseIds, service, failures } = input
  for (const warehouseId of warehouseIds) {
    const expectedOnHand = new Map<string, number>()
    const expectedReserved = new Map<string, number>()
    const expectedAllocated = new Map<string, number>()
    const seenBalances = new Set<string>()
    let afterMovementId: string | null = null
    for (;;) {
      const rows: InventoryMovement[] = await findWithDecryption(
        em.fork(),
        InventoryMovement,
        { ...scope, warehouse: warehouseId, deletedAt: null, ...(afterMovementId ? { id: { $gt: afterMovementId } } : {}) },
        { limit: CHUNK_SIZE, orderBy: { id: 'ASC' } },
        { ...scope, encryptionService: service },
      )
      for (const movement of rows) {
        const quantity = Number(movement.quantity)
        if (!Number.isFinite(quantity)) {
          failures.push(`invalid encrypted movement quantity on ${movement.id}`)
          if (failures.length >= FAILURE_LIMIT) return
          continue
        }
        const lotId = relationId(movement.lot)
        const locationTo = relationId(movement.locationTo)
        const locationFrom = relationId(movement.locationFrom)
        if (locationTo) {
          const key = bucketKey(warehouseId, locationTo, movement.catalogVariantId, lotId, movement.serialNumber)
          expectedOnHand.set(key, (expectedOnHand.get(key) ?? 0) + quantity)
        }
        if (locationFrom) {
          const key = bucketKey(warehouseId, locationFrom, movement.catalogVariantId, lotId, movement.serialNumber)
          expectedOnHand.set(key, (expectedOnHand.get(key) ?? 0) - quantity)
        }
      }
      if (rows.length < CHUNK_SIZE) break
      afterMovementId = rows[rows.length - 1].id
    }

    let afterReservationId: string | null = null
    for (;;) {
      const rows: InventoryReservation[] = await findWithDecryption(
        em.fork(),
        InventoryReservation,
        { ...scope, warehouse: warehouseId, deletedAt: null, status: 'active' as const, ...(afterReservationId ? { id: { $gt: afterReservationId } } : {}) },
        { limit: CHUNK_SIZE, orderBy: { id: 'ASC' } },
        { ...scope, encryptionService: service },
      )
      for (const reservation of rows) {
        const rawMetadata: unknown = typeof reservation.metadata === 'string'
          ? parseDecryptedFieldValue(reservation.metadata)
          : reservation.metadata
        const metadata = rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)
          ? rawMetadata as Record<string, unknown>
          : {}
        const buckets = Array.isArray(metadata.allocatedBuckets) ? metadata.allocatedBuckets : []
        const expected = metadata.allocationState === 'allocated' ? expectedAllocated : expectedReserved
        for (const rawBucket of buckets) {
          if (!rawBucket || typeof rawBucket !== 'object') continue
          const bucket = rawBucket as Record<string, unknown>
          if (typeof bucket.locationId !== 'string') continue
          const quantity = Number(bucket.quantity)
          if (!Number.isFinite(quantity)) {
            failures.push(`invalid encrypted reservation quantity on ${reservation.id}`)
            if (failures.length >= FAILURE_LIMIT) return
            continue
          }
          const key = bucketKey(warehouseId, bucket.locationId, reservation.catalogVariantId, relationId(bucket.lotId), bucket.serialNumber)
          expected.set(key, (expected.get(key) ?? 0) + quantity)
        }
      }
      if (rows.length < CHUNK_SIZE) break
      afterReservationId = rows[rows.length - 1].id
    }

    let afterBalanceId: string | null = null
    for (;;) {
      const rows: InventoryBalance[] = await findWithDecryption(
        em.fork(),
        InventoryBalance,
        { ...scope, warehouse: warehouseId, deletedAt: null, ...(afterBalanceId ? { id: { $gt: afterBalanceId } } : {}) },
        { limit: CHUNK_SIZE, orderBy: { id: 'ASC' } },
        { ...scope, encryptionService: service },
      )
      for (const balance of rows) {
        const locationId = relationId(balance.location)
        if (!locationId) {
          failures.push(`missing encrypted balance location on ${balance.id}`)
          if (failures.length >= FAILURE_LIMIT) return
          continue
        }
        const key = bucketKey(warehouseId, locationId, balance.catalogVariantId, relationId(balance.lot), balance.serialNumber)
        if (seenBalances.has(key)) {
          failures.push(`duplicate encrypted balance bucket on ${balance.id}`)
          if (failures.length >= FAILURE_LIMIT) return
          continue
        }
        seenBalances.add(key)
        const onHand = Number(balance.quantityOnHand)
        const reserved = Number(balance.quantityReserved)
        const allocated = Number(balance.quantityAllocated)
        const available = Number(balance.quantityAvailable)
        if (
          ![onHand, reserved, allocated, available].every(Number.isFinite)
          || Math.abs(onHand - (expectedOnHand.get(key) ?? 0)) > TOLERANCE
          || Math.abs(reserved - (expectedReserved.get(key) ?? 0)) > TOLERANCE
          || Math.abs(allocated - (expectedAllocated.get(key) ?? 0)) > TOLERANCE
          || Math.abs(available - (onHand - reserved - allocated)) > TOLERANCE
          || Math.min(onHand, reserved, allocated, available) < -TOLERANCE
        ) {
          failures.push(`encrypted balance movement/reservation/available drift on ${balance.id}`)
          if (failures.length >= FAILURE_LIMIT) return
        }
        expectedOnHand.delete(key)
        expectedReserved.delete(key)
        expectedAllocated.delete(key)
      }
      if (rows.length < CHUNK_SIZE) break
      afterBalanceId = rows[rows.length - 1].id
    }

    for (const [key, quantity] of expectedOnHand) {
      if (Math.abs(quantity) <= TOLERANCE) continue
      failures.push(`orphan encrypted movement bucket missing balance row: ${key}`)
      if (failures.length >= FAILURE_LIMIT) return
    }
    for (const expected of [expectedReserved, expectedAllocated]) {
      for (const [key, quantity] of expected) {
        if (Math.abs(quantity) <= TOLERANCE) continue
        failures.push(`orphan encrypted reservation bucket missing balance row: ${key}`)
        if (failures.length >= FAILURE_LIMIT) return
      }
    }
  }
}
