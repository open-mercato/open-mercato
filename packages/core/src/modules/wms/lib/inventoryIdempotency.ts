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
    normalizeSegment(input.referenceId),
    normalizeSegment(input.type),
    normalizeSegment(input.warehouseId),
    normalizeSegment(input.locationFromId),
    normalizeSegment(input.locationToId),
    normalizeSegment(input.catalogVariantId),
    normalizeSegment(input.lotId),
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

export function buildReservationIdempotencyKey(input: {
  sourceType: InventoryReservationSourceType
  sourceId: string
  catalogVariantId: string
  warehouseId: string
  quantity: number
  lotId?: string | null
  serialNumber?: string | null
}): string {
  const key = [
    'reservation',
    normalizeSegment(input.sourceType),
    normalizeSegment(input.sourceId),
    normalizeSegment(input.catalogVariantId),
    normalizeSegment(input.warehouseId),
    normalizeQuantity(input.quantity),
  ].join('|')
  const lotId = normalizeSegment(input.lotId).toLowerCase()
  const serialNumber = normalizeSegment(input.serialNumber)
  if (!lotId && !serialNumber) return key
  return `${key}|target:${JSON.stringify([lotId, serialNumber])}`
}
