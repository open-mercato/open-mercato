/** @jest-environment node */

import { forkWithLockTransaction, type OrderHoldLockJournal } from './support/orderHoldLockEm'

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
  reconcileInventoryForUpdatedOrder,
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
          items: [{ id: 'order-1', order_number: 'SO-1', status: 'confirmed' }],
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
        .mockResolvedValueOnce({ items: [{ id: 'order-1', order_number: 'SO-STG', status: 'confirmed' }] })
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
        .mockResolvedValueOnce({ items: [{ id: 'order-1', order_number: 'SO-2', status: 'confirmed' }] })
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

  it('pages through more than 1000 order lines so demand beyond the first page is not dropped', async () => {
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
          },
        ]
      }
      return []
    })

    const fillerLines = Array.from({ length: 1000 }, (_, index) => ({
      id: `filler-${index}`,
      kind: 'product',
      product_variant_id: 'variant-filler',
      quantity: '0',
      line_number: index + 1,
    }))

    const queryEngine = {
      query: jest
        .fn()
        .mockResolvedValueOnce({
          items: [{ id: 'order-1', order_number: 'SO-PAGE', status: 'confirmed' }],
        })
        .mockResolvedValueOnce({ items: fillerLines })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'line-1001',
              kind: 'product',
              product_variant_id: 'variant-1',
              quantity: '3',
              line_number: 1001,
            },
          ],
        }),
    }

    const em = { fork: () => forkWithLockTransaction() }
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

    expect(queryEngine.query).toHaveBeenCalledTimes(3)
    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.reserve',
      expect.objectContaining({ input: expect.objectContaining({ catalogVariantId: 'variant-1', quantity: 3 }) }),
    )
  })

  it.each([
    { label: 'one active reservation', statuses: ['active'], expectedCount: 1 },
    { label: 'a released and an active reservation', statuses: ['released', 'active'], expectedCount: 2 },
  ])('passes the order reservation count for a same-size top-up after $label', async ({ statuses, expectedCount }) => {
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue(null)
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) {
        return statuses.map((status) => ({ catalogVariantId: 'variant-1', quantity: '2', status }))
      }
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '4',
            quantityReserved: '2',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
          },
        ]
      }
      return []
    })
    const queryEngine = {
      query: jest
        .fn()
        .mockResolvedValueOnce({ items: [{ id: 'order-1', order_number: 'SO-3', status: 'confirmed' }] })
        .mockResolvedValueOnce({
          items: [{ id: 'line-1', kind: 'product', product_variant_id: 'variant-1', quantity: '4', line_number: 1 }],
        }),
    }
    const em = { fork: () => forkWithLockTransaction() }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }

    await reserveInventoryForConfirmedOrder(
      { orderId: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1' },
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
        input: expect.objectContaining({
          warehouseId: 'warehouse-1',
          catalogVariantId: 'variant-1',
          quantity: 2,
          priorReservationCount: expectedCount,
          requiredQuantity: 4,
        }),
      }),
    )
    expect(emitWmsEventMock).not.toHaveBeenCalledWith('wms.inventory.reservation_shortfall', expect.anything())
  })
})

describe('cancelled sales orders (issue #4521)', () => {
  const execute = jest.fn(async () => ({ result: {} }))

  function buildCtx(status: string | null, fulfillmentStatus: string | null = null) {
    const queryEngine = {
      query: jest.fn().mockResolvedValue({
        items: [{ id: 'order-1', order_number: 'SO-9', status, fulfillment_status: fulfillmentStatus }],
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

  it.each(['canceled', 'cancelled', ' cancelled '])(
    'reports a confirmed order with fulfillment status %p as cancelled',
    async (fulfillmentStatus) => {
      const { ctx } = buildCtx('confirmed', fulfillmentStatus)
      await expect(isSalesOrderCancelled(payload, ctx)).resolves.toBe(true)
    },
  )

  it('reads both order statuses through the query engine', async () => {
    const { ctx, queryEngine } = buildCtx('canceled')
    await isSalesOrderCancelled(payload, ctx)
    expect(queryEngine.query).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        fields: expect.arrayContaining(['status', 'fulfillment_status']),
      }),
    )
  })

  it('never reserves stock for a cancelled order', async () => {
    const { ctx, queryEngine } = buildCtx('canceled')
    await reserveInventoryForConfirmedOrder(payload, ctx)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it.each(['on_hold', 'draft', 'pending'])('never reserves stock for a non-confirmed %p order', async (status) => {
    const { ctx, queryEngine } = buildCtx(status)
    await reserveInventoryForConfirmedOrder(payload, ctx)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it('never reserves stock for a confirmed order that is already fulfilled', async () => {
    const queryEngine = {
      query: jest.fn().mockResolvedValue({
        items: [{ id: 'order-1', order_number: 'SO-9', status: 'confirmed', fulfillment_status: 'fulfilled' }],
      }),
    }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }
    await reserveInventoryForConfirmedOrder(payload, {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => ({}) }
        if (name === 'commandBus') return { execute }
        if (name === 'queryEngine') return queryEngine
        if (name === 'featureTogglesService') return featureTogglesService
        throw new Error(`Unexpected resolve: ${name}`)
      },
    })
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

  it.each([
    { status: 'confirmed', fulfillment_status: 'open' },
    { status: 'in_progress', fulfillment_status: 'open' },
    { status: 'on_hold', fulfillment_status: 'open' },
    { status: 'draft', fulfillment_status: 'open' },
    { status: 'confirmed', fulfillment_status: 'fulfilled' },
  ])('does not release active reservations when a revived live order has status=$status fulfillment_status=$fulfillment_status', async (row) => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-active' } as InventoryReservation])
    const { ctx } = buildCtx([{ id: 'order-1', ...row }])

    await expect(releaseInventoryForCancelledOrder(payload, ctx)).resolves.toBeUndefined()

    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'canceled'])('releases active reservations when fulfillment_status is %p', async (fulfillmentStatus) => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-active' } as InventoryReservation])
    const { ctx } = buildCtx([{ id: 'order-1', status: 'confirmed', fulfillment_status: fulfillmentStatus }])

    await expect(releaseInventoryForCancelledOrder(payload, ctx)).resolves.toBeUndefined()

    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.release',
      expect.objectContaining({
        input: expect.objectContaining({ reservationId: 'reservation-active' }),
      }),
    )
  })
})

describe('reconcileInventoryForUpdatedOrder', () => {
  type ReservationFixture = {
    id: string
    catalogVariantId: string
    quantity: string
    status: string
    metadata?: Record<string, unknown>
  }
  type CommandCall = {
    input: {
      tenantId?: string
      organizationId?: string
      reservationId?: string
      catalogVariantId?: string
      quantity?: number
      rejectIfAllocated?: boolean
    }
  }

  const execute = jest.fn<Promise<{ result: object }>, [string, CommandCall]>()
  let reservations: ReservationFixture[] = []

  function buildCtx(order: { status: string }, lines: Array<{ variantId: string; quantity: string }>) {
    const journal: OrderHoldLockJournal = []
    const queryEngine = {
      query: jest.fn(async (_entity: string, options: { fields: string[] }) => {
        if (options.fields.includes('order_number')) {
          return { items: [{ id: 'order-1', order_number: 'SO-1', status: order.status }] }
        }
        return {
          items: lines.map((line, index) => ({
            id: `line-${index + 1}`,
            kind: 'product',
            product_variant_id: line.variantId,
            quantity: line.quantity,
            line_number: index + 1,
          })),
        }
      }),
    }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }
    return {
      queryEngine,
      journal,
      ctx: {
        resolve: (name: string) => {
          if (name === 'em') return { fork: () => forkWithLockTransaction(journal) }
          if (name === 'commandBus') return { execute }
          if (name === 'queryEngine') return queryEngine
          if (name === 'featureTogglesService') return featureTogglesService
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    }
  }

  const payload = { documentKind: 'order', documentId: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  // Mirrors the release command's own behavior: a bare release marks the
  // reservation released, a `quantity` trims it in place and keeps it active.
  function defaultReleaseImplementation() {
    return async (commandId: string, call: CommandCall) => {
      if (commandId === 'wms.inventory.release') {
        const reservation = reservations.find((item) => item.id === call.input.reservationId)
        if (reservation) {
          if (typeof call.input.quantity === 'number') {
            reservation.quantity = String(Number(reservation.quantity) - call.input.quantity)
          } else {
            reservation.status = 'released'
          }
        }
      }
      return { result: {} }
    }
  }

  beforeEach(() => {
    reservations = []
    findWithDecryptionMock.mockReset()
    loadExplicitWarehouseIdForOrderMock.mockReset()
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue(null)
    emitWmsEventMock.mockReset()
    execute.mockReset()
    execute.mockImplementation(defaultReleaseImplementation())
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) {
        return reservations.filter((item) => item.status === 'active') as unknown as InventoryReservation[]
      }
      if (entity === InventoryBalance) {
        return ['variant-1', 'variant-2'].map((catalogVariantId) => ({
          catalogVariantId,
          quantityOnHand: '20',
          quantityReserved: '0',
          quantityAllocated: '0',
          warehouse: { id: 'warehouse-1' },
        })) as unknown as InventoryBalance[]
      }
      return []
    })
  })

  it('trims only the excess off a reservation in place, instead of releasing it and re-reserving', async () => {
    reservations = [{ id: 'reservation-10', catalogVariantId: 'variant-1', quantity: '10', status: 'active' }]
    const { ctx, journal } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '2' }])

    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(journal).toEqual(['begin', 'lock:wms_sales_order_hold_lifecycle:order-1', 'commit'])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.release',
      expect.objectContaining({
        input: expect.objectContaining({
          reservationId: 'reservation-10',
          quantity: 8,
          metadata: expect.objectContaining({ idempotencyKey: 'order-trim:reservation-10:10:8' }),
          rejectIfAllocated: true,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      }),
    )
  })

  it('releases the smaller reservation in full and trims only the rest off the larger one', async () => {
    reservations = [
      { id: 'reservation-2', catalogVariantId: 'variant-1', quantity: '2', status: 'active' },
      { id: 'reservation-8', catalogVariantId: 'variant-1', quantity: '8', status: 'active' },
    ]
    const { ctx } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '4' }])

    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(
      execute.mock.calls.map(([commandId, call]) => [commandId, call.input.reservationId, call.input.quantity]),
    ).toEqual([
      ['wms.inventory.release', 'reservation-2', undefined],
      ['wms.inventory.release', 'reservation-8', 4],
    ])
  })

  it('stops trimming as soon as a release hits an unexpected error, leaving the rest untouched', async () => {
    reservations = [
      { id: 'reservation-8', catalogVariantId: 'variant-1', quantity: '8', status: 'active' },
      { id: 'reservation-2', catalogVariantId: 'variant-1', quantity: '2', status: 'active' },
    ]
    const releaseFailure = new Error('connection lost')
    execute.mockImplementation(async () => {
      throw releaseFailure
    })
    const { ctx } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '4' }])

    await expect(reconcileInventoryForUpdatedOrder(payload, ctx)).rejects.toBe(releaseFailure)

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.release',
      expect.objectContaining({ input: expect.objectContaining({ reservationId: 'reservation-8', quantity: 6 }) }),
    )
    expect(reservations.find((item) => item.id === 'reservation-8')?.quantity).toBe('8')
  })

  it('finishes the trim on a retry after a transient failure left it only partially done', async () => {
    reservations = [
      { id: 'reservation-8', catalogVariantId: 'variant-1', quantity: '8', status: 'active' },
      { id: 'reservation-2', catalogVariantId: 'variant-1', quantity: '2', status: 'active' },
    ]
    const defaultImplementation = defaultReleaseImplementation()
    let shouldFailNext = true
    execute.mockImplementation(async (commandId, call) => {
      if (shouldFailNext && call.input.reservationId === 'reservation-8') {
        shouldFailNext = false
        throw new Error('connection lost')
      }
      return defaultImplementation(commandId, call)
    })
    const { ctx } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '4' }])

    await expect(reconcileInventoryForUpdatedOrder(payload, ctx)).rejects.toThrow('connection lost')
    expect(reservations.find((item) => item.id === 'reservation-8')?.quantity).toBe('8')
    expect(reservations.find((item) => item.id === 'reservation-2')?.quantity).toBe('2')

    // The event bus retries the handler from a fresh read; the retry sees
    // the same unresolved excess and finishes the trim without double-
    // counting what (nothing, in this case) a prior partial attempt did.
    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(reservations.find((item) => item.id === 'reservation-8')?.quantity).toBe('2')
    expect(reservations.find((item) => item.id === 'reservation-2')?.status).toBe('active')
    expect(reservations.find((item) => item.id === 'reservation-2')?.quantity).toBe('2')
  })

  it('keeps going when a release hits an invalid reservation state or a balance integrity violation', async () => {
    reservations = [
      { id: 'reservation-8', catalogVariantId: 'variant-1', quantity: '8', status: 'active' },
      { id: 'reservation-2', catalogVariantId: 'variant-1', quantity: '2', status: 'active' },
    ]
    execute.mockImplementation(async (_commandId, call) => {
      const error = call.input.reservationId === 'reservation-8' ? 'balance_integrity_violation' : 'invalid_reservation_state'
      throw new CrudHttpError(409, { error })
    })
    const { ctx } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '4' }])

    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(execute.mock.calls.map(([, call]) => call.input.reservationId)).toEqual(['reservation-8', 'reservation-2'])
  })

  it('trims only the variant that has excess, leaving an exactly-matched variant alone', async () => {
    reservations = [
      { id: 'reservation-10', catalogVariantId: 'variant-1', quantity: '10', status: 'active' },
      { id: 'reservation-5', catalogVariantId: 'variant-2', quantity: '5', status: 'active' },
    ]
    const { ctx } = buildCtx({ status: 'confirmed' }, [
      { variantId: 'variant-1', quantity: '2' },
      { variantId: 'variant-2', quantity: '5' },
    ])

    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(execute.mock.calls.map(([, call]) => call.input.reservationId)).toEqual(['reservation-10'])
  })

  it('leaves a variant alone while one of its reservations is allocated', async () => {
    reservations = [
      { id: 'reservation-allocated', catalogVariantId: 'variant-1', quantity: '2', status: 'active', metadata: { allocationState: 'allocated' } },
      { id: 'reservation-plain', catalogVariantId: 'variant-1', quantity: '3', status: 'active' },
    ]
    const { ctx } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '4' }])

    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(execute).not.toHaveBeenCalled()
  })

  it('releases every reservation of a variant whose line was removed', async () => {
    reservations = [
      { id: 'reservation-kept', catalogVariantId: 'variant-1', quantity: '2', status: 'active' },
      { id: 'reservation-removed', catalogVariantId: 'variant-2', quantity: '4', status: 'active' },
    ]
    const { ctx } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '2' }])

    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(execute.mock.calls.map(([commandId, call]) => [commandId, call.input.reservationId])).toEqual([
      ['wms.inventory.release', 'reservation-removed'],
    ])
  })

  it('leaves reservations alone when the line quantity grows', async () => {
    reservations = [{ id: 'reservation-10', catalogVariantId: 'variant-1', quantity: '10', status: 'active' }]
    const { ctx } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '12' }])

    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(execute).not.toHaveBeenCalled()
  })

  it('ignores quotes and orders that are not confirmed', async () => {
    reservations = [{ id: 'reservation-10', catalogVariantId: 'variant-1', quantity: '10', status: 'active' }]
    const cancelled = buildCtx({ status: 'canceled' }, [{ variantId: 'variant-1', quantity: '2' }])
    await reconcileInventoryForUpdatedOrder(payload, cancelled.ctx)

    const quote = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '2' }])
    await reconcileInventoryForUpdatedOrder({ ...payload, documentKind: 'quote' }, quote.ctx)

    expect(execute).not.toHaveBeenCalled()
    expect(cancelled.queryEngine.query).toHaveBeenCalledTimes(1)
    expect(quote.queryEngine.query).not.toHaveBeenCalled()
  })

  it('skips the order lookup when the order holds no reservations', async () => {
    const { ctx, queryEngine } = buildCtx({ status: 'confirmed' }, [{ variantId: 'variant-1', quantity: '2' }])

    await reconcileInventoryForUpdatedOrder(payload, ctx)

    expect(queryEngine.query).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })
})
