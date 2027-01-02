/** @jest-environment node */

import { z } from 'zod'
import {
  asnCreatePublicSchema,
  asnCreateSchema,
  asnReceiveLineSchema,
  asnUpdateSchema,
  inventoryAdjustSchema,
  inventoryCycleCountSchema,
  inventoryMoveSchema,
  inventoryMoveExactSchema,
  inventoryMoveWriteSchema,
  inventoryAdjustExactSchema,
  inventoryAdjustWriteSchema,
  inventoryCycleCountExactSchema,
  inventoryCycleCountWriteSchema,
  inventoryReceiveWriteSchema,
  inventoryReservationCreateWriteSchema,
  inventoryReservationReleaseWriteSchema,
  inventoryReceiveSchema,
  productInventoryProfileCreateSchema,
  putawayTaskCompleteSchema,
  putawayTaskCreateFromBalanceSchema,
  putawayTaskCreateSchema,
  putawayTaskUpdateSchema,
  receivingLineCreateSchema,
  receivingLineUpdateSchema,
  scanPutawaySchema,
  scanReceiveSchema,
  scanResolveLocationSchema,
  scanResolveLotSchema,
  warehouseCreateSchema,
  warehouseLocationCreateSchema,
  warehouseUpdateSchema,
} from '../validators'

describe('wms validator rules', () => {
  const scoped = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
  }

  const stock = {
    ...scoped,
    warehouseId: '11111111-1111-4111-8111-111111111111',
    locationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    catalogVariantId: '22222222-2222-4222-8222-222222222222',
    reason: 'Stocktake',
    referenceType: 'manual',
    referenceId: '33333333-3333-4333-8333-333333333333',
    performedBy: '44444444-4444-4444-8444-444444444444',
  }

  it.each([null, undefined, '', '  ', false, true, [], [1], '0x10', '1e-500', '1.00001'].map((countedQuantity) => ({ countedQuantity })))(
    'rejects a count that cannot be represented as a stock quantity (%j)',
    ({ countedQuantity }) => {
      expect(inventoryCycleCountExactSchema.safeParse({ ...stock, countedQuantity }).success).toBe(false)
    },
  )

  it.each([0, '0', '0.0000'])('keeps an explicit zero count (%j)', (countedQuantity) => {
    expect(inventoryCycleCountSchema.parse({ ...stock, countedQuantity }).countedQuantity).toBe(0)
    expect(inventoryCycleCountWriteSchema.parse({ ...stock, countedQuantity }).countedQuantity).toBe(0)
  })

  it.each(['1.23456', 1e12])('retains the public finite number parsers for %s', (value) => {
    const quantity = Number(value)
    expect(warehouseLocationCreateSchema.parse({ ...stock, code: 'A', type: 'bin', capacityUnits: value }).capacityUnits).toBe(quantity)
    expect(productInventoryProfileCreateSchema.parse({
      ...stock, catalogProductId: stock.referenceId, defaultUom: 'pcs', defaultStrategy: 'fifo',
      safetyStock: value, reorderPoint: value,
    })).toMatchObject({ safetyStock: quantity, reorderPoint: quantity })
    expect(inventoryReceiveSchema.parse({ ...stock, quantity: value }).quantity).toBe(quantity)
    expect(inventoryAdjustSchema.parse({ ...stock, delta: value }).delta).toBe(quantity)
    expect(inventoryCycleCountSchema.parse({ ...stock, countedQuantity: value }).countedQuantity).toBe(quantity)
    expect(inventoryMoveSchema.parse({
      ...stock, fromLocationId: stock.locationId, toLocationId: stock.locationId.toUpperCase(), quantity: value,
    }).quantity).toBe(quantity)
  })

  it('uses the database scale consistently before stock mutations', () => {
    const quantity = '1.23455'
    expect(inventoryReceiveWriteSchema.parse({ ...stock, quantity }).quantity).toBe(1.2346)
    expect(inventoryAdjustWriteSchema.parse({ ...stock, delta: '-1.23455' }).delta).toBe(-1.2346)
    expect(inventoryCycleCountWriteSchema.parse({ ...stock, countedQuantity: quantity }).countedQuantity).toBe(1.2346)
    expect(inventoryReservationCreateWriteSchema.parse({
      ...stock, quantity, requiredQuantity: quantity, sourceType: 'manual', sourceId: stock.referenceId,
    })).toMatchObject({ quantity: 1.2346, requiredQuantity: 1.2346 })
    expect(inventoryReservationReleaseWriteSchema.parse({ ...stock, reservationId: stock.referenceId, quantity }).quantity).toBe(1.2346)
    const move = { ...stock, fromLocationId: stock.locationId, toLocationId: stock.locationId.toUpperCase(), quantity }
    expect(inventoryMoveWriteSchema.parse(move).quantity).toBe(1.2346)
    expect(inventoryMoveWriteSchema.safeParse({ ...move, requireDistinctLocations: true }).success).toBe(false)
    expect(inventoryMoveWriteSchema.parse({ ...move, quantity: '0.00005' }).quantity).toBe(0.0001)
    expect(inventoryMoveWriteSchema.parse({ ...move, quantity: '1.234549999999999999999' }).quantity).toBe(1.2345)
  })

  it.each([null, '', false, '0.00001', '999999999999.99999', 1e12])('rejects unsafe stock writes for %j', (value) => {
    expect(inventoryCycleCountWriteSchema.safeParse({ ...stock, countedQuantity: value }).success).toBe(false)
    expect(inventoryAdjustWriteSchema.safeParse({ ...stock, delta: value }).success).toBe(false)
    expect(inventoryReceiveWriteSchema.safeParse({ ...stock, quantity: value }).success).toBe(false)
  })

  it('normalizes empty serials without changing meaningful serial case', () => {
    const receive = (serialNumber: string) => inventoryReceiveSchema.parse({ ...stock, quantity: 1, serialNumber })
    expect(receive('   ').serialNumber).toBeUndefined()
    expect(receive(' Sn-A ').serialNumber).toBe('Sn-A')
  })

  it('rejects a self-transfer even with different UUID case and rejects sub-precision transfers', () => {
    const move = { ...stock, fromLocationId: stock.locationId, toLocationId: stock.referenceId, quantity: 0.0001 }
    expect(inventoryMoveExactSchema.safeParse(move).success).toBe(true)
    expect(inventoryMoveExactSchema.safeParse({ ...move, toLocationId: stock.locationId.toUpperCase() }).success).toBe(false)
    expect(inventoryMoveExactSchema.safeParse({ ...move, quantity: 0.00005 }).success).toBe(false)
    expect(inventoryAdjustExactSchema.safeParse({ ...stock, delta: '-0.00005' }).success).toBe(false)
  })

  it('rejects expiration tracking profiles unless FEFO is selected', () => {
    expect(() =>
      productInventoryProfileCreateSchema.parse({
        ...scoped,
        catalogProductId: '33333333-3333-4333-8333-333333333333',
        catalogVariantId: '44444444-4444-4444-8444-444444444444',
        defaultUom: 'pcs',
        trackExpiration: true,
        defaultStrategy: 'fifo',
      }),
    ).toThrow(/FEFO is required when expiration tracking is enabled/i)

    expect(
      productInventoryProfileCreateSchema.parse({
        ...scoped,
        catalogProductId: '33333333-3333-4333-8333-333333333333',
        catalogVariantId: '44444444-4444-4444-8444-444444444444',
        defaultUom: 'pcs',
        trackExpiration: true,
        defaultStrategy: 'fefo',
      }),
    ).toMatchObject({
      defaultStrategy: 'fefo',
      trackExpiration: true,
    })
  })

  it('rejects negative location capacities', () => {
    expect(() =>
      warehouseLocationCreateSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        code: 'BIN-A1',
        type: 'bin',
        capacityUnits: -1,
      }),
    ).toThrow(z.ZodError)

    expect(() =>
      warehouseLocationCreateSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        code: 'BIN-A1',
        type: 'bin',
        capacityWeight: -0.01,
      }),
    ).toThrow(z.ZodError)
  })

  it('rejects inactive warehouses marked as primary', () => {
    expect(() =>
      warehouseCreateSchema.parse({
        ...scoped,
        name: 'Inactive Primary',
        code: 'INACTIVE-PRIMARY',
        isPrimary: true,
        isActive: false,
      }),
    ).toThrow(/Inactive warehouses cannot be marked as primary/i)

    expect(() =>
      warehouseUpdateSchema.parse({
        id: '33333333-3333-4333-8333-333333333333',
        isPrimary: true,
        isActive: false,
      }),
    ).toThrow(/Inactive warehouses cannot be marked as primary/i)
  })

  it('rejects zero-quantity inventory adjustments', () => {
    expect(() =>
      inventoryAdjustSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        locationId: '66666666-6666-4666-8666-666666666666',
        catalogVariantId: '77777777-7777-4777-8777-777777777777',
        delta: 0,
        reason: 'No-op adjustment',
        referenceType: 'manual',
        referenceId: '88888888-8888-4888-8888-888888888888',
        performedBy: '99999999-9999-4999-8999-999999999999',
      }),
    ).toThrow(/non-zero/i)
  })

  it('requires warehouse and expectedAt for ASN create', () => {
    expect(() =>
      asnCreateSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
      }),
    ).toThrow(z.ZodError)

    expect(
      asnCreateSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        expectedAt: '2026-08-12T12:00:00.000Z',
        vendorId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        lines: [
          {
            catalogVariantId: '77777777-7777-4777-8777-777777777777',
            expectedQty: 10,
          },
        ],
      }),
    ).toMatchObject({
      warehouseId: '55555555-5555-4555-8555-555555555555',
      lines: [{ expectedQty: 10 }],
    })
  })

  it('public ASN create omits sourceKey so clients cannot spoof procurement linkage', () => {
    const parsed = asnCreatePublicSchema.parse({
      ...scoped,
      warehouseId: '55555555-5555-4555-8555-555555555555',
      expectedAt: '2026-08-12T12:00:00.000Z',
      sourceKey: 'procurement.goods_receipt:spoof',
    })
    expect(parsed).not.toHaveProperty('sourceKey')
    expect(
      asnCreateSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        expectedAt: '2026-08-12T12:00:00.000Z',
        sourceKey: 'procurement.goods_receipt:ok',
      }).sourceKey,
    ).toBe('procurement.goods_receipt:ok')
  })

  it('ASN create/update status may only be draft or in_transit', () => {
    expect(() =>
      asnCreateSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        expectedAt: '2026-08-12T12:00:00.000Z',
        status: 'received',
      }),
    ).toThrow(z.ZodError)

    expect(() =>
      asnUpdateSchema.parse({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'closed',
      }),
    ).toThrow(z.ZodError)

    expect(
      asnUpdateSchema.parse({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'in_transit',
      }),
    ).toMatchObject({ status: 'in_transit' })
  })

  it('requires positive expectedQty on receiving lines', () => {
    expect(() =>
      receivingLineCreateSchema.parse({
        ...scoped,
        asnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        catalogVariantId: '77777777-7777-4777-8777-777777777777',
        expectedQty: 0,
      }),
    ).toThrow(z.ZodError)
  })

  it('rejects lifecycle fields on receiving-line and putaway CRUD updates (422 before strip)', () => {
    // Schema still strips unknown keys if they reach parse — routes/commands MUST
    // call assert*LifecycleFieldsForbidden on the raw body first.
    expect(
      receivingLineUpdateSchema.parse({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        ...scoped,
        expectedQty: 8,
        receivedQty: 3,
        qcStatus: 'passed',
        rejectionReason: 'ignored',
      }),
    ).toMatchObject({ expectedQty: 8 })
    expect(
      receivingLineUpdateSchema.parse({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        expectedQty: 8,
        receivedQty: 3,
        qcStatus: 'passed',
      }),
    ).not.toHaveProperty('receivedQty')
    // asnId is not updatable via line CRUD (parent linkage is fixed at create).
    expect(
      receivingLineUpdateSchema.parse({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        asnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        expectedQty: 8,
      }),
    ).not.toHaveProperty('asnId')

    expect(
      putawayTaskUpdateSchema.parse({
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        priority: 2,
        status: 'done',
        assignedTo: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
    ).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      priority: 2,
    })
  })

  it('accepts ASN receive absolute target / idempotency key for retry safety', () => {
    const base = {
      ...scoped,
      asnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      lineId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      receivedQty: 4,
      performedBy: '99999999-9999-4999-8999-999999999999',
    }
    expect(
      asnReceiveLineSchema.parse({
        ...base,
        qcStatus: 'passed',
        targetStagingLocationId: '66666666-6666-4666-8666-666666666666',
        targetReceivedQty: 4,
        idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
    ).toMatchObject({
      targetReceivedQty: 4,
      idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    })
  })

  it('rejects ASN receive without targetReceivedQty for QC-pass and QC-fail', () => {
    const base = {
      ...scoped,
      asnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      lineId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      receivedQty: 4,
      performedBy: '99999999-9999-4999-8999-999999999999',
      targetStagingLocationId: '66666666-6666-4666-8666-666666666666',
      rejectionReason: 'Damaged carton',
    }
    for (const qcStatus of ['passed', 'failed'] as const) {
      const missingTarget = asnReceiveLineSchema.safeParse({ ...base, qcStatus })
      expect(missingTarget.success).toBe(false)
      if (!missingTarget.success) {
        expect(
          missingTarget.error.issues.some((issue) => issue.message === 'target_received_qty_required'),
        ).toBe(true)
      }
      const idempotencyOnly = asnReceiveLineSchema.safeParse({
        ...base,
        qcStatus,
        idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      })
      expect(idempotencyOnly.success).toBe(false)
    }
  })

  it('accepts ASN receive payloads with QC pass or fail', () => {
    const base = {
      ...scoped,
      asnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      lineId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      receivedQty: 4,
      performedBy: '99999999-9999-4999-8999-999999999999',
    }
    expect(
      asnReceiveLineSchema.parse({
        ...base,
        qcStatus: 'passed',
        targetStagingLocationId: '66666666-6666-4666-8666-666666666666',
        targetReceivedQty: 4,
      }),
    ).toMatchObject({ qcStatus: 'passed' })

    expect(
      asnReceiveLineSchema.parse({
        ...base,
        qcStatus: 'failed',
        targetReceivedQty: 4,
        rejectionReason: 'Damaged carton',
      }),
    ).toMatchObject({ qcStatus: 'failed', targetReceivedQty: 4 })
  })

  it('requires a rejection reason for QC-fail on ASN receive and scan receive', () => {
    const base = {
      ...scoped,
      asnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      lineId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      receivedQty: 4,
      targetReceivedQty: 4,
      performedBy: '99999999-9999-4999-8999-999999999999',
    }
    const schemas = [
      { schema: asnReceiveLineSchema, payload: base },
      { schema: scanReceiveSchema, payload: { ...base, locationCode: 'STG-A' } },
    ]
    for (const { schema, payload } of schemas) {
      for (const rejectionReason of [undefined, '', '   ']) {
        const result = schema.safeParse({ ...payload, qcStatus: 'failed', rejectionReason })
        expect(result.success).toBe(false)
        expect(result.error?.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ['rejectionReason'], message: 'rejection_reason_required' }),
          ]),
        )
      }
      expect(schema.safeParse({ ...payload, qcStatus: 'passed' }).success).toBe(true)
      expect(
        schema.safeParse({ ...payload, qcStatus: 'failed', rejectionReason: 'Damaged carton' }).success,
      ).toBe(true)
    }
  })

  it('allows null targetLocationId on putaway create (MVP)', () => {
    expect(
      putawayTaskCreateSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        sourceLocationId: '66666666-6666-4666-8666-666666666666',
        targetLocationId: null,
        catalogVariantId: '77777777-7777-4777-8777-777777777777',
        quantity: 5,
      }),
    ).toMatchObject({ targetLocationId: null, quantity: 5 })

    expect(() =>
      putawayTaskCreateFromBalanceSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        sourceLocationId: '66666666-6666-4666-8666-666666666666',
        catalogVariantId: '77777777-7777-4777-8777-777777777777',
        quantity: 5,
      }),
    ).toThrow(z.ZodError)

    expect(
      putawayTaskCompleteSchema.parse({
        ...scoped,
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        confirmedQuantity: 5,
        targetLocationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        performedBy: '99999999-9999-4999-8999-999999999999',
      }),
    ).toMatchObject({ confirmedQuantity: 5 })
  })

  it('accepts barcode scan resolve/receive/putaway payloads', () => {
    expect(
      scanResolveLocationSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        code: 'STG-A',
      }),
    ).toMatchObject({ code: 'STG-A' })

    expect(
      scanResolveLotSchema.parse({
        ...scoped,
        catalogVariantId: '77777777-7777-4777-8777-777777777777',
        lotNumber: 'LOT-1',
      }),
    ).toMatchObject({ lotNumber: 'LOT-1' })

    expect(
      scanReceiveSchema.parse({
        ...scoped,
        asnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        lineId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        locationCode: 'STG-A',
        receivedQty: 3,
        targetReceivedQty: 3,
        qcStatus: 'passed',
        performedBy: '99999999-9999-4999-8999-999999999999',
      }),
    ).toMatchObject({ locationCode: 'STG-A', receivedQty: 3, targetReceivedQty: 3 })

    // Receive requires absolute target for QC-pass and QC-fail (no prior+delta fill).
    const omitTarget = scanReceiveSchema.safeParse({
      ...scoped,
      asnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      lineId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      locationCode: 'STG-A',
      receivedQty: 3,
      qcStatus: 'passed',
      performedBy: '99999999-9999-4999-8999-999999999999',
    })
    expect(omitTarget.success).toBe(false)
    if (!omitTarget.success) {
      expect(
        omitTarget.error.issues.some((issue) => issue.message === 'target_received_qty_required'),
      ).toBe(true)
    }
    expect(
      scanReceiveSchema.safeParse({
        ...scoped,
        asnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        lineId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        locationCode: 'STG-A',
        receivedQty: 3,
        qcStatus: 'passed',
        idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        performedBy: '99999999-9999-4999-8999-999999999999',
      }).success,
    ).toBe(false)
    expect(
      scanReceiveSchema.safeParse({
        ...scoped,
        asnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        lineId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        locationCode: 'STG-A',
        receivedQty: 3,
        qcStatus: 'failed',
        rejectionReason: 'Damaged',
        performedBy: '99999999-9999-4999-8999-999999999999',
      }).success,
    ).toBe(false)

    expect(
      scanReceiveSchema.parse({
        ...scoped,
        asnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        lineId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        locationCode: 'STG-A',
        receivedQty: 3,
        targetReceivedQty: 3,
        qcStatus: 'failed',
        rejectionReason: 'Damaged',
        performedBy: '99999999-9999-4999-8999-999999999999',
      }),
    ).toMatchObject({ qcStatus: 'failed', targetReceivedQty: 3 })

    expect(
      scanPutawaySchema.parse({
        ...scoped,
        taskId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        targetLocationCode: 'BIN-1',
        confirmedQuantity: 2,
        performedBy: '99999999-9999-4999-8999-999999999999',
      }),
    ).toMatchObject({ targetLocationCode: 'BIN-1', confirmedQuantity: 2 })
  })

  it('defaults autoAdjust to true for cycle count payloads', () => {
    expect(
      inventoryCycleCountSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        locationId: '66666666-6666-4666-8666-666666666666',
        catalogVariantId: '77777777-7777-4777-8777-777777777777',
        countedQuantity: 10,
        reason: 'cycle_count',
        referenceId: '88888888-8888-4888-8888-888888888888',
        performedBy: '99999999-9999-4999-8999-999999999999',
      }),
    ).toMatchObject({ autoAdjust: true })

    expect(
      inventoryCycleCountSchema.parse({
        ...scoped,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        locationId: '66666666-6666-4666-8666-666666666666',
        catalogVariantId: '77777777-7777-4777-8777-777777777777',
        countedQuantity: 10,
        autoAdjust: false,
        reason: 'cycle_count',
        referenceId: '88888888-8888-4888-8888-888888888888',
        performedBy: '99999999-9999-4999-8999-999999999999',
      }),
    ).toMatchObject({ autoAdjust: false })
  })
})
