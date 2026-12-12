/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/wms/lib/salesOrderWarehouseAssignment', () => ({
  loadExplicitWarehouseIdForOrder: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/wms/events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InventoryBalance, InventoryReservation } from '@open-mercato/core/modules/wms/data/entities'
import { emitWmsEvent } from '@open-mercato/core/modules/wms/events'
import { loadExplicitWarehouseIdForOrder } from '@open-mercato/core/modules/wms/lib/salesOrderWarehouseAssignment'
import {
  isSalesOrderCancelled,
  releaseInventoryForCancelledOrder,
  reserveInventoryForConfirmedOrder,
} from '../salesOrderInventoryAutomation'

const findWithDecryptionMock = jest.mocked(findWithDecryption)
const loadExplicitWarehouseIdForOrderMock = jest.mocked(loadExplicitWarehouseIdForOrder)
const emitWmsEventMock = jest.mocked(emitWmsEvent)

describe('reserveInventoryForConfirmedOrder', () => {
  const execute = jest.fn(async () => ({ result: {} }))

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    loadExplicitWarehouseIdForOrderMock.mockReset()
    emitWmsEventMock.mockReset()
    execute.mockClear()
  })

  it('reserves only from the explicitly assigned warehouse when set', async () => {
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue('warehouse-assigned')
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) {
        return []
      }
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-assigned' },
          },
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '20',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-other' },
          },
        ]
      }
      return []
    })

    const queryEngine = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          items: [{ id: 'order-1', order_number: 'SO-1' }],
        })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'line-1',
              kind: 'product',
              product_variant_id: 'variant-1',
              quantity: '2',
              line_number: 1,
            },
          ],
        }),
    }

    const em = {
      fork: () => ({}),
      persist: jest.fn(),
      create: jest.fn((_, data) => data),
      flush: jest.fn().mockResolvedValue(undefined),
    }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }

    await reserveInventoryForConfirmedOrder(
      {
        orderId: 'order-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'commandBus') return { execute }
          if (name === 'queryEngine') return queryEngine
          if (name === 'featureTogglesService') return featureTogglesService
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    )

    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.reserve',
      expect.objectContaining({
        input: expect.objectContaining({
          warehouseId: 'warehouse-assigned',
          catalogVariantId: 'variant-1',
        }),
      }),
    )
  })

  it('does not treat staging-only stock as reservable warehouse availability', async () => {
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue(null)
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) return []
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
            location: { id: 'staging-1', type: 'staging' },
          },
        ]
      }
      return []
    })

    const queryEngine = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ items: [{ id: 'order-1', order_number: 'SO-STG' }] })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'line-1',
              kind: 'product',
              product_variant_id: 'variant-1',
              quantity: '4',
              line_number: 1,
            },
          ],
        }),
    }

    const em = { fork: () => ({}) }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }

    await reserveInventoryForConfirmedOrder(
      {
        orderId: 'order-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'commandBus') return { execute }
          if (name === 'queryEngine') return queryEngine
          if (name === 'featureTogglesService') return featureTogglesService
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    )

    expect(execute).not.toHaveBeenCalled()
    expect(emitWmsEventMock).toHaveBeenCalledWith(
      'wms.inventory.reservation_shortfall',
      expect.objectContaining({
        orderId: 'order-1',
        shortfalls: [
          expect.objectContaining({
            catalogVariantId: 'variant-1',
            shortfallQuantity: 4,
          }),
        ],
      }),
    )
  })

  it('reserves only stock on eligible lots and reports the rest as shortfall', async () => {
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue(null)
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) return []
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '5',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
            lot: { id: 'lot-available', status: 'available', expiresAt: null },
          },
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
            lot: { id: 'lot-hold', status: 'hold', expiresAt: null },
          },
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '8',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
            lot: { id: 'lot-expired', status: 'available', expiresAt: new Date('2000-01-01T00:00:00.000Z') },
          },
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '2',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
            lot: null,
          },
        ]
      }
      return []
    })

    const queryEngine = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ items: [{ id: 'order-1', order_number: 'SO-LOT' }] })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'line-1',
              kind: 'product',
              product_variant_id: 'variant-1',
              quantity: '15',
              line_number: 1,
            },
          ],
        }),
    }

    const em = { fork: () => ({}) }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }

    await reserveInventoryForConfirmedOrder(
      {
        orderId: 'order-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'commandBus') return { execute }
          if (name === 'queryEngine') return queryEngine
          if (name === 'featureTogglesService') return featureTogglesService
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    )

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.reserve',
      expect.objectContaining({
        input: expect.objectContaining({ warehouseId: 'warehouse-1', quantity: 7 }),
      }),
    )
    expect(emitWmsEventMock).toHaveBeenCalledWith(
      'wms.inventory.reservation_shortfall',
      expect.objectContaining({
        shortfalls: [
          expect.objectContaining({
            catalogVariantId: 'variant-1',
            reservedQuantity: 7,
            shortfallQuantity: 8,
          }),
        ],
      }),
    )
    const balanceCall = findWithDecryptionMock.mock.calls.find((call) => call[1] === InventoryBalance)
    expect(balanceCall?.[3]).toEqual(expect.objectContaining({ populate: expect.arrayContaining(['lot']) }))
  })

  it('continues reserving other variants and emits shortfall when one line lacks stock', async () => {
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue(null)
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) return []
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-ok',
            quantityOnHand: '10',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
          },
          {
            catalogVariantId: 'variant-short',
            quantityOnHand: '0',
            quantityReserved: '0',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
          },
        ]
      }
      return []
    })

    execute.mockImplementation(async (_commandId, payload) => {
      if (payload.input.catalogVariantId === 'variant-short') {
        throw new CrudHttpError(409, { error: 'insufficient_stock' })
      }
      return { result: { reservationId: 'res-1' } }
    })

    const queryEngine = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ items: [{ id: 'order-1', order_number: 'SO-2' }] })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'line-1',
              kind: 'product',
              product_variant_id: 'variant-ok',
              quantity: '2',
              line_number: 1,
            },
            {
              id: 'line-2',
              kind: 'product',
              product_variant_id: 'variant-short',
              quantity: '5',
              line_number: 2,
            },
          ],
        }),
    }

    const em = { fork: () => ({}) }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }

    await reserveInventoryForConfirmedOrder(
      {
        orderId: 'order-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'commandBus') return { execute }
          if (name === 'queryEngine') return queryEngine
          if (name === 'featureTogglesService') return featureTogglesService
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    )

    expect(execute).toHaveBeenCalledTimes(1)
    expect(emitWmsEventMock).toHaveBeenCalledWith(
      'wms.inventory.reservation_shortfall',
      expect.objectContaining({
        orderId: 'order-1',
        shortfalls: expect.arrayContaining([
          expect.objectContaining({ catalogVariantId: 'variant-short', shortfallQuantity: 5 }),
        ]),
      }),
    )
  })
})

describe('cancelled sales orders (issue #4521)', () => {
  const execute = jest.fn(async () => ({ result: {} }))

  function buildCtx(status: string | null) {
    const queryEngine = {
      query: jest.fn().mockResolvedValue({
        items: [{ id: 'order-1', order_number: 'SO-9', status }],
      }),
    }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }
    return {
      queryEngine,
      ctx: {
        resolve: (name: string) => {
          if (name === 'em') return { fork: () => ({}) }
          if (name === 'commandBus') return { execute }
          if (name === 'queryEngine') return queryEngine
          if (name === 'featureTogglesService') return featureTogglesService
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    }
  }

  const payload = { orderId: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  beforeEach(() => {
    execute.mockClear()
  })

  it.each(['canceled', 'cancelled', ' canceled '])('reports a %p order as cancelled', async (status) => {
    const { ctx } = buildCtx(status)
    await expect(isSalesOrderCancelled(payload, ctx)).resolves.toBe(true)
  })

  it.each(['confirmed', 'draft', null])('does not report a %p order as cancelled', async (status) => {
    const { ctx } = buildCtx(status)
    await expect(isSalesOrderCancelled(payload, ctx)).resolves.toBe(false)
  })

  it('reads the order status through the query engine', async () => {
    const { ctx, queryEngine } = buildCtx('canceled')
    await isSalesOrderCancelled(payload, ctx)
    expect(queryEngine.query).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        fields: expect.arrayContaining(['status']),
      }),
    )
  })

  it('never reserves stock for a cancelled order', async () => {
    const { ctx, queryEngine } = buildCtx('canceled')
    await reserveInventoryForConfirmedOrder(payload, ctx)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('releaseInventoryForCancelledOrder', () => {
  const execute = jest.fn(async () => ({ result: {} }))
  const featureTogglesService = {
    getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
    invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
  }
  const payload = { orderId: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  function buildCtx(orderRows: Array<{ id: string; status: string | null }>) {
    const queryEngine = { query: jest.fn().mockResolvedValue({ items: orderRows }) }
    const ctx = {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => ({}) }
        if (name === 'commandBus') return { execute }
        if (name === 'queryEngine') return queryEngine
        if (name === 'featureTogglesService') return featureTogglesService
        throw new Error(`Unexpected resolve: ${name}`)
      },
    }
    return { ctx, queryEngine }
  }

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    execute.mockReset()
    emitWmsEventMock.mockReset()
  })

  it('continues releasing remaining reservations when one was already released', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'reservation-already-released' } as InventoryReservation,
      { id: 'reservation-still-active' } as InventoryReservation,
    ])
    execute
      .mockRejectedValueOnce(new CrudHttpError(409, { error: 'invalid_reservation_state' }))
      .mockResolvedValueOnce({ result: {} })
    const { ctx } = buildCtx([{ id: 'order-1', status: 'canceled' }])

    await expect(releaseInventoryForCancelledOrder(payload, ctx)).resolves.toBeUndefined()

    expect(execute).toHaveBeenCalledTimes(2)
    expect(emitWmsEventMock).not.toHaveBeenCalled()
    expect(execute).toHaveBeenLastCalledWith(
      'wms.inventory.release',
      expect.objectContaining({
        input: expect.objectContaining({ reservationId: 'reservation-still-active' }),
      }),
    )
  })

  it('skips a stale cancellation for an order that is live again', async () => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-active' } as InventoryReservation])
    const { ctx, queryEngine } = buildCtx([{ id: 'order-1', status: 'confirmed' }])

    await expect(releaseInventoryForCancelledOrder(payload, ctx)).resolves.toBeUndefined()

    expect(queryEngine.query).toHaveBeenCalledWith(
      'sales:sales_order',
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        filters: { id: { $eq: 'order-1' } },
      }),
    )
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('still releases when the order row no longer exists', async () => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-active' } as InventoryReservation])
    const { ctx } = buildCtx([])

    await expect(releaseInventoryForCancelledOrder(payload, ctx)).resolves.toBeUndefined()

    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.release',
      expect.objectContaining({
        input: expect.objectContaining({ reservationId: 'reservation-active' }),
      }),
    )
  })
})
