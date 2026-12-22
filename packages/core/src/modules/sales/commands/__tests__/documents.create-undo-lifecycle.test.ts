/** @jest-environment node */

import { asValue, createContainer } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { transactionCommitSubscriber } from '@open-mercato/shared/lib/db/afterCommit'
import {
  SalesDocumentAddress,
  SalesDocumentTagAssignment,
  SalesNote,
  SalesOrder,
  SalesOrderAdjustment,
  SalesOrderLine,
  SalesPayment,
  SalesPaymentAllocation,
  SalesQuote,
} from '../../data/entities'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_order: 'sales.sales_order',
      sales_order_line: 'sales.sales_order_line',
      sales_order_adjustment: 'sales.sales_order_adjustment',
      sales_shipment: 'sales.sales_shipment',
      sales_shipment_item: 'sales.sales_shipment_item',
      sales_payment: 'sales.sales_payment',
      sales_payment_allocation: 'sales.sales_payment_allocation',
      sales_document_address: 'sales.sales_document_address',
      sales_note: 'sales.sales_note',
      sales_document_tag_assignment: 'sales.sales_document_tag_assignment',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (em: FakeEm, entity: unknown, where: Record<string, unknown>) => em.find(entity, where)),
  findOneWithDecryption: jest.fn(async (em: FakeEm, entity: unknown, where: unknown, options?: unknown) =>
    em.findOne(entity, where, options),
  ),
}))

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const LINE_ID = '44444444-4444-4444-8444-444444444444'
const ADJUSTMENT_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_LINE_ID = '66666666-6666-4666-8666-666666666666'
const DELETED_PAYLOAD = { id: ORDER_ID, orderId: ORDER_ID, orderNumber: 'ORDER-1001', tenantId: TENANT_ID, organizationId: ORG_ID }
const TRUSTED_OPTIONS = { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID }

type FakeEm = {
  findOne: jest.Mock
  find: jest.Mock
  count: jest.Mock
  create: jest.Mock
  persist: jest.Mock
  remove: jest.Mock
  flush: jest.Mock
  clear: jest.Mock
  nativeDelete: jest.Mock
  nativeUpdate: jest.Mock
  getUnitOfWork: jest.Mock
  getReference: jest.Mock
  committed: jest.Mock
  transactional: (cb: (tx: FakeEm) => Promise<void>) => Promise<void>
  fork: () => FakeEm
}

function orderSnapshot() {
  return {
    order: {
      id: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      orderNumber: 'ORDER-1001',
      status: 'confirmed',
      currencyCode: 'USD',
    },
    lines: [{ id: LINE_ID, fulfilledQuantity: 0, returnedQuantity: 0 }],
    adjustments: [{ id: ADJUSTMENT_ID }],
    addresses: [],
    notes: [],
    tags: [],
    shipments: [],
    payments: [],
  }
}

function existingOrder() {
  return { ...orderSnapshot().order, updatedAt: new Date('2026-12-01T10:00:00.000Z'), deletedAt: null }
}

function createFakeEm(order: Record<string, unknown> | null, lineIds: string[] = [LINE_ID]): FakeEm {
  const lines = lineIds.map((id) => ({ id, organizationId: ORG_ID, tenantId: TENANT_ID, fulfilledQuantity: '0', returnedQuantity: '0' }))
  const adjustments = [{ id: ADJUSTMENT_ID, organizationId: ORG_ID, tenantId: TENANT_ID }]
  const em: FakeEm = {
    findOne: jest.fn(async (entity: unknown) => (entity === SalesOrder ? order : null)),
    find: jest.fn(async (entity: unknown) => {
      if (entity === SalesOrderLine) return lines
      if (entity === SalesOrderAdjustment) return adjustments
      return []
    }),
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
    clear: jest.fn(),
    nativeDelete: jest.fn(async () => 0),
    nativeUpdate: jest.fn(async () => 0),
    getUnitOfWork: jest.fn(() => ({ unsetIdentity: jest.fn() })),
    getReference: jest.fn(),
    committed: jest.fn(),
    transactional: async (cb) => {
      await cb(em)
      em.committed()
    },
    fork: () => em,
  }
  return em
}

function buildCtx(em: FakeEm): CommandRuntimeContext {
  const container = createContainer()
  container.register({ em: asValue(em), dataEngine: asValue({}) })
  return {
    container,
    auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext
}

async function undoCreate(em: FakeEm) {
  await commandRegistry.get('sales.orders.create')!.undo!({
    logEntry: { payload: { undo: { after: orderSnapshot(), lineIds: [LINE_ID] } } } as never,
    ctx: buildCtx(em),
  })
}

function emitted() {
  return emitSalesEventMock.mock.calls.map((call) => ({ id: call[0], payload: call[1], options: call[2] }))
}

function crudSideEffects(): jest.Mock {
  return (jest.requireMock('@open-mercato/shared/lib/commands/helpers') as { emitCrudSideEffects: jest.Mock }).emitCrudSideEffects
}

describe('sales.orders.create undo — order lifecycle', () => {
  beforeAll(async () => {
    await import('../documents')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    emitSalesEventMock.mockImplementation(async () => undefined)
  })

  it('removes the order with the child rows a delete removes and emits one persistent sales.order.deleted after the commit', async () => {
    const order = existingOrder()
    const em = createFakeEm(order)

    await undoCreate(em)

    const deletedEntities = em.nativeDelete.mock.calls.map(([entity]) => entity)
    expect(deletedEntities).toEqual(expect.arrayContaining([
      SalesPaymentAllocation,
      SalesPayment,
      SalesDocumentAddress,
      SalesNote,
      SalesDocumentTagAssignment,
      SalesOrderAdjustment,
      SalesOrderLine,
    ]))
    expect(em.nativeDelete).toHaveBeenCalledWith(SalesDocumentTagAssignment, { tenantId: TENANT_ID, organizationId: ORG_ID, documentId: ORDER_ID, documentKind: 'order' })
    expect(em.nativeDelete).toHaveBeenCalledWith(SalesDocumentAddress, { tenantId: TENANT_ID, organizationId: ORG_ID, documentId: ORDER_ID, documentKind: 'order' })
    expect(em.nativeDelete).toHaveBeenCalledWith(SalesNote, { tenantId: TENANT_ID, organizationId: ORG_ID, contextType: 'order', contextId: ORDER_ID })
    expect(em.remove).toHaveBeenCalledWith(order)
    expect(emitted()).toEqual([{ id: 'sales.order.deleted', payload: DELETED_PAYLOAD, options: TRUSTED_OPTIONS }])
    expect(em.committed.mock.invocationCallOrder[0]).toBeLessThan(emitSalesEventMock.mock.invocationCallOrder[0])
  })

  it('clears the order, its lines and adjustments from the index after the emit, without CRUD events', async () => {
    const em = createFakeEm(existingOrder())

    await undoCreate(em)

    const calls = crudSideEffects().mock.calls.map(([args]) => args as Record<string, unknown>)
    const indexed = calls.map((args) => [args.action, (args.indexer as { entityType: string }).entityType, (args.identifiers as { id: string }).id])
    expect(indexed).toEqual(expect.arrayContaining([
      ['deleted', 'sales.sales_order', ORDER_ID],
      ['deleted', 'sales.sales_order_line', LINE_ID],
      ['deleted', 'sales.sales_order_adjustment', ADJUSTMENT_ID],
    ]))
    expect(calls.every((args) => args.events === undefined)).toBe(true)
    expect(emitSalesEventMock.mock.invocationCallOrder[0]).toBeLessThan(crudSideEffects().mock.invocationCallOrder[0])
  })

  it('emits nothing when the order no longer exists', async () => {
    const em = createFakeEm(null)

    await undoCreate(em)

    expect(em.remove).not.toHaveBeenCalled()
    expect(emitSalesEventMock).not.toHaveBeenCalled()
    expect(crudSideEffects()).not.toHaveBeenCalled()
  })

  it('refuses a stale undo (a line was added after the create) and emits nothing', async () => {
    const em = createFakeEm(existingOrder(), [LINE_ID, OTHER_LINE_ID])

    await expect(undoCreate(em)).rejects.toMatchObject({ status: 409 })

    expect(em.remove).not.toHaveBeenCalled()
    expect(emitSalesEventMock).not.toHaveBeenCalled()
    expect(crudSideEffects()).not.toHaveBeenCalled()
  })

  it('emits nothing when the transaction rolls back', async () => {
    const em = createFakeEm(existingOrder())
    em.flush.mockRejectedValueOnce(new Error('[internal] flush failed'))

    await expect(undoCreate(em)).rejects.toThrow('flush failed')

    expect(emitSalesEventMock).not.toHaveBeenCalled()
    expect(crudSideEffects()).not.toHaveBeenCalled()
  })

  it('reports and swallows a failing emit; the undo still resolves and clears the index', async () => {
    const { reportTelemetryError } = jest.requireMock('@open-mercato/shared/lib/telemetry/runtime') as { reportTelemetryError: jest.Mock }
    emitSalesEventMock.mockRejectedValueOnce(new Error('[internal] queue down'))
    const em = createFakeEm(existingOrder())

    await expect(undoCreate(em)).resolves.toBeUndefined()

    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'sales.order_lifecycle_emit_failed', attributes: { eventId: 'sales.order.deleted', orderId: ORDER_ID } }),
    )
    expect(crudSideEffects()).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted', indexer: { entityType: 'sales.sales_order' } }))
  })
})

describe('sales.quotes.convert_to_order undo — order lifecycle', () => {
  const QUOTE_ID = '77777777-7777-4777-8777-777777777777'

  function quoteSnapshot() {
    return {
      quote: {
        id: QUOTE_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        quoteNumber: 'QUOTE-1',
        status: 'confirmed',
        currencyCode: 'USD',
        subtotalNetAmount: '0',
        subtotalGrossAmount: '0',
        discountTotalAmount: '0',
        taxTotalAmount: '0',
        grandTotalNetAmount: '0',
        grandTotalGrossAmount: '0',
        lineItemCount: 0,
      },
      lines: [],
      adjustments: [],
      addresses: [],
      notes: [],
      tags: [],
    }
  }

  async function undoConversion(em: FakeEm) {
    await commandRegistry.get('sales.quotes.convert_to_order')!.undo!({
      logEntry: { payload: { undo: { quote: quoteSnapshot(), order: orderSnapshot() } } } as never,
      ctx: buildCtx(em),
    })
  }

  beforeAll(async () => {
    await import('../documents')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    emitSalesEventMock.mockImplementation(async () => undefined)
  })

  it('removes the converted order with the child rows a delete removes and emits one sales.order.deleted after the commit', async () => {
    const order = existingOrder()
    const em = createFakeEm(order)

    await undoConversion(em)

    expect(em.remove).toHaveBeenCalledWith(order)
    expect(em.nativeDelete).toHaveBeenCalledWith(SalesNote, { tenantId: TENANT_ID, organizationId: ORG_ID, contextType: 'order', contextId: ORDER_ID })
    expect(em.nativeDelete).toHaveBeenCalledWith(SalesDocumentTagAssignment, { tenantId: TENANT_ID, organizationId: ORG_ID, documentId: ORDER_ID, documentKind: 'order' })
    expect(emitted()).toEqual([{ id: 'sales.order.deleted', payload: DELETED_PAYLOAD, options: TRUSTED_OPTIONS }])
    expect(em.committed.mock.invocationCallOrder[0]).toBeLessThan(emitSalesEventMock.mock.invocationCallOrder[0])
    const index = crudSideEffects().mock.calls.map(([args]) => args as Record<string, unknown>)
    expect(index).toEqual([expect.objectContaining({ action: 'deleted', indexer: { entityType: 'sales.sales_order' } })])
    expect(index[0].events).toBeUndefined()
    expect(emitSalesEventMock.mock.invocationCallOrder[0]).toBeLessThan(crudSideEffects().mock.invocationCallOrder[0])
  })

  it('emits nothing when the converted order is already gone', async () => {
    const em = createFakeEm(null)

    await undoConversion(em)

    expect(em.remove).not.toHaveBeenCalled()
    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })
})

describe('sales.quotes.convert_to_order — the lifecycle event of the initial status (#13306)', () => {
  const QUOTE_ID = '88888888-8888-4888-8888-888888888888'

  function conversionHarness(status: string, transaction?: object) {
    const quote = {
      id: QUOTE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      quoteNumber: 'QUOTE-2',
      statusEntryId: null,
      status,
      currencyCode: 'USD',
      subtotalNetAmount: '10',
      subtotalGrossAmount: '10',
      discountTotalAmount: '0',
      taxTotalAmount: '0',
      grandTotalNetAmount: '10',
      grandTotalGrossAmount: '10',
      totalsSnapshot: null,
      lineItemCount: 0,
      validFrom: null,
      validUntil: null,
      deletedAt: null,
    }
    const created: Array<Record<string, unknown>> = []
    const committed = jest.fn()
    const em: Record<string, unknown> = {}
    Object.assign(em, {
      fork: () => em,
      findOne: jest.fn(async (entity: unknown) => (entity === SalesQuote ? quote : null)),
      find: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        const record = { ...data }
        if (entity === SalesOrder) created.push(record)
        return record
      }),
      persist: jest.fn(),
      nativeDelete: jest.fn(async () => 0),
      nativeUpdate: jest.fn(async () => 0),
      remove: jest.fn(),
      flush: jest.fn(async () => undefined),
      getContext: () => ({
        getTransactionContext: () => transaction,
        getEventManager: () => ({ getSubscribers: () => new Set([transactionCommitSubscriber]), registerSubscriber: jest.fn() }),
      }),
      transactional: async <T>(cb: (tx: unknown) => Promise<T>) => {
        const result = await cb(em)
        committed()
        return result
      },
    })
    const dataEngine = {
      markOrmEntityChange: jest.fn(),
      flushOrmEntityChanges: jest.fn(async () => undefined),
    }
    const container = createContainer()
    container.register({
      em: asValue(em),
      dataEngine: asValue(dataEngine),
      salesDocumentNumberGenerator: asValue({ generate: jest.fn(async () => ({ number: 'SO-CONVERTED-1' })) }),
    })
    const ctx = {
      container,
      auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' },
      selectedOrganizationId: ORG_ID,
      organizationScope: null,
      organizationIds: [ORG_ID],
      ...(transaction ? { transactionalEm: em } : {}),
    } as unknown as CommandRuntimeContext
    const execute = () => commandRegistry.get<{ quoteId: string }, { orderId: string }>('sales.quotes.convert_to_order')!.execute({ quoteId: QUOTE_ID }, ctx)
    const failIndexFlush = () => dataEngine.flushOrmEntityChanges.mockRejectedValueOnce(new Error('[internal] index down'))
    return { execute, committed, failIndexFlush, order: () => created[0] }
  }

  beforeAll(async () => {
    await import('../documents')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    emitSalesEventMock.mockImplementation(async () => undefined)
  })

  it('a confirmed conversion emits one persistent sales.order.confirmed after the commit and the index side effect', async () => {
    const { execute, committed } = conversionHarness('confirmed')

    await execute()

    expect(emitted()).toEqual([
      {
        id: 'sales.order.confirmed',
        payload: { id: QUOTE_ID, orderId: QUOTE_ID, orderNumber: 'SO-CONVERTED-1', previousStatus: null, status: 'confirmed', tenantId: TENANT_ID, organizationId: ORG_ID },
        options: TRUSTED_OPTIONS,
      },
    ])
    expect(committed.mock.invocationCallOrder[0]).toBeLessThan(emitSalesEventMock.mock.invocationCallOrder[0])
    expect(crudSideEffects().mock.invocationCallOrder[0]).toBeLessThan(emitSalesEventMock.mock.invocationCallOrder[0])
  })

  it('a draft conversion emits nothing new', async () => {
    const { execute } = conversionHarness('draft')

    await execute()

    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  it('a cancelled conversion emits the current scoped cancellation payload after commit', async () => {
    const { execute, committed } = conversionHarness('canceled')

    await execute()

    expect(emitted()).toEqual([
      {
        id: 'sales.order.cancelled',
        payload: { id: QUOTE_ID, orderId: QUOTE_ID, orderNumber: 'SO-CONVERTED-1', previousStatus: null, status: 'canceled', tenantId: TENANT_ID, organizationId: ORG_ID },
        options: TRUSTED_OPTIONS,
      },
    ])
    expect(committed.mock.invocationCallOrder[0]).toBeLessThan(emitSalesEventMock.mock.invocationCallOrder[0])
  })

  it('inside a caller transaction emits only when that transaction commits', async () => {
    const transaction = {}
    const { execute } = conversionHarness('confirmed', transaction)

    await execute()
    expect(emitSalesEventMock).not.toHaveBeenCalled()

    await transactionCommitSubscriber.afterTransactionCommit!({ transaction } as never)

    expect(emitted().map((event) => event.id)).toEqual(['sales.order.confirmed'])
  })

  it('inside a caller transaction still emits when the deferred index flush fails', async () => {
    const transaction = {}
    const { execute, failIndexFlush } = conversionHarness('confirmed', transaction)
    failIndexFlush()

    await execute()
    await transactionCommitSubscriber.afterTransactionCommit!({ transaction } as never)

    expect(emitted().map((event) => event.id)).toEqual(['sales.order.confirmed'])
  })
})
