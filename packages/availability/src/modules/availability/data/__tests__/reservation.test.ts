import { AvailabilityReservation } from '../entities'
import type { AvailabilityReservationItemSnapshot } from '../entities'
import {
  availabilityDecimalQuantitySchema,
  availabilityReservationItemSnapshotSchema,
  availabilityReservationItemsSnapshotSchema,
  availabilityReservationSourceTypeSchema,
  availabilityReservationStatusSchema,
  availabilityShortfallLineSchema,
} from '../validators'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const VARIANT_ID = '44444444-4444-4444-8444-444444444444'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'

function snapshotLine(overrides: Partial<AvailabilityReservationItemSnapshot> = {}): AvailabilityReservationItemSnapshot {
  return {
    catalogProductId: PRODUCT_ID,
    catalogVariantId: VARIANT_ID,
    requested: 2.5,
    outcome: 'held',
    heldQuantity: 2.5,
    backorderQuantity: 0,
    ...overrides,
  }
}

function buildReservation(items: AvailabilityReservationItemSnapshot[]): AvailabilityReservation {
  const reservation = new AvailabilityReservation()
  reservation.organizationId = ORG_ID
  reservation.tenantId = TENANT_ID
  reservation.idempotencyKey = 'checkout:session-1'
  reservation.sourceType = availabilityReservationSourceTypeSchema.parse('checkout')
  reservation.sourceId = 'session-1'
  reservation.expiresAt = new Date('2026-12-16T12:15:00.000Z')
  reservation.items = items
  return reservation
}

describe('AvailabilityReservation entity and snapshot validators (§5.3)', () => {
  it('builds an entity instance whose items satisfy the snapshot schema', () => {
    const items = [snapshotLine()]

    const parsedItems = availabilityReservationItemsSnapshotSchema.parse(items)
    expect(parsedItems).toEqual(items)

    const reservation = buildReservation(parsedItems)
    reservation.status = availabilityReservationStatusSchema.parse('active')

    expect(reservation.status).toBe('active')
    expect(reservation.items).toEqual(items)
    expect(reservation.wmsReservationIds).toEqual([])
    expect(reservation.expiresAt.toISOString()).toBe('2026-12-16T12:15:00.000Z')
    expect(reservation.orderId).toBeUndefined()
    expect(reservation.statusReason).toBeUndefined()
    expect(reservation.shortfall).toBeUndefined()
  })

  it('round-trips a backorder line whose held and backorder quantities make up the request', () => {
    const line = snapshotLine({ requested: 10.5, outcome: 'backorder', heldQuantity: 4.25, backorderQuantity: 6.25 })

    expect(availabilityReservationItemSnapshotSchema.parse(line)).toEqual(line)
  })

  it('allows a null catalogVariantId but rejects a negative quantity', () => {
    expect(
      availabilityReservationItemSnapshotSchema.safeParse(
        snapshotLine({ catalogVariantId: null, requested: 3, outcome: 'shortfall', heldQuantity: 0 }),
      ).success,
    ).toBe(true)
    expect(availabilityReservationItemSnapshotSchema.safeParse(snapshotLine({ requested: -1 })).success).toBe(false)
    expect(availabilityReservationItemSnapshotSchema.safeParse(snapshotLine({ heldQuantity: -0.5 })).success).toBe(false)
    expect(availabilityReservationItemSnapshotSchema.safeParse(snapshotLine({ backorderQuantity: -1 })).success).toBe(false)
  })

  it('rejects an outcome outside the five-member enum', () => {
    expect(
      availabilityReservationItemSnapshotSchema.safeParse({ ...snapshotLine(), outcome: 'reserved' }).success,
    ).toBe(false)
  })

  it('rejects an empty items array, because a hold always snapshots at least one line', () => {
    expect(availabilityReservationItemsSnapshotSchema.safeParse([]).success).toBe(false)
  })

  it('accepts only the checkout source type', () => {
    expect(availabilityReservationSourceTypeSchema.safeParse('checkout').success).toBe(true)
    expect(availabilityReservationSourceTypeSchema.safeParse('order').success).toBe(false)
  })

  it('accepts exactly the five statuses of the state machine, stock_lost included', () => {
    for (const status of ['active', 'committed', 'released', 'expired', 'stock_lost']) {
      expect(availabilityReservationStatusSchema.safeParse(status).success).toBe(true)
    }
    expect(availabilityReservationStatusSchema.parse('stock_lost')).toBe('stock_lost')
    expect(availabilityReservationStatusSchema.safeParse('cancelled').success).toBe(false)
  })

  it('round-trips a 4-place decimal quantity and rejects a 5-place one', () => {
    const line = snapshotLine({ requested: 1.2345, heldQuantity: 1.2345 })
    expect(availabilityReservationItemSnapshotSchema.parse(line)).toEqual(line)
    expect(availabilityReservationItemSnapshotSchema.safeParse(snapshotLine({ requested: 1.23456 })).success).toBe(false)
  })

  it('accepts 0.0001 and 2.5 and rejects 1.23456, 1e-7, negatives and non-finite values', () => {
    const positive = availabilityDecimalQuantitySchema()
    const nonNegative = availabilityDecimalQuantitySchema({ allowZero: true })

    for (const value of [0.0001, 2.5, 7]) {
      expect(positive.safeParse(value).success).toBe(true)
      expect(nonNegative.safeParse(value).success).toBe(true)
    }
    expect(nonNegative.safeParse(0).success).toBe(true)
    expect(positive.safeParse(0).success).toBe(false)
    for (const value of [1.23456, 1e-7, -1, -0.0001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(positive.safeParse(value).success).toBe(false)
      expect(nonNegative.safeParse(value).success).toBe(false)
    }
    expect(positive.safeParse('2.5').success).toBe(false)
  })

  it('stores warehouseIds as null (every warehouse) or as a list of warehouse ids', () => {
    const everyWarehouse = buildReservation([snapshotLine()])
    everyWarehouse.warehouseIds = null
    expect(everyWarehouse.warehouseIds).toBeNull()

    const narrowed = buildReservation([snapshotLine()])
    narrowed.warehouseIds = [WAREHOUSE_ID]
    expect(narrowed.warehouseIds).toEqual([WAREHOUSE_ID])
  })

  it('parses a shortfall line and stores it with the stock_lost status', () => {
    const shortfall = availabilityShortfallLineSchema.parse({
      catalogProductId: PRODUCT_ID,
      catalogVariantId: null,
      requested: 3.5,
      available: 1.25,
    })
    expect(shortfall).toEqual({ catalogProductId: PRODUCT_ID, catalogVariantId: null, requested: 3.5, available: 1.25 })
    expect(availabilityShortfallLineSchema.safeParse({ ...shortfall, available: -1 }).success).toBe(false)
    expect(availabilityShortfallLineSchema.safeParse({ ...shortfall, requested: 0 }).success).toBe(false)

    const reservation = buildReservation([snapshotLine({ outcome: 'held' })])
    reservation.status = 'stock_lost'
    reservation.statusReason = 'stock_lost_after_payment'
    reservation.shortfall = [shortfall]
    expect(reservation.shortfall).toEqual([shortfall])
  })
})
