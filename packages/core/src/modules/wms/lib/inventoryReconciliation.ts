import { IsolationLevel, LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { lockCatalogVariantForStockWrite } from '../commands/shared'
import {
  Warehouse,
  InventoryBalance,
  InventoryMovement,
  InventoryReservation,
} from '../data/entities'

export type { InventoryLot } from '../data/entities'

type Scope = {
  tenantId: string
  organizationId: string
}

type AllocationBucket = {
  balanceId?: string
  locationId: string
  lotId: string | null
  serialNumber: string | null
  quantity: number
}

type ReservationMetadata = {
  allocatedBuckets?: AllocationBucket[]
  allocationState?: 'reserved' | 'allocated'
}

export type BalanceBucketKey = {
  warehouseId: string
  locationId: string
  catalogVariantId: string
  lotId: string | null
  serialNumber: string | null
}

export type BalanceDriftRow = {
  balanceId: string
  issue?: 'duplicate_balance'
  bucket: BalanceBucketKey
  storedOnHand: number
  expectedOnHand: number
  storedReserved: number
  expectedReserved: number
  storedAllocated: number
  expectedAllocated: number
}

export type BalanceVerificationRow = BalanceDriftRow | (
  Omit<BalanceDriftRow, 'balanceId' | 'issue'> & { balanceId: null; issue: 'missing_balance' }
)

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function buildBucketKey(bucket: BalanceBucketKey): string {
  return [
    bucket.warehouseId,
    bucket.locationId,
    bucket.catalogVariantId,
    bucket.lotId ?? '',
    bucket.serialNumber?.trim() || '',
  ].join('::')
}

function resolveRelationId(value: { id?: string } | string | null | undefined): string | null {
  if (typeof value === 'string') return value
  return typeof value?.id === 'string' ? value.id : null
}

function extractReservationMetadata(reservation: InventoryReservation): ReservationMetadata {
  if (!reservation.metadata || typeof reservation.metadata !== 'object' || Array.isArray(reservation.metadata)) {
    return {}
  }
  return { ...(reservation.metadata as Record<string, unknown>) }
}

export function recomputeBalanceFromMovements(movements: InventoryMovement[]): Map<string, number> {
  return sumMovements(movements, buildBucketKey)
}

function sumMovements(
  movements: InventoryMovement[],
  keyFor: typeof buildBucketKey,
): Map<string, number> {
  const onHandByBucket = new Map<string, number>()
  for (const movement of movements) {
    const warehouseId = resolveRelationId(movement.warehouse)
    if (!warehouseId) continue
    const catalogVariantId = movement.catalogVariantId
    const lotId = resolveRelationId(movement.lot)
    const serialNumber = movement.serialNumber ?? null
    const quantity = toNumber(movement.quantity)
    const locationToId = resolveRelationId(movement.locationTo)
    const locationFromId = resolveRelationId(movement.locationFrom)

    if (locationToId) {
      const key = keyFor({
        warehouseId,
        locationId: locationToId,
        catalogVariantId,
        lotId,
        serialNumber,
      })
      onHandByBucket.set(key, (onHandByBucket.get(key) ?? 0) + quantity)
    }
    if (locationFromId) {
      const key = keyFor({
        warehouseId,
        locationId: locationFromId,
        catalogVariantId,
        lotId,
        serialNumber,
      })
      onHandByBucket.set(key, (onHandByBucket.get(key) ?? 0) - quantity)
    }
  }
  return onHandByBucket
}

function recomputeReservedAllocatedFromReservations(
  reservations: InventoryReservation[],
  keyFor: typeof buildBucketKey,
): {
  reservedByBucket: Map<string, number>
  allocatedByBucket: Map<string, number>
} {
  const reservedByBucket = new Map<string, number>()
  const allocatedByBucket = new Map<string, number>()
  for (const reservation of reservations) {
    if (reservation.status !== 'active') continue
    const warehouseId = resolveRelationId(reservation.warehouse)
    if (!warehouseId) continue
    const metadata = extractReservationMetadata(reservation)
    const buckets = Array.isArray(metadata.allocatedBuckets) ? metadata.allocatedBuckets : []
    const allocationState = metadata.allocationState ?? 'reserved'
    for (const bucket of buckets) {
      const key = keyFor({
        warehouseId,
        locationId: bucket.locationId,
        catalogVariantId: reservation.catalogVariantId,
        lotId: bucket.lotId ?? null,
        serialNumber: bucket.serialNumber ?? null,
      })
      if (allocationState === 'allocated') {
        allocatedByBucket.set(key, (allocatedByBucket.get(key) ?? 0) + toNumber(bucket.quantity))
      } else {
        reservedByBucket.set(key, (reservedByBucket.get(key) ?? 0) + toNumber(bucket.quantity))
      }
    }
  }
  return { reservedByBucket, allocatedByBucket }
}

type ScanFilters = { warehouseId?: string; catalogVariantId?: string }

export async function verifyBalances(
  em: EntityManager,
  scope: Scope,
  filters?: ScanFilters,
): Promise<BalanceDriftRow[]> {
  const rows = await verifyBalancesDetailed(em, scope, filters)
  return rows.filter((row): row is BalanceDriftRow => row.balanceId !== null)
}

export async function verifyBalancesDetailed(
  em: EntityManager,
  scope: Scope,
  filters?: ScanFilters,
): Promise<BalanceVerificationRow[]> {
  const scan = (trx: EntityManager) => scanBalances(trx, scope, filters)
  if (em.isInTransaction()) return scan(em)
  return em.transactional(scan, { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true, clear: true })
}

async function scanBalances(
  em: EntityManager,
  scope: Scope,
  filters?: ScanFilters,
  lockedBalances?: InventoryBalance[],
): Promise<BalanceVerificationRow[]> {
  const where = {
    ...scope,
    deletedAt: null,
    ...(filters?.warehouseId && { warehouse: filters.warehouseId }),
    ...(filters?.catalogVariantId && { catalogVariantId: filters.catalogVariantId }),
  }
  const balances = lockedBalances ?? await findWithDecryption(em, InventoryBalance, where, { refresh: true }, scope)
  const movements = await findWithDecryption(em, InventoryMovement, where, { refresh: true }, scope)
  const reservations = await findWithDecryption(em, InventoryReservation, { ...where, status: 'active' }, { refresh: true }, scope)
  const buckets = new Map<string, BalanceBucketKey>()
  const keyFor = (bucket: BalanceBucketKey) => {
    const key = buildBucketKey(bucket)
    buckets.set(key, bucket)
    return key
  }
  const onHandByBucket = sumMovements(movements, keyFor)
  const { reservedByBucket, allocatedByBucket } = recomputeReservedAllocatedFromReservations(reservations, keyFor)
  const balancesByKey = new Map<string, InventoryBalance[]>()
  for (const balance of balances) {
    const warehouseId = resolveRelationId(balance.warehouse)
    const locationId = resolveRelationId(balance.location)
    if (!warehouseId || !locationId) continue
    const key = keyFor({
      warehouseId,
      locationId,
      catalogVariantId: balance.catalogVariantId,
      lotId: resolveRelationId(balance.lot),
      serialNumber: balance.serialNumber ?? null,
    })
    const group = balancesByKey.get(key) ?? []
    group.push(balance)
    balancesByKey.set(key, group)
  }

  const drift: BalanceVerificationRow[] = []
  for (const [key, bucket] of buckets) {
    const group = balancesByKey.get(key) ?? []
    const expectedOnHand = onHandByBucket.get(key) ?? 0
    const expectedReserved = reservedByBucket.get(key) ?? 0
    const expectedAllocated = allocatedByBucket.get(key) ?? 0
    const duplicate = group.length > 1
    for (const balance of group.length ? group : [null]) {
      const storedOnHand = toNumber(balance?.quantityOnHand)
      const storedReserved = toNumber(balance?.quantityReserved)
      const storedAllocated = toNumber(balance?.quantityAllocated)
      if (!duplicate &&
        Math.abs(storedOnHand - expectedOnHand) <= 0.000001 &&
        Math.abs(storedReserved - expectedReserved) <= 0.000001 &&
        Math.abs(storedAllocated - expectedAllocated) <= 0.000001) continue

      drift.push({
        ...(balance
          ? { balanceId: balance.id, issue: duplicate ? 'duplicate_balance' as const : undefined }
          : { balanceId: null, issue: 'missing_balance' as const }),
        bucket,
        storedOnHand,
        expectedOnHand,
        storedReserved,
        expectedReserved,
        storedAllocated,
        expectedAllocated,
      })
    }
  }
  return drift
}

export async function repairBalanceDrift(
  em: EntityManager,
  scope: Scope,
  driftRows: BalanceVerificationRow[],
): Promise<number> {
  if (!em.isInTransaction()) {
    return em.transactional((trx) => repairBalanceDrift(trx, scope, driftRows), { clear: true })
  }
  const groups = new Map<string, Set<string>>()
  for (const row of driftRows) {
    if (!row.balanceId || row.issue) continue
    const key = [row.bucket.warehouseId, row.bucket.catalogVariantId].join(':')
    const ids = groups.get(key) ?? new Set<string>()
    ids.add(row.balanceId)
    groups.set(key, ids)
  }

  let repaired = 0
  for (const key of [...groups.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
    const [warehouseId, catalogVariantId] = key.split(':')
    const locked = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const
    const warehouse = await findOneWithDecryption(em, Warehouse, { ...scope, id: warehouseId, deletedAt: null }, locked, scope)
    if (!warehouse || !await lockCatalogVariantForStockWrite(em, scope, catalogVariantId)) continue
    const balances = await findWithDecryption(
      em,
      InventoryBalance,
      { ...scope, warehouse: warehouseId, catalogVariantId, deletedAt: null },
      { ...locked, orderBy: { id: 'asc' } },
      scope,
    )
    const fresh = await scanBalances(em, scope, { warehouseId, catalogVariantId }, balances)
    const byId = new Map(balances.map((balance) => [balance.id, balance]))
    for (const row of fresh) {
      if (!row.balanceId || row.issue || !groups.get(key)?.has(row.balanceId)) continue
      const balance = byId.get(row.balanceId)
      if (!balance || row.expectedOnHand < 0 || row.expectedReserved < 0 || row.expectedAllocated < 0 ||
        row.expectedReserved + row.expectedAllocated > row.expectedOnHand + 0.000001) continue
      if (row.bucket.serialNumber?.trim() && row.expectedOnHand > row.storedOnHand) continue
      balance.quantityOnHand = row.expectedOnHand.toFixed(4)
      balance.quantityReserved = row.expectedReserved.toFixed(4)
      balance.quantityAllocated = row.expectedAllocated.toFixed(4)
      repaired += 1
    }
  }
  if (repaired) await em.flush()
  return repaired
}
