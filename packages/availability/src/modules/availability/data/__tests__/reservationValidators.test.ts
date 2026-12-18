import {
  AVAILABILITY_RESERVATION_DUPLICATE_LINE_MESSAGE_KEY,
  availabilityCommitInputSchema,
  availabilityReleaseInputSchema,
  availabilityReserveInputSchema,
} from '../validators'

const scope = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
}
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const VARIANT_ID = '44444444-4444-4444-8444-444444444444'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'

function reserveInput(overrides: Record<string, unknown> = {}) {
  return {
    ...scope,
    items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2 }],
    sourceType: 'checkout',
    sourceId: 'session-1',
    idempotencyKey: 'key-1',
    ...overrides,
  }
}

describe('availabilityReserveInputSchema', () => {
  it('defaults ttlSeconds to 900 and accepts null or omitted warehouseIds and storeId', () => {
    const parsed = availabilityReserveInputSchema.parse(reserveInput())
    expect(parsed.ttlSeconds).toBe(900)
    expect(parsed.warehouseIds).toBeUndefined()
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ warehouseIds: null, storeId: null })).success).toBe(true)
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ warehouseIds: [WAREHOUSE_ID], storeId: WAREHOUSE_ID })).success).toBe(true)
  })

  it('accepts decimal quantities with up to 4 places and rejects more, zero and negatives', () => {
    const withQuantity = (quantity: number) =>
      availabilityReserveInputSchema.safeParse(reserveInput({ items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity }] })).success
    expect(withQuantity(1.2345)).toBe(true)
    expect(withQuantity(1.23456)).toBe(false)
    expect(withQuantity(0)).toBe(false)
    expect(withQuantity(-1)).toBe(false)
  })

  it('rejects an empty items array and an empty warehouseIds array', () => {
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ items: [] })).success).toBe(false)
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ warehouseIds: [] })).success).toBe(false)
  })

  it('rejects a duplicate (product, variant) pair with the duplicateLine key', () => {
    const result = availabilityReserveInputSchema.safeParse(
      reserveInput({
        items: [
          { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1 },
          { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2 },
        ],
      }),
    )
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues[0].message).toBe(AVAILABILITY_RESERVATION_DUPLICATE_LINE_MESSAGE_KEY)
      expect(result.error.issues[0].path).toEqual(['items', 1, 'catalogVariantId'])
    }
  })

  it('treats a missing and a null variant as the same line', () => {
    const result = availabilityReserveInputSchema.safeParse(
      reserveInput({
        items: [
          { catalogProductId: PRODUCT_ID, quantity: 1 },
          { catalogProductId: PRODUCT_ID, catalogVariantId: null, quantity: 2 },
        ],
      }),
    )
    expect(result.success).toBe(false)
  })

  it('bounds ttlSeconds to integers from 60 to 3600 and sourceType to checkout', () => {
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ ttlSeconds: 59 })).success).toBe(false)
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ ttlSeconds: 3601 })).success).toBe(false)
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ ttlSeconds: 60.5 })).success).toBe(false)
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ ttlSeconds: 3600 })).success).toBe(true)
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ sourceType: 'order' })).success).toBe(false)
  })

  it('trims and bounds sourceId and idempotencyKey', () => {
    expect(availabilityReserveInputSchema.parse(reserveInput({ idempotencyKey: '  key-2  ' })).idempotencyKey).toBe('key-2')
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ idempotencyKey: '   ' })).success).toBe(false)
    expect(availabilityReserveInputSchema.safeParse(reserveInput({ sourceId: 'x'.repeat(201) })).success).toBe(false)
  })
})

describe('availabilityReleaseInputSchema', () => {
  it('requires a non-empty reason of at most 120 characters', () => {
    expect(availabilityReleaseInputSchema.safeParse({ ...scope, idempotencyKey: 'key-1', reason: 'quote' }).success).toBe(true)
    expect(availabilityReleaseInputSchema.safeParse({ ...scope, idempotencyKey: 'key-1', reason: '  ' }).success).toBe(false)
    expect(availabilityReleaseInputSchema.safeParse({ ...scope, idempotencyKey: 'key-1', reason: 'r'.repeat(121) }).success).toBe(false)
  })
})

describe('availabilityCommitInputSchema', () => {
  const ORDER_ID = '66666666-6666-4666-8666-666666666666'

  it('accepts a scoped key and order id and trims the key', () => {
    const parsed = availabilityCommitInputSchema.parse({ ...scope, idempotencyKey: '  key-1  ', orderId: ORDER_ID })
    expect(parsed).toEqual({ ...scope, idempotencyKey: 'key-1', orderId: ORDER_ID })
  })

  it('lowercases the order id so a replay matches the stored order_id', () => {
    const parsed = availabilityCommitInputSchema.parse({ ...scope, idempotencyKey: 'key-1', orderId: 'ABCDEF01-2345-4678-89AB-CDEF01234567' })
    expect(parsed.orderId).toBe('abcdef01-2345-4678-89ab-cdef01234567')
  })

  it('rejects a missing or non-uuid order id, an empty or over-long key and a missing scope', () => {
    expect(availabilityCommitInputSchema.safeParse({ ...scope, idempotencyKey: 'key-1' }).success).toBe(false)
    expect(availabilityCommitInputSchema.safeParse({ ...scope, idempotencyKey: 'key-1', orderId: 'order-1' }).success).toBe(false)
    expect(availabilityCommitInputSchema.safeParse({ ...scope, idempotencyKey: '   ', orderId: ORDER_ID }).success).toBe(false)
    expect(availabilityCommitInputSchema.safeParse({ ...scope, idempotencyKey: 'k'.repeat(201), orderId: ORDER_ID }).success).toBe(false)
    expect(availabilityCommitInputSchema.safeParse({ idempotencyKey: 'key-1', orderId: ORDER_ID }).success).toBe(false)
  })
})
