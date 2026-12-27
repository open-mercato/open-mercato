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

  const reservation = {
    sourceType: 'order' as const,
    sourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    catalogVariantId: '77777777-7777-4777-8777-777777777777',
    warehouseId: '55555555-5555-4555-8555-555555555555',
    quantity: 5,
  }

  it('preserves the original key for untargeted reservations', () => {
    const key = 'reservation|order|aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa|77777777-7777-4777-8777-777777777777|55555555-5555-4555-8555-555555555555|5'
    expect(buildReservationIdempotencyKey(reservation)).toBe(key)
    expect(buildReservationIdempotencyKey({ ...reservation, lotId: null, serialNumber: ' ' })).toBe(key)
  })

  it('keeps lot and serial identities distinct and produces stable retry keys', () => {
    const lotId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const targeted = { ...reservation, lotId, serialNumber: 'unit|1' }
    const inputs = [
      reservation,
      { ...reservation, lotId },
      { ...reservation, serialNumber: lotId },
      targeted,
      { ...targeted, lotId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      { ...targeted, serialNumber: 'unit|2' },
      { ...targeted, quantity: 2 },
    ]

    expect(new Set(inputs.map(buildReservationIdempotencyKey)).size).toBe(inputs.length)
    expect(buildReservationIdempotencyKey({ ...targeted, lotId: lotId.toUpperCase() })).toBe(
      buildReservationIdempotencyKey(targeted),
    )
  })

  it('gives each checkout hold its own key for an identical allocation of the same source', () => {
    const checkout = { ...reservation, sourceType: 'checkout' as const }
    const firstHold = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
    const secondHold = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2'
    const firstKey = buildReservationIdempotencyKey({ ...checkout, holdId: firstHold })

    expect(firstKey).toBe(`${buildReservationIdempotencyKey(checkout)}|hold:${firstHold}`)
    expect(buildReservationIdempotencyKey({ ...checkout, holdId: firstHold })).toBe(firstKey)
    expect(buildReservationIdempotencyKey({ ...checkout, holdId: secondHold })).not.toBe(firstKey)
    expect(buildReservationIdempotencyKey({ ...checkout, holdId: null })).toBe(buildReservationIdempotencyKey(checkout))
    expect(buildReservationIdempotencyKey({ ...checkout, holdId: firstHold, lotId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }))
      .toBe(`${firstKey}|target:${JSON.stringify(['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ''])}`)
  })

  it('differentiates reservation keys when the source already has a different number of reservations', () => {
    const base = {
      sourceType: 'order' as const,
      sourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      catalogVariantId: '77777777-7777-4777-8777-777777777777',
      warehouseId: '55555555-5555-4555-8555-555555555555',
      quantity: 2,
    }
    const firstRequest = buildReservationIdempotencyKey({ ...base, priorReservationCount: 0 })
    const topUp = buildReservationIdempotencyKey({ ...base, priorReservationCount: 1 })
    expect(topUp).not.toBe(firstRequest)
    expect(buildReservationIdempotencyKey({ ...base, priorReservationCount: 1 })).toBe(topUp)
  })

  it('keeps the reservation key unchanged when no prior reservation count is given', () => {
    const key = buildReservationIdempotencyKey({
      sourceType: 'manual',
      sourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      catalogVariantId: '77777777-7777-4777-8777-777777777777',
      warehouseId: '55555555-5555-4555-8555-555555555555',
      quantity: 5,
    })
    expect(key).toBe(
      'reservation|manual|aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa|77777777-7777-4777-8777-777777777777|55555555-5555-4555-8555-555555555555|5',
    )
  })

  it('keeps checkout hold identity when a source also carries its prior reservation count', () => {
    const checkout = { ...reservation, sourceType: 'checkout' as const, priorReservationCount: 1 }
    const holdId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
    const key = buildReservationIdempotencyKey({ ...checkout, holdId })

    expect(key).toBe(`${buildReservationIdempotencyKey(checkout)}|hold:${holdId}`)
    expect(buildReservationIdempotencyKey({ ...checkout, holdId, priorReservationCount: 2 })).not.toBe(key)
    expect(buildReservationIdempotencyKey({ ...checkout, holdId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2' })).not.toBe(key)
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
