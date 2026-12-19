/** @jest-environment node */

import {
  buildCycleCountIdempotencyKey,
  buildMovementIdempotencyKey,
  buildReservationIdempotencyKey,
} from '../inventoryIdempotency'

describe('inventoryIdempotency', () => {
  it('builds stable movement keys for identical operation signatures', () => {
    const input = {
      referenceType: 'manual' as const,
      referenceId: '88888888-8888-4888-8888-888888888888',
      type: 'adjust' as const,
      warehouseId: '55555555-5555-4555-8555-555555555555',
      locationFromId: null,
      locationToId: '66666666-6666-4666-8666-666666666666',
      catalogVariantId: '77777777-7777-4777-8777-777777777777',
      lotId: null,
      serialNumber: null,
      quantity: -2,
    }
    expect(buildMovementIdempotencyKey(input)).toBe(buildMovementIdempotencyKey(input))
  })

  it('differentiates movement keys when quantity changes', () => {
    const base = {
      referenceType: 'manual' as const,
      referenceId: '88888888-8888-4888-8888-888888888888',
      type: 'adjust' as const,
      warehouseId: '55555555-5555-4555-8555-555555555555',
      locationToId: '66666666-6666-4666-8666-666666666666',
      catalogVariantId: '77777777-7777-4777-8777-777777777777',
      lotId: null,
      serialNumber: null,
      quantity: 1,
    }
    expect(buildMovementIdempotencyKey(base)).not.toBe(
      buildMovementIdempotencyKey({ ...base, quantity: 2 }),
    )
  })

  it('builds reservation keys from source and variant context', () => {
    const key = buildReservationIdempotencyKey({
      sourceType: 'order',
      sourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      catalogVariantId: '77777777-7777-4777-8777-777777777777',
      warehouseId: '55555555-5555-4555-8555-555555555555',
      quantity: 5,
    })
    expect(key).toContain('reservation|order|')
    expect(key).toContain('|5')
  })

  it('keys a cycle count on the request, including the counted quantity, apart from legacy movement keys', () => {
    const count = {
      referenceId: '88888888-8888-4888-8888-888888888888',
      warehouseId: '55555555-5555-4555-8555-555555555555',
      locationId: '66666666-6666-4666-8666-666666666666',
      catalogVariantId: '77777777-7777-4777-8777-777777777777',
      serialNumber: 'SN-1',
      countedQuantity: 8,
    }
    const key = buildCycleCountIdempotencyKey(count)
    expect(key).toBe(
      'cycle_count|88888888-8888-4888-8888-888888888888|55555555-5555-4555-8555-555555555555|66666666-6666-4666-8666-666666666666|77777777-7777-4777-8777-777777777777||SN-1|8',
    )
    expect(buildCycleCountIdempotencyKey({ ...count, referenceId: count.referenceId.toUpperCase() })).toBe(key)
    expect(buildCycleCountIdempotencyKey({ ...count, countedQuantity: 11 })).not.toBe(key)
    expect(buildCycleCountIdempotencyKey({ ...count, serialNumber: 'sn-1' })).not.toBe(key)
    expect(
      buildMovementIdempotencyKey({
        referenceType: 'manual',
        referenceId: count.referenceId,
        type: 'cycle_count',
        warehouseId: count.warehouseId,
        locationToId: count.locationId,
        catalogVariantId: count.catalogVariantId,
        serialNumber: count.serialNumber,
        quantity: 8,
      }),
    ).not.toBe(key)
  })
})

it('distinguishes an equal order top-up from the retry of an existing reservation', () => {
  const request = { sourceType: 'order' as const, sourceId: 'order', catalogVariantId: 'variant', warehouseId: 'warehouse', quantity: 2 }
  const first = buildReservationIdempotencyKey({ ...request, priorReservationCount: 0 })
  const next = buildReservationIdempotencyKey({ ...request, priorReservationCount: 1 })
  expect(next).not.toEqual(first)
  expect(buildReservationIdempotencyKey({ ...request, priorReservationCount: 1 })).toEqual(next)
})
