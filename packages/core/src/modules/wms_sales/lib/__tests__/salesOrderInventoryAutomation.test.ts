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

const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/telemetry/runtime')>(
    '@open-mercato/shared/lib/telemetry/runtime',
  ),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import { asFunction, asValue, createContainer, type AwilixContainer } from 'awilix'
import { CommandBus, commandRegistry, registerCommand, clearMemoryCommandOperationStore, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { SafeCommandPreconditionError } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InventoryBalance, InventoryReservation } from '@open-mercato/core/modules/wms/data/entities'
import { emitWmsEvent } from '@open-mercato/core/modules/wms/events'
import { loadExplicitWarehouseIdForOrder } from '@open-mercato/core/modules/wms/lib/salesOrderWarehouseAssignment'
import {
  isSalesOrderCancelled,
  reconcileInventoryForUpdatedOrder,
  reevaluateReservationsAfterStockIncrease,
  releaseInventoryForCancelledOrder,
  releaseInventoryForDeletedOrder,
  reholdInventoryForRevivedOrder,
  reRunReservationForOrder,
  reserveInventoryForConfirmedOrder,
} from '../salesOrderInventoryAutomation'
import handleSalesOrderRevived, {
  metadata as salesOrderRevivedMetadata,
} from '../../subscribers/sales-order-revived-rehold'
import handleSalesOrderDeleted, {
  metadata as salesOrderDeletedMetadata,
} from '../../subscribers/sales-order-deleted-release'
import { forkWithLockTransaction, type OrderHoldLockJournal } from './support/orderHoldLockEm'

const findWithDecryptionMock = jest.mocked(findWithDecryption)
const loadExplicitWarehouseIdForOrderMock = jest.mocked(loadExplicitWarehouseIdForOrder)
const emitWmsEventMock = jest.mocked(emitWmsEvent)

const ownedEventContainers: AwilixContainer[] = []

function eventContext(factories: Record<string, () => unknown>) {
  const container = createContainer()
  ownedEventContainers.push(container)
  container.register(Object.fromEntries(Object.entries(factories).map(([name, factory]) => [name, asFunction(factory)])))
  return { container, resolve: container.resolve.bind(container) }
}

afterEach(async () => {
  for (const container of ownedEventContainers.splice(0)) await container.dispose()
})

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
      fork: () => forkWithLockTransaction(),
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
        ...eventContext({
          em: () => em,
          commandBus: () => ({ execute }),
          queryEngine: () => queryEngine,
          featureTogglesService: () => featureTogglesService,
        }),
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
        ...eventContext({
          em: () => em,
          commandBus: () => ({ execute }),
          queryEngine: () => queryEngine,
          featureTogglesService: () => featureTogglesService,
        }),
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
      { tenantId: 'tenant-1', organizationId: 'org-1' },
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
        ...eventContext({
          em: () => em,
          commandBus: () => ({ execute }),
          queryEngine: () => queryEngine,
          featureTogglesService: () => featureTogglesService,
        }),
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
      { tenantId: 'tenant-1', organizationId: 'org-1' },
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
        ...eventContext({
          em: () => em,
          commandBus: () => ({ execute }),
          queryEngine: () => queryEngine,
          featureTogglesService: () => featureTogglesService,
        }),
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
        ...eventContext({
          em: () => em,
          commandBus: () => ({ execute }),
          queryEngine: () => queryEngine,
          featureTogglesService: () => featureTogglesService,
        }),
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
        ...eventContext({
          em: () => ({ fork: () => forkWithLockTransaction() }),
          commandBus: () => ({ execute }),
          queryEngine: () => queryEngine,
          featureTogglesService: () => featureTogglesService,
        }),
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

  it.each(['fulfilled', 'cancelled', 'canceled'])(
    'never reserves stock, inside the order lock, for a confirmed order whose fulfillment_status is %p',
    async (fulfillmentStatus) => {
      const journal: OrderHoldLockJournal = []
      const queryEngine = {
        query: jest.fn().mockResolvedValue({
          items: [{ id: 'order-1', order_number: 'SO-9', status: 'confirmed', fulfillment_status: fulfillmentStatus }],
        }),
      }
      const featureTogglesService = {
        getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
        invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
      }
      await reserveInventoryForConfirmedOrder(payload, {
        ...eventContext({
          em: () => ({ fork: () => forkWithLockTransaction(journal) }),
          commandBus: () => ({ execute }),
          queryEngine: () => queryEngine,
          featureTogglesService: () => featureTogglesService,
        }),
      })
      expect(queryEngine.query).toHaveBeenCalledTimes(1)
      expect(execute).not.toHaveBeenCalled()
      expect(journal).toEqual(['begin', 'lock:wms_sales_order_hold_lifecycle:order-1', 'commit'])
    },
  )
})

describe('releaseInventoryForCancelledOrder', () => {
  const execute = jest.fn(async () => ({ result: {} }))
  const featureTogglesService = {
    getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
    invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
  }
  const payload = { orderId: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  function buildCtx(orderRows: Array<{ id: string; status: string | null; fulfillment_status?: string | null }>) {
    const queryEngine = { query: jest.fn().mockResolvedValue({ items: orderRows }) }
    const ctx = {
      ...eventContext({
        em: () => ({ fork: () => forkWithLockTransaction() }),
        commandBus: () => ({ execute }),
        queryEngine: () => queryEngine,
        featureTogglesService: () => featureTogglesService,
      }),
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

describe('order hold lifecycle lock', () => {
  const featureTogglesService = {
    getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
    invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
  }
  const payload = { orderId: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  function buildJournaledCtx(
    journal: OrderHoldLockJournal,
    query: jest.Mock,
  ) {
    const execute = jest.fn(async (commandId: string, args: { input: { reservationId?: string; sourceId?: string } }) => {
      journal.push(`${commandId}:${args.input.reservationId ?? args.input.sourceId}`)
      return { result: {} }
    })
    const ctx = {
      ...eventContext({
        em: () => ({ fork: () => forkWithLockTransaction(journal) }),
        commandBus: () => ({ execute }),
        queryEngine: () => ({ query }),
        featureTogglesService: () => featureTogglesService,
      }),
    }
    return { ctx, execute }
  }

  function stockFor(variantId: string) {
    return [
      {
        catalogVariantId: variantId,
        quantityOnHand: '10',
        quantityReserved: '0',
        quantityAllocated: '0',
        warehouse: { id: 'warehouse-1' },
      },
    ]
  }

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    loadExplicitWarehouseIdForOrderMock.mockReset()
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue(null)
    emitWmsEventMock.mockReset()
  })

  it('takes the order lock once, before reading the order and reserving, on sales.order.confirmed', async () => {
    const journal: OrderHoldLockJournal = []
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryBalance) return stockFor('variant-1')
      return []
    })
    const query = jest.fn(async (entity: string) => {
      journal.push(`read:${entity}`)
      if (entity === 'sales:sales_order') return { items: [{ id: 'order-1', order_number: 'SO-1', status: 'confirmed' }] }
      return { items: [{ id: 'line-1', kind: 'product', product_variant_id: 'variant-1', quantity: '2' }] }
    })
    const { ctx } = buildJournaledCtx(journal, query)

    await reserveInventoryForConfirmedOrder(payload, ctx)

    expect(journal.filter((entry) => entry.startsWith('lock:'))).toEqual([
      'lock:wms_sales_order_hold_lifecycle:order-1',
    ])
    expect(journal).toEqual([
      'begin',
      'lock:wms_sales_order_hold_lifecycle:order-1',
      'read:sales:sales_order',
      'read:sales:sales_order_line',
      'wms.inventory.reserve:order-1',
      'commit',
    ])
  })

  it('skips the shortfall when a concurrent reservation already covered demand', async () => {
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryBalance) return stockFor('variant-1')
      return []
    })
    const query = jest.fn(async (entity: string) => {
      if (entity === 'sales:sales_order') return { items: [{ id: 'order-1', status: 'confirmed' }] }
      return { items: [{ id: 'line-1', kind: 'product', product_variant_id: 'variant-1', quantity: '2' }] }
    })
    const { ctx, execute } = buildJournaledCtx([], query)
    execute.mockRejectedValueOnce(new CrudHttpError(409, { error: 'reservation_demand_already_covered' }))

    await reserveInventoryForConfirmedOrder(payload, ctx)

    expect(execute).toHaveBeenCalledTimes(1)
    expect(emitWmsEventMock).not.toHaveBeenCalled()
  })

  it('takes the order lock once, before reading the order and releasing, on sales.order.cancelled', async () => {
    const journal: OrderHoldLockJournal = []
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-1' } as InventoryReservation])
    const query = jest.fn(async (entity: string) => {
      journal.push(`read:${entity}`)
      return { items: [{ id: 'order-1', status: 'canceled' }] }
    })
    const { ctx } = buildJournaledCtx(journal, query)

    await releaseInventoryForCancelledOrder(payload, ctx)

    expect(journal).toEqual([
      'begin',
      'lock:wms_sales_order_hold_lifecycle:order-1',
      'read:sales:sales_order',
      'wms.inventory.release:reservation-1',
      'commit',
    ])
  })

  it('rolls the lock transaction back and rethrows when the work fails', async () => {
    const journal: OrderHoldLockJournal = []
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-1' } as InventoryReservation])
    const query = jest.fn(async () => ({ items: [{ id: 'order-1', status: 'canceled' }] }))
    const { ctx, execute } = buildJournaledCtx(journal, query)
    execute.mockRejectedValueOnce(new Error('[internal] command failed'))

    await expect(releaseInventoryForCancelledOrder(payload, ctx)).rejects.toThrow('[internal] command failed')

    expect(journal).toEqual(['begin', 'lock:wms_sales_order_hold_lifecycle:order-1', 'rollback'])
  })

  it('reports a failed rollback and still rethrows the original error', async () => {
    mockReportError.mockReset()
    const journal: OrderHoldLockJournal = []
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-1' } as InventoryReservation])
    const query = jest.fn(async () => ({ items: [{ id: 'order-1', status: 'canceled' }] }))
    const { ctx, execute } = buildJournaledCtx(journal, query)
    const lockFork = forkWithLockTransaction(journal)
    const rollbackFailure = new Error('[internal] connection lost')
    lockFork.rollback.mockRejectedValueOnce(rollbackFailure)
    const failure = new Error('[internal] command failed')
    execute.mockRejectedValueOnce(failure)
    const resolve = ctx.resolve
    let forks = 0
    ctx.resolve = (name: string) => {
      if (name === 'em') return { fork: () => (forks++ === 0 ? lockFork : forkWithLockTransaction(journal)) }
      return resolve(name)
    }

    await expect(releaseInventoryForCancelledOrder(payload, ctx)).rejects.toBe(failure)

    expect(mockReportError).toHaveBeenCalledWith(rollbackFailure, {
      module: 'wms_sales',
      code: 'wms_sales.order_hold_lock_rollback_failed',
      attributes: { orderId: 'order-1' },
    })
  })

  it('takes the lock once per order during the stock-increase re-evaluation', async () => {
    const journal: OrderHoldLockJournal = []
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryBalance) return stockFor('variant-1')
      return []
    })
    const query = jest.fn(async (entity: string, options: { filters?: Record<string, unknown> }) => {
      if (entity === 'sales:sales_order' && options.filters && 'status' in options.filters) {
        return {
          items: [
            { id: 'order-1', status: 'confirmed', fulfillment_status: 'unfulfilled' },
            { id: 'order-2', status: 'confirmed', fulfillment_status: 'unfulfilled' },
          ],
        }
      }
      if (entity === 'sales:sales_order_line' && options.filters && 'product_variant_id' in options.filters) {
        return {
          items: [
            { id: 'line-1', order_id: 'order-1', product_variant_id: 'variant-1' },
            { id: 'line-2', order_id: 'order-2', product_variant_id: 'variant-1' },
          ],
        }
      }
      if (entity === 'sales:sales_order') {
        const id = (options.filters?.id as { $eq: string }).$eq
        return { items: [{ id, order_number: id, status: 'confirmed' }] }
      }
      return { items: [{ id: 'line', kind: 'product', product_variant_id: 'variant-1', quantity: '1' }] }
    })
    const { ctx } = buildJournaledCtx(journal, query)

    await reevaluateReservationsAfterStockIncrease(
      { catalogVariantId: 'variant-1', tenantId: 'tenant-1', organizationId: 'org-1' },
      ctx,
    )

    expect(journal.filter((entry) => entry.startsWith('lock:'))).toEqual([
      'lock:wms_sales_order_hold_lifecycle:order-1',
      'lock:wms_sales_order_hold_lifecycle:order-2',
    ])
  })
})

describe('releaseInventoryForDeletedOrder', () => {
  const execute = jest.fn()
  const payload = { orderId: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  function buildCtx(options: {
    orderRows?: Array<{ id: string; status: string | null }>
    toggle?: boolean
    trusted?: { tenantId?: string | null; organizationId?: string | null }
    journal?: OrderHoldLockJournal
  } = {}) {
    const queryEngine = { query: jest.fn().mockResolvedValue({ items: options.orderRows ?? [] }) }
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: options.toggle ?? true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }
    const ctx = {
      ...(options.trusted ?? {}),
      ...eventContext({
        em: () => ({ fork: () => forkWithLockTransaction(options.journal) }),
        commandBus: () => ({ execute }),
        queryEngine: () => queryEngine,
        featureTogglesService: () => featureTogglesService,
      }),
    }
    return { ctx, queryEngine }
  }

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    execute.mockReset()
    execute.mockResolvedValue({ result: {} })
    emitWmsEventMock.mockReset()
    mockReportError.mockReset()
  })

  it('releases every active order row with reason sales.order.deleted when the order row is gone', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'reservation-1' } as InventoryReservation,
      { id: 'reservation-2' } as InventoryReservation,
    ])
    const journal: OrderHoldLockJournal = []
    const { ctx } = buildCtx({ journal })

    await releaseInventoryForDeletedOrder(payload, ctx)

    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      InventoryReservation,
      expect.objectContaining({
        sourceType: 'order',
        sourceId: 'order-1',
        status: 'active',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
      expect.anything(),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(execute).toHaveBeenCalledTimes(2)
    for (const reservationId of ['reservation-1', 'reservation-2']) {
      expect(execute).toHaveBeenCalledWith('wms.inventory.release', {
        input: {
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          reservationId,
          reason: 'sales.order.deleted',
          metadata: { automation: 'sales.order.deleted', orderId: 'order-1' },
        },
        ctx: expect.objectContaining({ tenantId: 'tenant-1', selectedOrganizationId: 'org-1' }),
      })
    }
    expect(journal).toEqual(['begin', 'lock:wms_sales_order_hold_lifecycle:order-1', 'commit'])
  })

  it('releases nothing when a redelivery arrives after the undo restored the order', async () => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-1' } as InventoryReservation])
    const { ctx } = buildCtx({ orderRows: [{ id: 'order-1', status: 'confirmed' }] })

    await releaseInventoryForDeletedOrder(payload, ctx)

    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['without an order id', { tenantId: 'tenant-1', organizationId: 'org-1' }],
    ['without a tenant', { orderId: 'order-1', organizationId: 'org-1' }],
    ['without an organization', { orderId: 'order-1', tenantId: 'tenant-1' }],
  ])('does nothing for a payload %s', async (_label, incompletePayload) => {
    const journal: OrderHoldLockJournal = []
    const { ctx, queryEngine } = buildCtx({ journal })

    await releaseInventoryForDeletedOrder(incompletePayload, ctx)

    expect(journal).toEqual([])
    expect(queryEngine.query).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('does nothing when the sales order inventory toggle is off', async () => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-1' } as InventoryReservation])
    const journal: OrderHoldLockJournal = []
    const { ctx } = buildCtx({ toggle: false, journal })

    await releaseInventoryForDeletedOrder(payload, ctx)

    expect(journal).toEqual([])
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps releasing the other rows when one answers 409 invalid_reservation_state', async () => {
    findWithDecryptionMock.mockResolvedValue([
      { id: 'reservation-already-released' } as InventoryReservation,
      { id: 'reservation-active' } as InventoryReservation,
    ])
    execute
      .mockRejectedValueOnce(new CrudHttpError(409, { error: 'invalid_reservation_state' }))
      .mockResolvedValueOnce({ result: {} })
    const { ctx } = buildCtx()

    await expect(releaseInventoryForDeletedOrder(payload, ctx)).resolves.toBeUndefined()

    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenLastCalledWith(
      'wms.inventory.release',
      expect.objectContaining({ input: expect.objectContaining({ reservationId: 'reservation-active' }) }),
    )
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('reports and rethrows an unexpected command error so the event is redelivered', async () => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-1' } as InventoryReservation])
    const failure = new Error('[internal] connection reset')
    execute.mockRejectedValueOnce(failure)
    const journal: OrderHoldLockJournal = []
    const { ctx } = buildCtx({ journal })

    await expect(releaseInventoryForDeletedOrder(payload, ctx)).rejects.toBe(failure)

    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'wms_sales',
      code: 'wms_sales.order_hold_lifecycle_failed',
      attributes: {
        eventId: 'sales.order.deleted',
        orderId: 'order-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
    })
    expect(journal).toEqual(['begin', 'lock:wms_sales_order_hold_lifecycle:order-1', 'rollback'])
  })

  it('acts only in the trusted event scope when the payload names another organization', async () => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-1' } as InventoryReservation])
    const { ctx, queryEngine } = buildCtx({ trusted: { tenantId: 'tenant-1', organizationId: 'org-trusted' } })

    await releaseInventoryForDeletedOrder({ ...payload, organizationId: 'org-other' }, ctx)

    expect(queryEngine.query).toHaveBeenCalledWith(
      'sales:sales_order',
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-trusted' }),
    )
    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.release',
      expect.objectContaining({
        input: expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-trusted' }),
      }),
    )
  })

  it('is wired as the persistent wms:sales-order-deleted-release subscriber', async () => {
    findWithDecryptionMock.mockResolvedValue([{ id: 'reservation-1' } as InventoryReservation])
    const { ctx } = buildCtx()

    await handleSalesOrderDeleted(payload, ctx)

    expect(salesOrderDeletedMetadata).toEqual({
      event: 'sales.order.deleted',
      persistent: true,
      id: 'wms:sales-order-deleted-release',
    })
    expect(execute).toHaveBeenCalledWith(
      'wms.inventory.release',
      expect.objectContaining({ input: expect.objectContaining({ reason: 'sales.order.deleted' }) }),
    )
  })
})

describe('reholdInventoryForRevivedOrder', () => {
  type FakeReservation = {
    id: string
    catalogVariantId: string
    quantity: string
    status: 'active' | 'released'
    sourceId: string
    organizationId: string
    metadata: Record<string, unknown> | null
  }

  const payload = { orderId: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1' }

  function buildWorld(options: {
    orderStatus?: string | null
    fulfillmentStatus?: string | null
    orderExists?: boolean
    onHand?: number
    lineQuantity?: number
    reservations?: FakeReservation[]
    trusted?: { tenantId?: string | null; organizationId?: string | null }
    journal?: OrderHoldLockJournal
  } = {}) {
    const reservations: FakeReservation[] = [...(options.reservations ?? [])]
    let nextId = 1
    const onHand = options.onHand ?? 10
    const reservedOnBalance = () =>
      reservations
        .filter((reservation) => reservation.status === 'active')
        .reduce((sum, reservation) => sum + Number(reservation.quantity), 0)

    findWithDecryptionMock.mockImplementation(async (_em, entity, where) => {
      const filter = where as { status?: string; sourceId?: string; organizationId?: string }
      if (entity === InventoryReservation) {
        return reservations.filter(
          (reservation) =>
            reservation.sourceId === filter.sourceId &&
            reservation.organizationId === filter.organizationId &&
            (!filter.status || reservation.status === filter.status),
        ) as never
      }
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: String(onHand),
            quantityReserved: String(reservedOnBalance()),
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-1' },
          },
        ] as never
      }
      return []
    })

    const execute = jest.fn(async (commandId: string, args: { input: Record<string, unknown> }) => {
      if (commandId !== 'wms.inventory.reserve') return { result: {} }
      const quantity = Number(args.input.quantity)
      if (onHand - reservedOnBalance() < quantity) {
        throw new CrudHttpError(409, { error: 'insufficient_stock' })
      }
      reservations.push({
        id: `reservation-new-${nextId++}`,
        catalogVariantId: String(args.input.catalogVariantId),
        quantity: String(quantity),
        status: 'active',
        sourceId: String(args.input.sourceId),
        organizationId: String(args.input.organizationId),
        metadata: args.input.metadata as Record<string, unknown>,
      })
      options.journal?.push(`wms.inventory.reserve:${quantity}`)
      return { result: {} }
    })

    const query = jest.fn(async (entity: string) => {
      if (entity === 'sales:sales_order') {
        if (options.orderExists === false) return { items: [] }
        return {
          items: [
            {
              id: 'order-1',
              order_number: 'SO-1',
              status: options.orderStatus ?? 'on_hold',
              fulfillment_status: options.fulfillmentStatus ?? null,
            },
          ],
        }
      }
      return {
        items: [
          { id: 'line-1', kind: 'product', product_variant_id: 'variant-1', quantity: String(options.lineQuantity ?? 3) },
        ],
      }
    })
    const featureTogglesService = {
      getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
      invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
    }
    const ctx = {
      ...(options.trusted ?? {}),
      ...eventContext({
        em: () => ({ fork: () => forkWithLockTransaction(options.journal) }),
        commandBus: () => ({ execute }),
        queryEngine: () => ({ query }),
        featureTogglesService: () => featureTogglesService,
      }),
    }
    const activeQuantity = () =>
      reservations
        .filter((reservation) => reservation.status === 'active' && reservation.sourceId === 'order-1')
        .reduce((sum, reservation) => sum + Number(reservation.quantity), 0)
    return { ctx, execute, query, reservations, activeQuantity }
  }

  function releasedRow(id: string, quantity: number, releasedReason: string | null): FakeReservation {
    return {
      id,
      catalogVariantId: 'variant-1',
      quantity: String(quantity),
      status: 'released',
      sourceId: 'order-1',
      organizationId: 'org-1',
      metadata: releasedReason ? { automation: 'sales.order.confirmed', releasedReason } : null,
    }
  }

  function activeRow(id: string, quantity: number): FakeReservation {
    return {
      id,
      catalogVariantId: 'variant-1',
      quantity: String(quantity),
      status: 'active',
      sourceId: 'order-1',
      organizationId: 'org-1',
      metadata: { automation: 'sales.order.confirmed' },
    }
  }

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    loadExplicitWarehouseIdForOrderMock.mockReset()
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue(null)
    emitWmsEventMock.mockReset()
    mockReportError.mockReset()
  })

  it('holds required minus active again for a cancel-released order revived to on_hold', async () => {
    const journal: OrderHoldLockJournal = []
    const world = buildWorld({
      orderStatus: 'on_hold',
      reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled'), activeRow('reservation-kept', 1)],
      journal,
    })

    await reholdInventoryForRevivedOrder({ ...payload, previousStatus: 'canceled', status: 'on_hold' } as never, world.ctx)

    expect(world.execute).toHaveBeenCalledTimes(1)
    expect(world.execute).toHaveBeenCalledWith('wms.inventory.reserve', {
      input: {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        warehouseId: 'warehouse-1',
        catalogVariantId: 'variant-1',
        quantity: 2,
        sourceType: 'order',
        sourceId: 'order-1',
        priorReservationCount: 2,
        requiredQuantity: 3,
        metadata: {
          automation: 'sales.order.revived',
          orderId: 'order-1',
          orderNumber: 'SO-1',
          catalogVariantId: 'variant-1',
        },
      },
      ctx: expect.objectContaining({ tenantId: 'tenant-1', selectedOrganizationId: 'org-1' }),
    })
    expect(world.activeQuantity()).toBe(3)
    expect(journal).toEqual([
      'begin',
      'lock:wms_sales_order_hold_lifecycle:order-1',
      'wms.inventory.reserve:2',
      'commit',
    ])
    expect(emitWmsEventMock).not.toHaveBeenCalled()
  })

  it('holds the stock again for an order restored after its holds were released on delete', async () => {
    const world = buildWorld({
      orderStatus: 'in_fulfillment',
      reservations: [releasedRow('reservation-old', 3, 'sales.order.deleted')],
    })

    await reholdInventoryForRevivedOrder(payload, world.ctx)

    expect(world.activeQuantity()).toBe(3)
  })

  it('holds again for a payload with previousStatus null', async () => {
    const world = buildWorld({
      orderStatus: 'draft',
      reservations: [releasedRow('reservation-old', 3, 'sales.order.deleted')],
    })

    await reholdInventoryForRevivedOrder({ ...payload, previousStatus: null, status: 'draft' } as never, world.ctx)

    expect(world.activeQuantity()).toBe(3)
  })

  it.each([
    ['a draft that never held stock', [] as FakeReservation[]],
    ['an order whose holds staff released by hand', [releasedRow('reservation-manual', 3, 'manual release')]],
    ['an order whose released rows carry no reason', [releasedRow('reservation-unknown', 3, null)]],
  ])('holds nothing for %s', async (_label, reservations) => {
    const world = buildWorld({ orderStatus: 'draft', reservations })

    await reholdInventoryForRevivedOrder(payload, world.ctx)

    expect(world.execute).not.toHaveBeenCalled()
    expect(world.query).toHaveBeenCalledTimes(1)
    expect(emitWmsEventMock).not.toHaveBeenCalled()
  })

  it.each([
    ['cancelled', { orderStatus: 'canceled' }],
    ['missing', { orderExists: false }],
  ])('holds nothing for an order that is %s now', async (_label, state) => {
    const world = buildWorld({ ...state, reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')] })

    await reholdInventoryForRevivedOrder(payload, world.ctx)

    expect(world.execute).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'canceled', 'fulfilled'])(
    'holds nothing for a revived order whose fulfillment_status is %p',
    async (fulfillmentStatus) => {
      const world = buildWorld({
        orderStatus: 'confirmed',
        fulfillmentStatus,
        reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')],
      })

      await reholdInventoryForRevivedOrder(payload, world.ctx)

      expect(world.execute).not.toHaveBeenCalled()
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
      expect(world.activeQuantity()).toBe(0)
    },
  )

  it('holds nothing for a revived order whose status is fulfilled even with an empty fulfillment_status', async () => {
    const world = buildWorld({
      orderStatus: 'fulfilled',
      fulfillmentStatus: null,
      reservations: [releasedRow('reservation-old', 1, 'sales.order.cancelled')],
    })

    await reholdInventoryForRevivedOrder(payload, world.ctx)

    expect(world.execute).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(world.activeQuantity()).toBe(0)
  })

  it('holds again for a revived order whose fulfillment is still open', async () => {
    const world = buildWorld({
      orderStatus: 'confirmed',
      fulfillmentStatus: 'partially_fulfilled',
      reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')],
    })

    await reholdInventoryForRevivedOrder(payload, world.ctx)

    expect(world.activeQuantity()).toBe(3)
  })

  it('confirm holds nothing for a non-reservable fulfillment_status, and the revive re-hold agrees', async () => {
    const world = buildWorld({
      orderStatus: 'confirmed',
      fulfillmentStatus: 'cancelled',
      reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')],
    })

    await reserveInventoryForConfirmedOrder(payload, world.ctx)
    await reholdInventoryForRevivedOrder(payload, world.ctx)

    expect(world.execute).not.toHaveBeenCalled()
    expect(world.activeQuantity()).toBe(0)
  })

  it('holds what is free and emits one shortfall when stock is short, leaving the order live', async () => {
    const world = buildWorld({
      onHand: 1,
      reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')],
    })

    await expect(reholdInventoryForRevivedOrder(payload, world.ctx)).resolves.toBeUndefined()

    expect(world.activeQuantity()).toBe(1)
    expect(world.execute).toHaveBeenCalledTimes(1)
    expect(world.execute).not.toHaveBeenCalledWith(expect.stringMatching(/sales\./), expect.anything())
    expect(emitWmsEventMock).toHaveBeenCalledTimes(1)
    expect(emitWmsEventMock).toHaveBeenCalledWith(
      'wms.inventory.reservation_shortfall',
      expect.objectContaining({
        orderId: 'order-1',
        shortfalls: [
          { catalogVariantId: 'variant-1', requiredQuantity: 3, reservedQuantity: 1, shortfallQuantity: 2 },
        ],
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('holds the quantity once when both sales.order.revived and sales.order.confirmed arrive', async () => {
    const world = buildWorld({
      orderStatus: 'confirmed',
      reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')],
    })

    await reholdInventoryForRevivedOrder(payload, world.ctx)
    await reserveInventoryForConfirmedOrder(payload, world.ctx)
    await reholdInventoryForRevivedOrder(payload, world.ctx)

    expect(world.execute).toHaveBeenCalledTimes(1)
    expect(world.activeQuantity()).toBe(3)
  })

  it('acts only in the trusted event scope when the payload names another organization', async () => {
    const world = buildWorld({
      trusted: { tenantId: 'tenant-1', organizationId: 'org-1' },
      reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')],
    })

    await reholdInventoryForRevivedOrder({ ...payload, organizationId: 'org-other' }, world.ctx)

    expect(world.query).toHaveBeenCalledWith(
      'sales:sales_order',
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }),
    )
    for (const [, , where] of findWithDecryptionMock.mock.calls) {
      expect(where).toEqual(expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }))
    }
    expect(world.execute).toHaveBeenCalledWith(
      'wms.inventory.reserve',
      expect.objectContaining({ input: expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1' }) }),
    )
    expect(world.execute).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ input: expect.objectContaining({ organizationId: 'org-other' }) }),
    )
  })

  it('reports and rethrows an unexpected reserve error so the event is redelivered', async () => {
    const world = buildWorld({ reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')] })
    const failure = new Error('[internal] deadlock detected')
    world.execute.mockRejectedValueOnce(failure)

    await expect(reholdInventoryForRevivedOrder(payload, world.ctx)).rejects.toBe(failure)

    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'wms_sales',
      code: 'wms_sales.order_hold_lifecycle_failed',
      attributes: {
        eventId: 'sales.order.revived',
        orderId: 'order-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
    })
  })

  it('is wired as the persistent wms:sales-order-revived-rehold subscriber', async () => {
    const world = buildWorld({ reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')] })

    await handleSalesOrderRevived(payload, world.ctx)

    expect(salesOrderRevivedMetadata).toEqual({
      event: 'sales.order.revived',
      persistent: true,
      id: 'wms:sales-order-revived-rehold',
    })
    expect(world.activeQuantity()).toBe(3)
  })

  describe('reRunReservationForOrder (#12932)', () => {
    beforeAll(async () => {
      await import('../../commands/re-run-reservation')
    })

    it('tops a revived on_hold order up to its demand through the re-run command, under the order lock', async () => {
      const tenantId = '33333333-3333-4333-8333-333333333333'
      const organizationId = '22222222-2222-4222-8222-222222222222'
      const journal: OrderHoldLockJournal = []
      const world = buildWorld({
        orderStatus: 'on_hold',
        reservations: [
          { ...releasedRow('reservation-old', 3, 'sales.order.cancelled'), organizationId },
          { ...activeRow('reservation-kept', 1), organizationId },
        ],
        journal,
      })
      const deleteByTags = jest.fn(async () => 1)
      const commandCtx = {
        container: {
          resolve: (name: string) => (name === 'cache' ? { deleteByTags } : world.ctx.resolve(name)),
        },
        auth: null,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
      }
      const handler = commandRegistry.get('wms.sales-order.re-run-reservation')

      await expect(
        handler!.execute!(
          { salesOrderId: '11111111-1111-4111-8111-111111111111', tenantId, organizationId },
          commandCtx as never,
        ),
      ).resolves.toEqual({ ok: true })

      expect(world.execute).toHaveBeenCalledTimes(1)
      expect(world.execute).toHaveBeenCalledWith(
        'wms.inventory.reserve',
        expect.objectContaining({
          input: expect.objectContaining({
            quantity: 2,
            requiredQuantity: 3,
            metadata: expect.objectContaining({ automation: 'wms.sales-order.re-run-reservation' }),
          }),
        }),
      )
      expect(world.activeQuantity()).toBe(3)
      expect(journal).toEqual([
        'begin',
        'lock:wms_sales_order_hold_lifecycle:11111111-1111-4111-8111-111111111111',
        'wms.inventory.reserve:2',
        'commit',
      ])
      expect(deleteByTags).toHaveBeenCalled()
    })

    it.each([
      ['draft', null],
      ['in_fulfillment', null],
      ['on_hold', 'partially_fulfilled'],
    ])('tops up a %s order (fulfillment %p) whose holds the lifecycle released', async (orderStatus, fulfillmentStatus) => {
      const world = buildWorld({
        orderStatus,
        fulfillmentStatus,
        reservations: [releasedRow('reservation-old', 3, 'sales.order.deleted')],
      })

      await expect(reRunReservationForOrder(payload, world.ctx)).resolves.toEqual({ cancelled: false })

      expect(world.activeQuantity()).toBe(3)
    })

    it('tops up a confirmed order with open fulfillment that never held stock', async () => {
      const world = buildWorld({ orderStatus: 'confirmed', fulfillmentStatus: 'partially_fulfilled' })

      await expect(reRunReservationForOrder(payload, world.ctx)).resolves.toEqual({ cancelled: false })

      expect(world.activeQuantity()).toBe(3)
    })

    it('does not top up an order revived to status fulfilled with an empty fulfillment_status, even with a stale lifecycle-released row', async () => {
      const world = buildWorld({
        orderStatus: 'fulfilled',
        fulfillmentStatus: null,
        reservations: [releasedRow('reservation-old', 1, 'sales.order.cancelled'), activeRow('reservation-kept', 1)],
      })

      await expect(reRunReservationForOrder(payload, world.ctx)).resolves.toEqual({ cancelled: false })

      expect(world.execute).not.toHaveBeenCalled()
      expect(world.activeQuantity()).toBe(1)
    })

    it.each([
      ['a draft that never held stock', 'draft', [] as FakeReservation[]],
      ['a rejected order that never held stock', 'rejected', [] as FakeReservation[]],
      ['an order with status fulfilled', 'fulfilled', [] as FakeReservation[]],
      ['an on_hold order whose holds staff released by hand', 'on_hold', [releasedRow('reservation-manual', 3, 'manual release')]],
    ])('holds nothing for %s', async (_label, orderStatus, reservations) => {
      const world = buildWorld({ orderStatus, reservations })

      await expect(reRunReservationForOrder(payload, world.ctx)).resolves.toEqual({ cancelled: false })

      expect(world.execute).not.toHaveBeenCalled()
      expect(world.activeQuantity()).toBe(0)
    })

    it.each([
      ['canceled', null],
      ['cancelled', null],
      ['confirmed', 'cancelled'],
      ['confirmed', 'canceled'],
    ])('reports a %s order (fulfillment %p) as cancelled and holds nothing', async (orderStatus, fulfillmentStatus) => {
      const journal: OrderHoldLockJournal = []
      const world = buildWorld({ orderStatus, fulfillmentStatus, journal })

      await expect(reRunReservationForOrder(payload, world.ctx)).resolves.toEqual({ cancelled: true })

      expect(world.execute).not.toHaveBeenCalled()
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
      expect(journal).toEqual(['begin', 'lock:wms_sales_order_hold_lifecycle:order-1', 'commit'])
    })

    it.each([
      ['fulfilled', { orderStatus: 'confirmed', fulfillmentStatus: 'fulfilled' }],
      ['missing', { orderExists: false }],
    ])('holds nothing for an order that is %s', async (_label, state) => {
      const world = buildWorld(state)

      await expect(reRunReservationForOrder(payload, world.ctx)).resolves.toEqual({ cancelled: false })

      expect(world.execute).not.toHaveBeenCalled()
      expect(findWithDecryptionMock).not.toHaveBeenCalled()
    })

    it.each([
      ['holds nothing for a live order', 'on_hold', { cancelled: false }],
      ['still reports a cancelled order', 'canceled', { cancelled: true }],
    ])('%s when the sales order inventory toggle is off', async (_label, orderStatus, outcome) => {
      const world = buildWorld({ orderStatus, reservations: [releasedRow('reservation-old', 3, 'sales.order.cancelled')] })
      const ctx = {
        resolve: (name: string) =>
          name === 'featureTogglesService'
            ? { getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: false }) }
            : world.ctx.resolve(name),
      }

      await expect(reRunReservationForOrder(payload, ctx)).resolves.toEqual(outcome)

      expect(world.execute).not.toHaveBeenCalled()
    })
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
        ...eventContext({
          em: () => ({ fork: () => forkWithLockTransaction(journal) }),
          commandBus: () => ({ execute }),
          queryEngine: () => queryEngine,
          featureTogglesService: () => featureTogglesService,
        }),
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


describe('real reservation command admission', () => {
  const commandId = 'wms.inventory.reserve'
  const payload = { orderId: 'order-admission', tenantId: '22222222-2222-4222-8222-222222222222', organizationId: '33333333-3333-4333-8333-333333333333' }
  let previousHandler: ReturnType<typeof commandRegistry.get>

  beforeEach(() => {
    previousHandler = commandRegistry.get(commandId)
    commandRegistry.unregister(commandId)
    clearMemoryCommandOperationStore()
    loadExplicitWarehouseIdForOrderMock.mockReset()
    loadExplicitWarehouseIdForOrderMock.mockResolvedValue(null)
    emitWmsEventMock.mockReset()
    findWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockImplementation(async (_em, entity) => entity === InventoryBalance ? [{
      catalogVariantId: 'variant-admission', quantityOnHand: '10', quantityReserved: '0', quantityAllocated: '0', warehouse: { id: 'warehouse-admission' },
    }] : [])
  })

  afterEach(() => {
    commandRegistry.unregister(commandId)
    if (previousHandler) registerCommand(previousHandler)
    clearMemoryCommandOperationStore()
  })

  function fixture(kind: 'absent' | 'unprotected' | 'protected' = 'absent') {
    const bus = new CommandBus()
    const em = { fork: () => forkWithLockTransaction() }
    const queryEngine = { query: jest.fn()
      .mockResolvedValueOnce({ items: [{ id: payload.orderId, status: 'confirmed', order_number: 'SO-ADMISSION' }] })
      .mockResolvedValueOnce({ items: [{ id: 'line-admission', kind: 'product', product_variant_id: 'variant-admission', quantity: '2', line_number: 1 }] }) }
    const featureTogglesService = { getBoolConfig: jest.fn(async () => ({ ok: true, value: true })), invalidateIsEnabledCacheByKey: jest.fn() }
    const ctx = eventContext({ em: () => em, commandBus: () => bus, queryEngine: () => queryEngine, featureTogglesService: () => featureTogglesService,
      dataEngine: () => ({ flushOrmEntityChanges: async () => undefined, drainPendingOrmEntityChanges: () => [] }),
    })
    const admission = jest.fn(async () => {
      if (kind === 'protected') throw new SafeCommandPreconditionError('migration_required')
    })
    if (kind !== 'absent') ctx.container.register({ commandOperationLedger: asValue({ protocol: 'command-recovery/v1', assertLegacyWriteAllowed: admission }) })
    const seen: CommandRuntimeContext[] = []
    const effect = jest.fn(async () => undefined)
    registerCommand({
      id: commandId,
      async execute(input: unknown, commandCtx: CommandRuntimeContext) {
        expect(input).toMatchObject({ tenantId: payload.tenantId, organizationId: payload.organizationId, warehouseId: 'warehouse-admission', quantity: 2, sourceType: 'order', sourceId: payload.orderId })
        seen.push(commandCtx)
        await effect()
        return {}
      },
    })
    return { ctx, bus, em, admission, seen, effect }
  }

  it.each(['absent', 'unprotected'] as const)('preserves actual subscriber container and scoped reservation through %s ledger admission', async (kind) => {
    const context = fixture(kind)
    await reserveInventoryForConfirmedOrder(payload, context.ctx)
    expect(context.effect).toHaveBeenCalledTimes(1)
    expect(context.seen).toHaveLength(1)
    expect(context.seen[0].container).toBe(context.ctx.container)
    expect(context.seen[0].container.resolve('em')).toBe(context.em)
    expect(context.seen[0]).toMatchObject({ tenantId: payload.tenantId, selectedOrganizationId: payload.organizationId, organizationIds: [payload.organizationId] })
    if (kind === 'unprotected') expect(context.admission).toHaveBeenCalledWith({ tenantId: payload.tenantId, organizationId: payload.organizationId }, commandId, 'execute')
    else expect(context.admission).not.toHaveBeenCalled()
    expect(emitWmsEventMock).not.toHaveBeenCalled()
  })

  it('refuses protected legacy reservations before a stock effect', async () => {
    const context = fixture('protected')
    const execution = reserveInventoryForConfirmedOrder(payload, context.ctx)
    await expect(execution).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(execution).rejects.toMatchObject({ reason: 'migration_required', mutationStarted: false })
    expect(context.admission).toHaveBeenCalledTimes(1)
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
    expect(emitWmsEventMock).not.toHaveBeenCalled()
  })

  it.each([undefined, 'registered'])('refuses malformed ledger registration %s before stock effects', async (membership) => {
    const context = fixture()
    const hasRegistration = context.ctx.container.hasRegistration.bind(context.ctx.container)
    jest.spyOn(context.ctx.container, 'hasRegistration').mockImplementation((name) => name === 'commandOperationLedger' ? membership as never : hasRegistration(name))
    const execution = reserveInventoryForConfirmedOrder(payload, context.ctx)
    await expect(execution).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(execution).rejects.toMatchObject({ reason: 'unsupported_host', mutationStarted: false })
    expect(context.admission).not.toHaveBeenCalled()
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
    expect(emitWmsEventMock).not.toHaveBeenCalled()
  })

  it('keeps a resolver-only subscriber context fail-closed', async () => {
    const context = fixture()
    const execution = reserveInventoryForConfirmedOrder(payload, { resolve: context.ctx.resolve })
    await expect(execution).rejects.toBeInstanceOf(SafeCommandPreconditionError)
    await expect(execution).rejects.toMatchObject({ reason: 'unsupported_host', mutationStarted: false })
    expect(context.admission).not.toHaveBeenCalled()
    expect(context.effect).not.toHaveBeenCalled()
    expect(context.seen).toEqual([])
    expect(emitWmsEventMock).not.toHaveBeenCalled()
  })
})
