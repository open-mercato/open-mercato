/** @jest-environment node */

/**
 * The payment and shipment dialogs can change the order status in the same request
 * (`documentStatusEntryId`). Those writes emit the same order lifecycle events as
 * `sales.orders.update`, after their transaction commits.
 */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrderLine } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ locale: 'en', dict: {}, t: (key: string) => key, translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn().mockResolvedValue(null),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: jest.fn().mockResolvedValue({}) }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({ emitCrudSideEffects: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({ invalidateCrudCache: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({ setRecordCustomFields: jest.fn().mockResolvedValue(undefined) }))
jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: jest.fn().mockReturnValue({ createForFeature: jest.fn().mockResolvedValue(undefined) }),
}))
jest.mock('../../notifications', () => ({ notificationTypes: [] }))

jest.mock('../../lib/dictionaries', () => ({
  resolveDictionaryEntryValue: jest.fn(async (_em: unknown, id: string | null) => {
    if (id === '99999999-9999-4999-8999-999999999999') return 'canceled'
    if (id === '66666666-6666-4666-8666-666666666666') return 'confirmed'
    if (id === '88888888-8888-4888-8888-888888888888') return 'shipped'
    if (id === '77777777-7777-4777-8777-777777777777') return 'received'
    return null
  }),
}))

jest.mock('../../lib/orderCancellationGuard', () => ({
  ...jest.requireActual('../../lib/orderCancellationGuard'),
  assertOrderCanBeCancelled: jest.fn().mockResolvedValue(undefined),
}))

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const CANCELED_ENTRY_ID = '99999999-9999-4999-8999-999999999999'
const CONFIRMED_ENTRY_ID = '66666666-6666-4666-8666-666666666666'
const SHIPPED_ENTRY_ID = '88888888-8888-4888-8888-888888888888'
const RECEIVED_ENTRY_ID = '77777777-7777-4777-8777-777777777777'

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PAYMENT_ID = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const SHIPMENT_ID = 'eeeeeeee-eeee-4eee-aeee-eeeeeeeeeeee'
const LINE_ID = 'ffffffff-ffff-4fff-afff-ffffffffffff'
const TRUSTED_OPTIONS = { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID }
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

function makeOrder(status: string) {
  return {
    id: ORDER_ID,
    orderNumber: 'ORDER-7',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    status,
    currencyCode: 'USD',
    paidTotalAmount: '0',
    refundedTotalAmount: '0',
    grandTotalGrossAmount: '100',
    updatedAt: new Date('2026-12-01T10:00:00.000Z'),
    deletedAt: null,
  }
}

function buildRowLockQuery() {
  const query: Record<string, jest.Mock> = {}
  for (const method of ['selectFrom', 'select', 'where', 'forNoKeyUpdate', 'forUpdate']) {
    query[method] = jest.fn(() => query)
  }
  query.executeTakeFirst = jest.fn().mockResolvedValue({ id: ORDER_ID })
  query.execute = jest.fn().mockResolvedValue([])
  return query
}

function buildTx(timeline: string[]) {
  return {
    getKysely: jest.fn(() => buildRowLockQuery()),
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data, id: data.id ?? 'new-id' })),
    persist: jest.fn(),
    remove: jest.fn(),
    nativeUpdate: jest.fn().mockResolvedValue(1),
    nativeDelete: jest.fn().mockResolvedValue(0),
    flush: jest.fn(async () => {
      timeline.push('flush')
    }),
    getReference: jest.fn((_entity: unknown, id: unknown) => ({ id })),
  }
}

function buildCtx(timeline: string[], options: { failCommit?: boolean } = {}) {
  const tx = buildTx(timeline)
  const em = {
    ...buildTx(timeline),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => {
      const result = await callback(tx)
      if (options.failCommit) {
        timeline.push('rollback')
        throw new Error('[internal] commit failed')
      }
      timeline.push('commit')
      return result
    }),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return { fork: jest.fn().mockReturnValue(em) }
      if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
      return {}
    }),
  }
  return {
    container,
    auth: { sub: '11111111-1111-4111-8111-111111111111', tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    request: {} as Request,
    organizationScope: null,
  } as never
}

function emittedIds(): string[] {
  return emitSalesEventMock.mock.calls.map((call) => call[0] as string)
}

async function run(
  commandId: string,
  input: Record<string, unknown>,
  timeline: string[],
  options: { failCommit?: boolean } = {},
) {
  emitSalesEventMock.mockImplementation(async (eventId: unknown) => {
    timeline.push(`emit:${String(eventId)}`)
  })
  await commandRegistry.get(commandId)!.execute!(input, buildCtx(timeline, options))
}

describe('order lifecycle events from payment and shipment status writes', () => {
  beforeAll(async () => {
    await import('../payments')
    await import('../shipments')
  })

  beforeEach(() => {
    emitSalesEventMock.mockReset()
    ;(findOneWithDecryption as jest.Mock).mockReset()
    ;(findWithDecryption as jest.Mock).mockReset()
    ;(findWithDecryption as jest.Mock).mockResolvedValue([])
  })

  it('sales.payments.create that cancels the order emits a persistent sales.order.cancelled after commit', async () => {
    const order = makeOrder('confirmed')
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(order)
    const timeline: string[] = []

    await run(
      'sales.payments.create',
      { ...scope, orderId: ORDER_ID, amount: 40, currencyCode: 'USD', statusEntryId: RECEIVED_ENTRY_ID, documentStatusEntryId: CANCELED_ENTRY_ID },
      timeline,
    )

    expect(order.status).toBe('canceled')
    expect(emittedIds()).toEqual(['sales.order.cancelled'])
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.cancelled',
      expect.objectContaining({ orderId: ORDER_ID, previousStatus: 'confirmed', status: 'canceled', tenantId: TENANT_ID, organizationId: ORG_ID }),
      TRUSTED_OPTIONS,
    )
    expect(timeline.indexOf('commit')).toBeLessThan(timeline.indexOf('emit:sales.order.cancelled'))
  })

  it('sales.payments.update that revives a cancelled order emits sales.order.revived and sales.order.confirmed', async () => {
    const order = makeOrder('canceled')
    const payment = { id: PAYMENT_ID, ...scope, order, status: 'received', amount: '40', capturedAmount: '0', refundedAmount: '0' }
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) =>
      where?.id === PAYMENT_ID ? payment : order,
    )
    const timeline: string[] = []

    await run('sales.payments.update', { ...scope, id: PAYMENT_ID, documentStatusEntryId: CONFIRMED_ENTRY_ID }, timeline)

    expect(order.status).toBe('confirmed')
    expect(emittedIds()).toEqual(['sales.order.revived', 'sales.order.confirmed'])
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.revived',
      expect.objectContaining({ previousStatus: 'canceled', status: 'confirmed' }),
      TRUSTED_OPTIONS,
    )
    expect(timeline.indexOf('commit')).toBeLessThan(timeline.indexOf('emit:sales.order.revived'))
  })

  it('sales.shipments.create that confirms the order emits sales.order.confirmed after commit', async () => {
    const order = makeOrder('draft')
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(order)
    const line = { id: LINE_ID, lineNumber: 1, quantity: '2', serviceId: null, order }
    ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) =>
      entity === SalesOrderLine ? [line] : [],
    )
    const timeline: string[] = []

    await run(
      'sales.shipments.create',
      {
        ...scope,
        orderId: ORDER_ID,
        statusEntryId: SHIPPED_ENTRY_ID,
        documentStatusEntryId: CONFIRMED_ENTRY_ID,
        items: [{ orderLineId: LINE_ID, quantity: 1 }],
      },
      timeline,
    )

    expect(order.status).toBe('confirmed')
    expect(emittedIds()).toEqual(['sales.order.confirmed'])
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.confirmed',
      expect.objectContaining({ previousStatus: 'draft', status: 'confirmed' }),
      TRUSTED_OPTIONS,
    )
    expect(timeline.indexOf('commit')).toBeLessThan(timeline.indexOf('emit:sales.order.confirmed'))
  })

  it('sales.shipments.update that cancels the order emits sales.order.cancelled', async () => {
    const order = makeOrder('confirmed')
    const shipment = { id: SHIPMENT_ID, ...scope, order, status: 'shipped', deletedAt: null }
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) =>
      where?.id === SHIPMENT_ID ? shipment : order,
    )
    const timeline: string[] = []

    await run('sales.shipments.update', { ...scope, id: SHIPMENT_ID, documentStatusEntryId: CANCELED_ENTRY_ID }, timeline)

    expect(order.status).toBe('canceled')
    expect(emittedIds()).toEqual(['sales.order.cancelled'])
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.cancelled',
      expect.objectContaining({ previousStatus: 'confirmed', status: 'canceled' }),
      TRUSTED_OPTIONS,
    )
    expect(timeline.indexOf('commit')).toBeLessThan(timeline.indexOf('emit:sales.order.cancelled'))
  })

  it.each([
    ['sales.payments.create', () => ({ ...scope, orderId: ORDER_ID, amount: 40, currencyCode: 'USD', documentStatusEntryId: CANCELED_ENTRY_ID })],
    ['sales.payments.update', () => ({ ...scope, id: PAYMENT_ID, documentStatusEntryId: CANCELED_ENTRY_ID })],
    ['sales.shipments.create', () => ({ ...scope, orderId: ORDER_ID, documentStatusEntryId: CANCELED_ENTRY_ID, items: [{ orderLineId: LINE_ID, quantity: 1 }] })],
    ['sales.shipments.update', () => ({ ...scope, id: SHIPMENT_ID, documentStatusEntryId: CANCELED_ENTRY_ID })],
  ])('%s emits nothing when the transaction fails after the status write', async (commandId, buildInput) => {
    const order = makeOrder('confirmed')
    const payment = { id: PAYMENT_ID, ...scope, order, status: 'received', amount: '40', capturedAmount: '0', refundedAmount: '0' }
    const shipment = { id: SHIPMENT_ID, ...scope, order, status: 'shipped', deletedAt: null }
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) => {
      if (where?.id === PAYMENT_ID) return payment
      if (where?.id === SHIPMENT_ID) return shipment
      return order
    })
    const line = { id: LINE_ID, lineNumber: 1, quantity: '2', serviceId: null, order }
    ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) =>
      entity === SalesOrderLine ? [line] : [],
    )
    const timeline: string[] = []

    await expect(run(commandId, buildInput(), timeline, { failCommit: true })).rejects.toThrow('[internal] commit failed')

    expect(order.status).toBe('canceled')
    expect(timeline).toContain('rollback')
    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  it('emits nothing when a payment does not touch the order status', async () => {
    const order = makeOrder('confirmed')
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(order)

    await run('sales.payments.create', { ...scope, orderId: ORDER_ID, amount: 40, currencyCode: 'USD' }, [])

    expect(order.status).toBe('confirmed')
    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  describe('transition state on the payment and shipment status writes', () => {
    const createdTypeDef = jest
      .requireActual<typeof import('../../notifications')>('../../notifications')
      .notificationTypes.find((type) => type.type === 'sales.order.created')!
    const mockedNotifications = jest.requireMock('../../notifications') as { notificationTypes: unknown[] }
    const notificationService = jest.requireMock('../../../notifications/lib/notificationService') as {
      resolveNotificationService: jest.Mock
    }
    let createForFeature: jest.Mock

    beforeEach(() => {
      mockedNotifications.notificationTypes.splice(0, mockedNotifications.notificationTypes.length, createdTypeDef)
      createForFeature = jest.fn().mockResolvedValue(undefined)
      notificationService.resolveNotificationService.mockReturnValue({ createForFeature })
    })

    afterAll(() => {
      mockedNotifications.notificationTypes.splice(0, mockedNotifications.notificationTypes.length)
    })

    it('sales.payments.create that cancels the order mints a transition id and carries it on the event', async () => {
      const order: Record<string, unknown> = { ...makeOrder('confirmed'), cancellationTransitionId: null }
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(order)

      await run(
        'sales.payments.create',
        { ...scope, orderId: ORDER_ID, amount: 40, currencyCode: 'USD', documentStatusEntryId: CANCELED_ENTRY_ID },
        [],
      )

      expect(order.cancellationTransitionId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/))
      expect(emitSalesEventMock).toHaveBeenCalledWith(
        'sales.order.cancelled',
        expect.objectContaining({ transitionId: order.cancellationTransitionId }),
        TRUSTED_OPTIONS,
      )
      expect(createForFeature).not.toHaveBeenCalled()
    })

    it.each([
      ['sales.payments.update'],
      ['sales.shipments.update'],
    ])('%s that cancels the order mints a transition id and carries it on the event', async (commandId) => {
      const order: Record<string, unknown> = { ...makeOrder('confirmed'), cancellationTransitionId: null }
      const payment = { id: PAYMENT_ID, ...scope, order, status: 'received', amount: '40', capturedAmount: '0', refundedAmount: '0' }
      const shipment = { id: SHIPMENT_ID, ...scope, order, status: 'shipped', deletedAt: null }
      ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) => {
        if (where?.id === PAYMENT_ID) return payment
        if (where?.id === SHIPMENT_ID) return shipment
        return order
      })
      const id = commandId === 'sales.payments.update' ? PAYMENT_ID : SHIPMENT_ID

      await run(commandId, { ...scope, id, documentStatusEntryId: CANCELED_ENTRY_ID }, [])

      expect(order.status).toBe('canceled')
      expect(order.cancellationTransitionId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/))
      expect(emitSalesEventMock).toHaveBeenCalledWith(
        'sales.order.cancelled',
        expect.objectContaining({ transitionId: order.cancellationTransitionId }),
        TRUSTED_OPTIONS,
      )
    })

    it('sales.shipments.create that confirms a deferred draft sends the owed staff notification once', async () => {
      const order: Record<string, unknown> = { ...makeOrder('draft'), staffNotificationDeferred: true }
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(order)
      const line = { id: LINE_ID, lineNumber: 1, quantity: '2', serviceId: null, order }
      ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) =>
        entity === SalesOrderLine ? [line] : [],
      )
      const timeline: string[] = []

      await run(
        'sales.shipments.create',
        { ...scope, orderId: ORDER_ID, documentStatusEntryId: CONFIRMED_ENTRY_ID, items: [{ orderLineId: LINE_ID, quantity: 1 }] },
        timeline,
      )

      expect(order.staffNotificationDeferred).toBe(false)
      expect(createForFeature).toHaveBeenCalledTimes(1)
      expect(createForFeature).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'sales.order.created', sourceEntityId: ORDER_ID }),
        { tenantId: TENANT_ID, organizationId: ORG_ID },
      )
    })

    it('sales.payments.update that revives a deferred cancelled order to confirmed notifies once', async () => {
      const order: Record<string, unknown> = { ...makeOrder('canceled'), staffNotificationDeferred: true }
      const payment = { id: PAYMENT_ID, ...scope, order, status: 'received', amount: '40', capturedAmount: '0', refundedAmount: '0' }
      ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) =>
        where?.id === PAYMENT_ID ? payment : order,
      )

      await run('sales.payments.update', { ...scope, id: PAYMENT_ID, documentStatusEntryId: CONFIRMED_ENTRY_ID }, [])

      expect(order.staffNotificationDeferred).toBe(false)
      expect(createForFeature).toHaveBeenCalledTimes(1)
    })

    it('notifies nothing when the transaction fails after a confirming status write', async () => {
      const order: Record<string, unknown> = { ...makeOrder('draft'), staffNotificationDeferred: true }
      const shipment = { id: SHIPMENT_ID, ...scope, order, status: 'shipped', deletedAt: null }
      ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, _entity: unknown, where: { id?: string }) =>
        where?.id === SHIPMENT_ID ? shipment : order,
      )

      await expect(
        run('sales.shipments.update', { ...scope, id: SHIPMENT_ID, documentStatusEntryId: CONFIRMED_ENTRY_ID }, [], { failCommit: true }),
      ).rejects.toThrow('[internal] commit failed')

      expect(createForFeature).not.toHaveBeenCalled()
    })
  })
})
