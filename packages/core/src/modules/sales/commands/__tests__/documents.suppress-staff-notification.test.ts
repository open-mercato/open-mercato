/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import { findDocumentCreationKey } from '../../lib/paymentOperationKeys'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_order: 'sales.sales_order',
      sales_order_line: 'sales.sales_order_line',
      sales_order_adjustment: 'sales.sales_order_adjustment',
      sales_quote: 'sales.sales_quote',
      sales_quote_line: 'sales.sales_quote_line',
      sales_quote_adjustment: 'sales.sales_quote_adjustment',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn(), child: jest.fn() }
  logger.child.mockReturnValue(logger)
  return { createLogger: () => logger }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => undefined),
}))

const mockStatusEntries: Record<string, string> = {
  'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1': 'draft',
  'f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2': 'confirmed',
  'f3f3f3f3-f3f3-4f3f-8f3f-f3f3f3f3f3f3': 'canceled',
}
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async (_em: unknown, _entity: unknown, where: { id?: string }) => {
    const value = where?.id ? mockStatusEntries[where.id] : undefined
    return value ? { id: where.id, value } : null
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

const mockCreateForFeature = jest.fn(async () => undefined)
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: mockCreateForFeature }),
}))

jest.mock('../../lib/paymentOperationKeys', () => {
  const actual = jest.requireActual('../../lib/paymentOperationKeys')
  return {
    ...actual,
    findDocumentCreationKey: jest.fn(async () => null),
    recordDocumentCreationKey: jest.fn(async () => undefined),
    restoreDocumentCreationKey: jest.fn(async () => undefined),
    markDocumentCreationKeysRemoved: jest.fn(async () => undefined),
  }
})


const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const TEST_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const TEST_ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const RECORDED_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const DRAFT_ENTRY_ID = 'f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1'
const CONFIRMED_ENTRY_ID = 'f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2'
const CANCELED_ENTRY_ID = 'f3f3f3f3-f3f3-4f3f-8f3f-f3f3f3f3f3f3'

const mockedFind = findDocumentCreationKey as jest.MockedFunction<typeof findDocumentCreationKey>

function buildHarness() {
  let inTransaction = false
  const created: Array<Record<string, unknown>> = []
  const em: Record<string, unknown> = {}
  Object.assign(em, {
    fork: () => em,
    create: (_entity: unknown, data: Record<string, unknown>) => {
      const record = { ...data }
      created.push(record)
      return record
    },
    persist: () => undefined,
    find: async () => [],
    findOne: async () => null,
    nativeDelete: async () => 0,
    remove: jest.fn(),
    flush: async () => undefined,
    isInTransaction: () => inTransaction,
    begin: async () => { inTransaction = true },
    commit: async () => { inTransaction = false },
    rollback: async () => { inTransaction = false },
    getReference: (_entity: unknown, id: unknown) => ({ id }),
  })
  const emit = jest.fn(async () => undefined)
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({
    em: asValue(em),
    dataEngine: asValue({}),
    eventBus: asValue({ emit, emitEvent: jest.fn(async () => undefined) }),
    salesCalculationService: asValue(new DefaultSalesCalculationService(null)),
    salesDocumentNumberGenerator: asValue({ generate: jest.fn(async () => ({ number: 'DOC-1' })) }),
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: TEST_ORG_ID,
    organizationIds: [TEST_ORG_ID],
  }
  const createdOrder = () => created.find((record) => record.orderNumber === 'DOC-1' && 'paidTotalAmount' in record)
  return { ctx, createdOrder, emit }
}

const line = {
  name: 'Item',
  currencyCode: 'USD',
  quantity: 1,
  unitPriceNet: 100,
  unitPriceGross: 100,
  taxRate: 0,
  discountAmount: 0,
  discountPercent: 0,
}

function buildInput(extra: Record<string, unknown> = {}) {
  return {
    organizationId: TEST_ORG_ID,
    tenantId: TEST_TENANT_ID,
    currencyCode: 'USD',
    lines: [line],
    ...extra,
  }
}

type CreateResult = { orderId?: string; duplicate?: true }

function createHandler() {
  const handler = commandRegistry.get<unknown, CreateResult>('sales.orders.create') as CommandHandler<unknown, CreateResult> | undefined
  expect(handler).toBeTruthy()
  return handler!
}

describe('sales.orders.create — suppressStaffNotification', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockedFind.mockResolvedValue(null)
    emitSalesEventMock.mockResolvedValue(undefined)
  })

  it('notifies at create without the flag, exactly as before', async () => {
    const { ctx, createdOrder, emit } = buildHarness()

    await createHandler().execute(buildInput({ statusEntryId: DRAFT_ENTRY_ID }) as never, ctx)

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(
      'sales.order.staff_notification.requested',
      expect.objectContaining({
        orderNumber: 'DOC-1',
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
      }),
      { persistent: true, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
    )
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    expect(createdOrder()?.staffNotificationDeferred).toBeUndefined()
  })

  it('defers the notification of a suppressed draft and records it on the order', async () => {
    const { ctx, createdOrder, emit } = buildHarness()

    await createHandler().execute(
      buildInput({ statusEntryId: DRAFT_ENTRY_ID, suppressStaffNotification: true }) as never,
      ctx,
    )

    expect(emit).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    expect(createdOrder()?.staffNotificationDeferred).toBe(true)
  })

  it('defers the notification of a suppressed order created without a status', async () => {
    const { ctx, createdOrder, emit } = buildHarness()

    await createHandler().execute(buildInput({ suppressStaffNotification: true }) as never, ctx)

    expect(emit).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    expect(createdOrder()?.staffNotificationDeferred).toBe(true)
  })

  it('notifies at create when a suppressed order is created confirmed: that is its first confirmation', async () => {
    const { ctx, createdOrder, emit } = buildHarness()

    await createHandler().execute(
      buildInput({ statusEntryId: CONFIRMED_ENTRY_ID, suppressStaffNotification: true }) as never,
      ctx,
    )

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(
      'sales.order.staff_notification.requested',
      expect.objectContaining({ orderNumber: 'DOC-1', tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID }),
      { persistent: true, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
    )
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    expect(createdOrder()?.staffNotificationDeferred).toBeUndefined()
  })

  it('keeps the sales.order.created CRUD event either way', async () => {
    const { ctx } = buildHarness()
    const { emitCrudSideEffects } = jest.requireMock('@open-mercato/shared/lib/commands/helpers') as {
      emitCrudSideEffects: jest.Mock
    }

    await createHandler().execute(
      buildInput({ statusEntryId: DRAFT_ENTRY_ID, suppressStaffNotification: true }) as never,
      ctx,
    )

    expect(emitCrudSideEffects).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'created', events: expect.anything() }),
    )
  })

  it('mints a transition id for an order created as cancelled and carries it on sales.order.cancelled', async () => {
    const { ctx, createdOrder } = buildHarness()

    await createHandler().execute(buildInput({ statusEntryId: CANCELED_ENTRY_ID }) as never, ctx)

    const transitionId = createdOrder()?.cancellationTransitionId
    expect(transitionId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/))
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.cancelled',
      expect.objectContaining({ previousStatus: null, status: 'canceled', transitionId }),
      expect.objectContaining({ persistent: true }),
    )
  })

  it('notifies nothing on a creation-key replay', async () => {
    const { ctx, emit } = buildHarness()
    mockedFind.mockResolvedValue({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
      creationKey: 'checkout:attempt-1',
      documentKind: 'order',
      documentId: RECORDED_ID,
      state: 'created',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as Awaited<ReturnType<typeof findDocumentCreationKey>>)

    const result = await createHandler().execute(
      buildInput({ creationKey: 'checkout:attempt-1', suppressStaffNotification: true }) as never,
      ctx,
    )

    expect(result).toEqual({ orderId: RECORDED_ID, duplicate: true })
    expect(emit).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })
})

describe('sales.orders.create redo — restores the undone order, not a new one (#13308)', () => {
  const LOGGED_LINE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const loggedLine = { ...line, id: LOGGED_LINE_ID, lineNumber: 1, kind: 'product' }

  beforeAll(async () => {
    await import('../documents')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockedFind.mockResolvedValue(null)
    emitSalesEventMock.mockResolvedValue(undefined)
  })

  async function redo(statusEntryId: string) {
    const { ctx, createdOrder, emit } = buildHarness()
    const input = buildInput({ statusEntryId })
    const result = await createHandler().redo!({
      input: input as never,
      ctx,
      logEntry: {
        payload: {
          undo: {
            after: { order: { id: RECORDED_ID, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID, orderNumber: 'DOC-1', currencyCode: 'USD' }, lines: [loggedLine] },
            lineIds: [LOGGED_LINE_ID],
          },
        },
      } as never,
    })
    return { result, order: createdOrder(), emit }
  }

  it.each([
    ['confirmed', CONFIRMED_ENTRY_ID, ['sales.order.revived', 'sales.order.confirmed']],
    ['draft', DRAFT_ENTRY_ID, ['sales.order.revived']],
    ['canceled', CANCELED_ENTRY_ID, ['sales.order.cancelled']],
  ])('a %s order emits what the undo of a delete emits', async (status, statusEntryId, expected) => {
    const { result } = await redo(statusEntryId)

    expect(result).toMatchObject({ orderId: RECORDED_ID })
    expect(emitSalesEventMock.mock.calls.map(([eventId]) => eventId)).toEqual(expected)
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      expected[0],
      expect.objectContaining({ orderId: RECORDED_ID, previousStatus: null, status }),
      expect.objectContaining({ persistent: true, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID }),
    )
  })

  it('sends no staff notification and no sales.order.created CRUD event, but re-indexes the order', async () => {
    const { emitCrudSideEffects } = jest.requireMock('@open-mercato/shared/lib/commands/helpers') as {
      emitCrudSideEffects: jest.Mock
    }

    const { emit } = await redo(CONFIRMED_ENTRY_ID)

    expect(emit).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
    const orderSideEffect = emitCrudSideEffects.mock.calls
      .map(([args]) => args as Record<string, unknown>)
      .find((args) => (args.indexer as { entityType?: string } | undefined)?.entityType === 'sales.sales_order')
    expect(orderSideEffect).toMatchObject({ action: 'created', identifiers: expect.objectContaining({ id: RECORDED_ID }) })
    expect(orderSideEffect?.events).toBeUndefined()
  })

  it('keeps the deferred staff notification of a suppressed draft for its first confirmation', async () => {
    const { ctx, createdOrder, emit } = buildHarness()
    await createHandler().redo!({
      input: buildInput({ statusEntryId: DRAFT_ENTRY_ID, suppressStaffNotification: true }) as never,
      ctx,
      logEntry: {
        payload: {
          undo: {
            after: { order: { id: RECORDED_ID, tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID, orderNumber: 'DOC-1', currencyCode: 'USD' }, lines: [loggedLine] },
            lineIds: [LOGGED_LINE_ID],
          },
        },
      } as never,
    })

    expect(createdOrder()?.staffNotificationDeferred).toBe(true)
    expect(emit).not.toHaveBeenCalled()
    expect(mockCreateForFeature).not.toHaveBeenCalled()
  })
})
