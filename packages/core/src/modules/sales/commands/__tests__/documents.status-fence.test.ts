/** @jest-environment node */

/**
 * The transition fence of `sales.orders.update` (checkout spec §7.3 "Transition fencing" and
 * "Durable cancellation event"): `expectedStatusEntryId` is compared with the status read under
 * the order row lock, before the `beforeTransactionalWrite` hook and any write.
 */

import { createContainer, asValue, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { SalesNote, SalesOrder } from '../../data/entities'
import type { DocumentUpdateInput } from '../documents'
import { createSalesDocumentLockKyselyFixture } from './salesDocumentLockFixture'
import '../documents'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string) => key,
  }),
}))

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const createForFeatureMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: createForFeatureMock }),
}))

const invalidateCrudCacheMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('@open-mercato/shared/lib/crud/cache', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/cache')
  return { ...actual, invalidateCrudCache: (...args: unknown[]) => invalidateCrudCacheMock(...args) }
})

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const DRAFT_ENTRY_ID = '44444444-4444-4444-8444-444444444444'
const CANCELED_ENTRY_ID = '55555555-5555-4555-8555-555555555555'
const CONFIRMED_ENTRY_ID = '66666666-6666-4666-8666-666666666666'
const ON_HOLD_ENTRY_ID = '99999999-9999-4999-8999-999999999999'
const UNKNOWN_ENTRY_ID = '77777777-7777-4777-8777-777777777777'
const STORED_TRANSITION_ID = '88888888-8888-4888-8888-888888888888'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const DICTIONARY_ENTRIES: Record<string, string> = {
  [DRAFT_ENTRY_ID]: 'draft',
  [CANCELED_ENTRY_ID]: 'canceled',
  [CONFIRMED_ENTRY_ID]: 'confirmed',
  [ON_HOLD_ENTRY_ID]: 'on_hold',
}

const trustedOptions = { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID }
const enqueueOnlyOptions = { ...trustedOptions, deliverInline: false }

type OrderRecord = Record<string, unknown> & { status: string; statusEntryId: string }

function makeOrder(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: ORDER_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    orderNumber: 'O-1',
    status: 'draft',
    statusEntryId: DRAFT_ENTRY_ID,
    cancellationTransitionId: null,
    staffNotificationDeferred: false,
    paidTotalAmount: '0',
    refundedTotalAmount: '0',
    grandTotalGrossAmount: '10',
    currencyCode: 'USD',
    customerEntityId: null,
    customerContactId: null,
    customerSnapshot: null,
    billingAddressId: null,
    shippingAddressId: null,
    billingAddressSnapshot: null,
    shippingAddressSnapshot: null,
    shippingMethodId: null,
    shippingMethodCode: null,
    shippingMethodSnapshot: null,
    paymentMethodId: null,
    paymentMethodCode: null,
    paymentMethodSnapshot: null,
    comments: null,
    internalNotes: null,
    metadata: null,
    deletedAt: null,
    ...overrides,
  }
}

function makeEm(order: OrderRecord, timeline: string[]) {
  const lockFixture = createSalesDocumentLockKyselyFixture(ORDER_ID)
  const lockQuery = lockFixture.selectFrom()
  const originalExecuteTakeFirst = lockQuery.executeTakeFirst
  lockQuery.executeTakeFirst = async () => {
    timeline.push('row-lock')
    return originalExecuteTakeFirst()
  }
  const em: Record<string, unknown> = {
    getKysely: () => lockFixture,
    findOne: jest.fn(async (requested: unknown, where: { id?: string; tenantId?: string } | undefined) => {
      if (requested === SalesOrder) return order
      if (requested === DictionaryEntry) {
        const value = DICTIONARY_ENTRIES[where?.id ?? '']
        return value ? { id: where?.id, value, tenantId: where?.tenantId } : null
      }
      return null
    }),
    find: jest.fn(async () => []),
    create: jest.fn((entityClass: unknown, data: unknown) => {
      if (entityClass === SalesNote) timeline.push('note')
      return data
    }),
    persist: jest.fn(),
    remove: jest.fn(),
    nativeDelete: jest.fn(async () => 0),
    getReference: jest.fn((_entityClass: unknown, id: string) => ({ id })),
    flush: jest.fn(async () => {}),
    begin: jest.fn(async () => {
      timeline.push('begin')
    }),
    commit: jest.fn(async () => {
      timeline.push('commit')
    }),
    rollback: jest.fn(async () => {
      timeline.push('rollback')
    }),
  }
  em.fork = () => em
  return em
}

function makeCtx(em: unknown, beforeTransactionalWrite?: (em: unknown, input?: unknown) => Promise<void>) {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  const markOrmEntityChange = jest.fn()
  const flushOrmEntityChanges = jest.fn(async () => undefined)
  container.register({
    em: asValue(em),
    dataEngine: asValue({ markOrmEntityChange, flushOrmEntityChanges }),
  })
  return {
    ctx: {
      container,
      auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' },
      selectedOrganizationId: ORG_ID,
      organizationScope: null,
      organizationIds: null,
      beforeTransactionalWrite,
    } as never,
    markOrmEntityChange,
    flushOrmEntityChanges,
  }
}

function updateHandler() {
  const handler = commandRegistry.get<DocumentUpdateInput, { order: SalesOrder }>('sales.orders.update')
  if (!handler) throw new Error('[internal] sales.orders.update is not registered')
  return handler
}

function emittedIds(): string[] {
  return emitSalesEventMock.mock.calls.map((call) => call[0] as string)
}

beforeEach(() => {
  emitSalesEventMock.mockReset()
  emitSalesEventMock.mockResolvedValue(undefined)
  createForFeatureMock.mockReset()
  invalidateCrudCacheMock.mockClear()
})

describe('sales.orders.update — without expectedStatusEntryId', () => {
  it('cancels and emits exactly as before: the default persistent emit, no new answer', async () => {
    const order = makeOrder({ status: 'confirmed', statusEntryId: CONFIRMED_ENTRY_ID })
    const em = makeEm(order, [])

    await updateHandler().execute({ id: ORDER_ID, statusEntryId: CANCELED_ENTRY_ID }, makeCtx(em).ctx)

    expect(order.status).toBe('canceled')
    expect(emitSalesEventMock).toHaveBeenCalledTimes(1)
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.cancelled',
      expect.objectContaining({ previousStatus: 'confirmed', status: 'canceled', transitionId: order.cancellationTransitionId }),
      trustedOptions,
    )
    expect(order.cancellationTransitionId).toMatch(UUID_PATTERN)
  })
})

describe('sales.orders.update — matching fence', () => {
  it('confirms a draft and keeps the default emit for sales.order.confirmed', async () => {
    const order = makeOrder()
    const em = makeEm(order, [])

    await updateHandler().execute(
      { id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
      makeCtx(em).ctx,
    )

    expect(order.status).toBe('confirmed')
    expect(emittedIds()).toEqual(['sales.order.confirmed'])
    expect(emitSalesEventMock.mock.calls[0][2]).toEqual(trustedOptions)
  })

  it('cancels a draft and enqueues sales.order.cancelled enqueue-only with a fresh transition id', async () => {
    const timeline: string[] = []
    const order = makeOrder()
    const em = makeEm(order, timeline)
    emitSalesEventMock.mockImplementation(async (eventId: unknown) => {
      timeline.push(`emit:${String(eventId)}`)
    })

    await updateHandler().execute(
      { id: ORDER_ID, statusEntryId: CANCELED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
      makeCtx(em).ctx,
    )

    expect(order.status).toBe('canceled')
    expect(order.cancellationTransitionId).toMatch(UUID_PATTERN)
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.cancelled',
      expect.objectContaining({
        orderId: ORDER_ID,
        previousStatus: 'draft',
        status: 'canceled',
        transitionId: order.cancellationTransitionId,
      }),
      enqueueOnlyOptions,
    )
    expect(timeline.indexOf('commit')).toBeLessThan(timeline.indexOf('emit:sales.order.cancelled'))
  })

  it('answers 503 after the commit and the other effects when the cancellation enqueue is refused', async () => {
    const timeline: string[] = []
    const order = makeOrder()
    const em = makeEm(order, timeline)
    emitSalesEventMock.mockRejectedValueOnce(new Error('[internal] queue unavailable'))
    const { ctx, markOrmEntityChange, flushOrmEntityChanges } = makeCtx(em)

    await expect(
      updateHandler().execute(
        { id: ORDER_ID, statusEntryId: CANCELED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
        ctx,
      ),
    ).rejects.toMatchObject({
      status: 503,
      body: { code: 'order_event_not_enqueued', error: 'sales.documents.errors.order_event_not_enqueued' },
    })

    expect(timeline).toContain('commit')
    expect(timeline).not.toContain('rollback')
    expect(order.status).toBe('canceled')
    expect(order.cancellationTransitionId).toMatch(UUID_PATTERN)
    expect(markOrmEntityChange).toHaveBeenCalled()
    expect(flushOrmEntityChanges).toHaveBeenCalledTimes(1)
    expect(invalidateCrudCacheMock).toHaveBeenCalledTimes(1)
  })
})

describe('sales.orders.update — fence mismatch', () => {
  it('answers 409 with the locked status and writes, emits, notifies and hooks nothing', async () => {
    const timeline: string[] = []
    const order = makeOrder({ status: 'confirmed', statusEntryId: CONFIRMED_ENTRY_ID, staffNotificationDeferred: true })
    const em = makeEm(order, timeline)
    const hook = jest.fn(async () => undefined)
    const { ctx, markOrmEntityChange } = makeCtx(em, hook)

    await expect(
      updateHandler().execute(
        { id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
        ctx,
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: {
        code: 'order_status_conflict',
        error: 'sales.documents.errors.order_status_conflict',
        currentStatus: 'confirmed',
        currentStatusEntryId: CONFIRMED_ENTRY_ID,
      },
    })

    expect(hook).not.toHaveBeenCalled()
    expect(timeline).toEqual(['begin', 'row-lock', 'rollback'])
    expect(emitSalesEventMock).not.toHaveBeenCalled()
    expect(createForFeatureMock).not.toHaveBeenCalled()
    expect(markOrmEntityChange).not.toHaveBeenCalled()
    expect(invalidateCrudCacheMock).not.toHaveBeenCalled()
    expect(order.staffNotificationDeferred).toBe(true)
  })

  it('answers 409 for a cancel that lost to a confirm and emits no cancellation', async () => {
    const order = makeOrder({ status: 'confirmed', statusEntryId: CONFIRMED_ENTRY_ID })
    const em = makeEm(order, [])

    await expect(
      updateHandler().execute(
        { id: ORDER_ID, statusEntryId: CANCELED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
        makeCtx(em).ctx,
      ),
    ).rejects.toMatchObject({ status: 409, body: { currentStatus: 'confirmed' } })

    expect(order.status).toBe('confirmed')
    expect(order.cancellationTransitionId).toBeNull()
    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  it('replays the cancellation of an already cancelled order under the lock, then answers 409', async () => {
    const timeline: string[] = []
    const order = makeOrder({
      status: 'canceled',
      statusEntryId: CANCELED_ENTRY_ID,
      cancellationTransitionId: STORED_TRANSITION_ID,
    })
    const em = makeEm(order, timeline)
    emitSalesEventMock.mockImplementation(async (eventId: unknown) => {
      timeline.push(`emit:${String(eventId)}`)
    })

    await expect(
      updateHandler().execute(
        { id: ORDER_ID, statusEntryId: CANCELED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
        makeCtx(em).ctx,
      ),
    ).rejects.toMatchObject({ status: 409, body: { code: 'order_status_conflict', currentStatus: 'canceled' } })

    expect(emitSalesEventMock).toHaveBeenCalledTimes(1)
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.cancelled',
      {
        id: ORDER_ID,
        orderId: ORDER_ID,
        orderNumber: 'O-1',
        previousStatus: 'draft',
        status: 'canceled',
        transitionId: STORED_TRANSITION_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      },
      enqueueOnlyOptions,
    )
    expect(timeline).toEqual(['begin', 'row-lock', 'emit:sales.order.cancelled', 'rollback'])
    expect(order.cancellationTransitionId).toBe(STORED_TRANSITION_ID)
  })

  it('answers 503 when the replay enqueue is refused', async () => {
    const order = makeOrder({ status: 'canceled', statusEntryId: CANCELED_ENTRY_ID })
    const em = makeEm(order, [])
    emitSalesEventMock.mockRejectedValueOnce(new Error('[internal] queue unavailable'))

    await expect(
      updateHandler().execute(
        { id: ORDER_ID, statusEntryId: CANCELED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
        makeCtx(em).ctx,
      ),
    ).rejects.toMatchObject({ status: 503, body: { code: 'order_event_not_enqueued' } })
  })

  it('replays nothing when a confirm finds the order cancelled', async () => {
    const order = makeOrder({ status: 'canceled', statusEntryId: CANCELED_ENTRY_ID })
    const em = makeEm(order, [])

    await expect(
      updateHandler().execute(
        { id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
        makeCtx(em).ctx,
      ),
    ).rejects.toMatchObject({ status: 409, body: { currentStatus: 'canceled' } })

    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  it('answers the existing 400 for an unknown expected status entry', async () => {
    const order = makeOrder()
    const em = makeEm(order, [])

    await expect(
      updateHandler().execute(
        { id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID, expectedStatusEntryId: UNKNOWN_ENTRY_ID },
        makeCtx(em).ctx,
      ),
    ).rejects.toMatchObject({ status: 400 })

    expect(order.status).toBe('draft')
    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })
})

describe('sales.orders.update — deferred staff notification', () => {
  it('sends the owed notification once, from the call that confirms the order', async () => {
    const order = makeOrder({ staffNotificationDeferred: true })
    const em = makeEm(order, [])

    await updateHandler().execute(
      { id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
      makeCtx(em).ctx,
    )

    expect(order.staffNotificationDeferred).toBe(false)
    expect(createForFeatureMock).toHaveBeenCalledTimes(1)
    expect(createForFeatureMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sales.order.created', sourceEntityId: ORDER_ID }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('sends it once across confirm, on_hold and confirm again, fenced or not', async () => {
    const order = makeOrder({ staffNotificationDeferred: true })
    const em = makeEm(order, [])

    await updateHandler().execute(
      { id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
      makeCtx(em).ctx,
    )
    await updateHandler().execute({ id: ORDER_ID, statusEntryId: ON_HOLD_ENTRY_ID }, makeCtx(em).ctx)
    await updateHandler().execute({ id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID }, makeCtx(em).ctx)

    expect(order.status).toBe('confirmed')
    expect(createForFeatureMock).toHaveBeenCalledTimes(1)
  })

  it('sends it once for a draft cancelled and then revived straight to confirmed', async () => {
    const order = makeOrder({ staffNotificationDeferred: true })
    const em = makeEm(order, [])

    await updateHandler().execute({ id: ORDER_ID, statusEntryId: CANCELED_ENTRY_ID }, makeCtx(em).ctx)
    expect(createForFeatureMock).not.toHaveBeenCalled()
    await updateHandler().execute({ id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID }, makeCtx(em).ctx)
    await updateHandler().execute({ id: ORDER_ID, statusEntryId: CONFIRMED_ENTRY_ID, comments: 'again' }, makeCtx(em).ctx)

    expect(createForFeatureMock).toHaveBeenCalledTimes(1)
  })
})

describe('sales.orders.update — the 503 inside a caller transaction', () => {
  it('leaves the queued side effects to the transaction owner', async () => {
    const order = makeOrder()
    const em = makeEm(order, [])
    emitSalesEventMock.mockRejectedValueOnce(new Error('[internal] queue unavailable'))
    const { ctx, flushOrmEntityChanges } = makeCtx(em)

    await expect(
      updateHandler().execute(
        { id: ORDER_ID, statusEntryId: CANCELED_ENTRY_ID, expectedStatusEntryId: DRAFT_ENTRY_ID },
        { ...(ctx as object), transactionLifetime: {} } as never,
      ),
    ).rejects.toMatchObject({ status: 503 })

    expect(flushOrmEntityChanges).not.toHaveBeenCalled()
  })
})
