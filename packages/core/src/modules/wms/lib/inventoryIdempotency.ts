import type { InventoryMovementType, InventoryReservationSourceType } from '../data/entities'

function normalizeSegment(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.trim().length === 0) return ''
  return value.trim()
}

function normalizeQuantity(value: number): string {
  return String(value)
}

export function buildMovementIdempotencyKey(input: {
  referenceType: string
  referenceId: string
  type: InventoryMovementType
  warehouseId: string
  locationFromId?: string | null
  locationToId?: string | null
  catalogVariantId: string
  lotId?: string | null
  serialNumber?: string | null
  quantity: number
}): string {
  return [
    'movement',
    normalizeSegment(input.referenceType),
    normalizeSegment(input.referenceId).toLowerCase(),
    normalizeSegment(input.type),
    normalizeSegment(input.warehouseId).toLowerCase(),
    normalizeSegment(input.locationFromId).toLowerCase(),
    normalizeSegment(input.locationToId).toLowerCase(),
    normalizeSegment(input.catalogVariantId).toLowerCase(),
    normalizeSegment(input.lotId).toLowerCase(),
    normalizeSegment(input.serialNumber),
    normalizeQuantity(input.quantity),
  ].join('|')
}

export function buildCycleCountIdempotencyKey(input: {
  referenceId: string
  warehouseId: string
  locationId: string
  catalogVariantId: string
  lotId?: string | null
  serialNumber?: string | null
  countedQuantity: number
}): string {
  return [
    'cycle_count',
    normalizeSegment(input.referenceId).toLowerCase(),
    normalizeSegment(input.warehouseId).toLowerCase(),
    normalizeSegment(input.locationId).toLowerCase(),
    normalizeSegment(input.catalogVariantId).toLowerCase(),
    normalizeSegment(input.lotId).toLowerCase(),
    normalizeSegment(input.serialNumber),
    normalizeQuantity(input.countedQuantity),
  ].join('|')
}

/**
 * Builds the reservation idempotency key.
 *
 * Untargeted reservations preserve the legacy v1 key format verbatim. Targeted
 * requests (explicit `lotId` and/or `serialNumber`) append a deterministic
 * `|target:[lotId,serialNumber]` suffix so each explicit lot or serial reserves
 * independently under the same source.
 *
 * Rollout / rollback compatibility:
 * - Updated instances: `WmsReservationService.reserveInTransaction` performs
 *   a one-way compatibility lookup against the legacy untargeted key when a
 *   targeted key is absent, replaying legacy active reservations whose buckets
 *   have no `idempotencyKeyVersion` and match the requested lot/serial.
 * - Rollback caveat: once new instances persist targeted keys with the `|target:`
 *   suffix, rolling back to pre-v2 code will compute only the legacy untargeted
 *   key and will NOT find reservations stored under v2 targeted keys. Complete
 *   in-flight targeted reservations before downgrading. Keep targeted writes
 *   on one application version while rolling out this change.
 *
 * A checkout hold passes its `holdId`, which appends `|hold:<holdId>` before any
 * target suffix: two holds of the same source with an identical allocation get
 * their own rows, so releasing one hold never frees the stock of another (RL-36).
 */
export function buildReservationIdempotencyKey(input: {
  sourceType: InventoryReservationSourceType
  sourceId: string
  catalogVariantId: string
  warehouseId: string
  quantity: number
  priorReservationCount?: number
  lotId?: string | null
  serialNumber?: string | null
  holdId?: string | null
}): string {
  const segments = [
    'reservation',
    normalizeSegment(input.sourceType),
    normalizeSegment(input.sourceId),
    normalizeSegment(input.catalogVariantId),
    normalizeSegment(input.warehouseId),
    normalizeQuantity(input.quantity),
  ]
  if (typeof input.priorReservationCount === 'number') {
    segments.push(String(input.priorReservationCount))
  }
  const baseKey = segments.join('|')
  const holdId = normalizeSegment(input.holdId)
  const key = holdId ? `${baseKey}|hold:${holdId}` : baseKey
  const lotId = normalizeSegment(input.lotId).toLowerCase()
  const serialNumber = normalizeSegment(input.serialNumber)
  if (!lotId && !serialNumber) return key
  return `${key}|target:${JSON.stringify([lotId, serialNumber])}`
}
