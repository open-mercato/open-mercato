/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { CurrencyPrecisionService } from '@open-mercato/core/modules/currencies/services/currencyPrecisionService'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import * as salesEntities from '../../data/entities'
import { SalesOrder } from '../../data/entities'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import '../documents'
import '../payments'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const createForFeatureMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: (...args: unknown[]) => createForFeatureMock(...args) }),
}))

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

type Scope = { tenantId: string; organizationId: string }
type StatusEntries = { draft: string; confirmed: string; canceled: string; pendingPayment: string }
type Seeded = { scope: Scope; statuses: StatusEntries }
type EmittedEvent = { id: string; payload: Record<string, unknown>; options: unknown }

function latch() {
  let open: () => void = () => undefined
  const opened = new Promise<void>((resolve) => { open = resolve })
  let reached: () => void = () => undefined
  const wasReached = new Promise<void>((resolve) => { reached = resolve })
  return {
    open,
    wasReached,
    wait: async () => {
      reached()
      await opened
    },
  }
}

/**
 * The order transition fence against real PostgreSQL and the real command bus (checkout spec
 * §7.3 "Transition fencing" and "Durable cancellation event", §16 "Confirm and cancel race (R33)"
 * and "Cancellation event lost before enqueue (R37)", their `sales` half): `expectedStatusEntryId`
 * is decided on the status read under the order row lock, so of two racing transitions exactly
 * one moves the order and the other answers 409 with the winner's status.
 */
describeWithPostgres('sales order transition fence against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_status_fence', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_status_fence',
      user: 'postgres',
      password,
      entities: [...SALES_ENTITY_CLASSES, ActionLog, Currency, Dictionary, DictionaryEntry, CustomFieldDef, CustomFieldValue],
      pool: { min: 0, max: 10 },
      driverOptions: { connectionTimeoutMillis: 10_000 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  const flushedEntityChanges: Array<{ action?: string; id?: string }> = []
  const staffNotificationEvents: Array<{ orderId?: string }> = []

  beforeEach(() => {
    flushedEntityChanges.length = 0
    staffNotificationEvents.length = 0
    createForFeatureMock.mockClear()
    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
  })

  async function seedScope(): Promise<Seeded> {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    em.create(Currency, {
      ...scope,
      code: 'USD',
      name: 'US Dollar',
      decimalPlaces: 2,
      symbol: '$',
      isBase: true,
      isActive: true,
    }, { partial: true })
    const dictionary = em.create(Dictionary, { ...scope, key: 'sales.order_status', name: 'Order status' }, { partial: true })
    const entry = (value: string) => em.create(DictionaryEntry, {
      ...scope,
      dictionary,
      value,
      normalizedValue: value,
      label: value,
    }, { partial: true })
    const draft = entry('draft')
    const confirmed = entry('confirmed')
    const canceled = entry('canceled')
    const paymentDictionary = em.create(Dictionary, { ...scope, key: 'sales.payment_status', name: 'Payment status' }, { partial: true })
    const pendingPayment = em.create(DictionaryEntry, {
      ...scope,
      dictionary: paymentDictionary,
      value: 'pending',
      normalizedValue: 'pending',
      label: 'pending',
    }, { partial: true })
    await em.flush()
    return {
      scope,
      statuses: { draft: draft.id, confirmed: confirmed.id, canceled: canceled.id, pendingPayment: pendingPayment.id },
    }
  }

  function buildCtx(scope: Scope, beforeTransactionalWrite?: CommandRuntimeContext['beforeTransactionalWrite']): CommandRuntimeContext {
    const em = orm.em.fork()
    const calculation = new DefaultSalesCalculationService(null)
    const actorUserId = randomUUID()
    const grantedFeatures = new Set(['sales.orders.manage', 'sales.payments.manage'])
    const allowsReplay = async (
      userId: string,
      required: readonly string[],
      checkScope?: { tenantId?: string | null; organizationId?: string | null },
    ) => (
      userId === actorUserId
      && checkScope?.tenantId === scope.tenantId
      && checkScope?.organizationId === scope.organizationId
      && required.every((feature) => grantedFeatures.has(feature))
    )
    const container = createContainer()
    container.register({
      em: asValue(em),
      dataEngine: asValue(recordingDataEngine()),
      eventBus: asValue({
        emit: async (eventId: string, payload?: { orderId?: string }) => {
          if (eventId === 'sales.order.staff_notification.requested') {
            staffNotificationEvents.push({ orderId: payload?.orderId })
          }
        },
        emitEvent: async () => undefined,
      }),
      actionLogService: asValue(new ActionLogService(em)),
      rbacService: asValue({
        userHasAllFeatures: allowsReplay,
        userHasAllFeaturesWithEntityManager: async (
          _em: unknown,
          userId: string,
          required: readonly string[],
          checkScope?: { tenantId?: string | null; organizationId?: string | null },
        ) => allowsReplay(userId, required, checkScope),
      }),
      currencyPrecisionService: asValue(new CurrencyPrecisionService(em)),
      salesCalculationService: asValue(calculation),
      salesDocumentNumberGenerator: asValue({
        generate: async ({ kind }: { kind: string }) => ({ number: `${kind.toUpperCase()}-${randomUUID()}` }),
      }),
    })
    return {
      container,
      auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
      ...(beforeTransactionalWrite ? { beforeTransactionalWrite } : {}),
    } as CommandRuntimeContext
  }

  function recordingDataEngine() {
    const pending: Array<{ action?: string; id?: string }> = []
    return {
      markOrmEntityChange: (change: { action?: string; identifiers?: { id?: string } }) => {
        pending.push({ action: change.action, id: change.identifiers?.id })
      },
      flushOrmEntityChanges: async () => {
        flushedEntityChanges.push(...pending.splice(0, pending.length))
      },
      drainPendingOrmEntityChanges: () => pending.splice(0, pending.length),
    }
  }

  async function createOrder(bus: CommandBus, seeded: Seeded, input: Record<string, unknown> = {}): Promise<string> {
    const { result } = await bus.execute<Record<string, unknown>, { orderId?: string }>('sales.orders.create', {
      input: {
        ...seeded.scope,
        currencyCode: 'USD',
        statusEntryId: seeded.statuses.draft,
        lines: [{ name: 'Item', kind: 'product', currencyCode: 'USD', quantity: 1, unitPriceNet: '10', unitPriceGross: '12.30', taxRate: 23 }],
        ...input,
      },
      ctx: buildCtx(seeded.scope),
    })
    expect(result.orderId).toEqual(expect.stringMatching(UUID_PATTERN))
    return result.orderId!
  }

  function update(bus: CommandBus, scope: Scope, input: Record<string, unknown>, hook?: CommandRuntimeContext['beforeTransactionalWrite']) {
    return bus.execute<Record<string, unknown>, unknown>('sales.orders.update', { input, ctx: buildCtx(scope, hook) })
  }

  async function readOrder(orderId: string): Promise<SalesOrder | null> {
    return orm.em.fork().findOne(SalesOrder, { id: orderId })
  }

  function emitted(eventId?: string): EmittedEvent[] {
    return emitSalesEventMock.mock.calls
      .map((call) => ({ id: call[0] as string, payload: call[1] as Record<string, unknown>, options: call[2] }))
      .filter((event) => !eventId || event.id === eventId)
  }

  function createdNotifications(orderId: string): number {
    const inlineOrderCreatedCalls = createForFeatureMock.mock.calls.filter((call) => {
      const input = call[0] as { type?: string }
      return input.type === 'sales.order.created'
    })
    expect(inlineOrderCreatedCalls).toHaveLength(0)
    return staffNotificationEvents.filter((event) => event.orderId === orderId).length
  }

  async function updateLogs(orderId: string): Promise<number> {
    return orm.em.fork().count(ActionLog, { commandId: 'sales.orders.update', resourceId: orderId })
  }

  async function waitForLockWaiter(): Promise<void> {
    const connection = orm.em.fork().getConnection()
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const rows = await connection.execute<{ count: number }[]>(
        "select count(*)::int as count from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()",
      )
      if ((rows[0]?.count ?? 0) > 0) return
      await delay(25)
    }
    throw new Error('[internal] the second transition never waited on the order row lock')
  }

  function conflictOf(outcome: PromiseSettledResult<unknown>) {
    expect(outcome.status).toBe('rejected')
    return (outcome as PromiseRejectedResult).reason as { status?: number; body?: Record<string, unknown> }
  }

  it('a. lets exactly one of two concurrent fenced confirms move the order', async () => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded, { suppressStaffNotification: true })
    expect(createdNotifications(orderId)).toBe(0)
    expect((await readOrder(orderId))?.staffNotificationDeferred).toBe(true)
    emitSalesEventMock.mockClear()

    const fencedConfirm = { id: orderId, statusEntryId: seeded.statuses.confirmed, expectedStatusEntryId: seeded.statuses.draft }
    const outcomes = await Promise.allSettled([update(bus, seeded.scope, fencedConfirm), update(bus, seeded.scope, fencedConfirm)])

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    const loser = conflictOf(outcomes.find((outcome) => outcome.status === 'rejected')!)
    expect(loser).toMatchObject({
      status: 409,
      body: { code: 'order_status_conflict', currentStatus: 'confirmed', currentStatusEntryId: seeded.statuses.confirmed },
    })
    expect(emitted('sales.order.confirmed')).toHaveLength(1)
    expect(createdNotifications(orderId)).toBe(1)
    expect(await readOrder(orderId)).toMatchObject({ status: 'confirmed', staffNotificationDeferred: false })
    expect(await updateLogs(orderId)).toBe(1)
  }, 60_000)

  it.each([
    ['the confirm', 'confirmed', 'canceled'],
    ['the fenced cancel', 'canceled', 'confirmed'],
  ] as const)('b. serializes a confirm and a fenced cancel when %s commits first', async (_label, winner, loser) => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded)
    emitSalesEventMock.mockClear()
    const held = latch()

    const first = update(
      bus,
      seeded.scope,
      { id: orderId, statusEntryId: seeded.statuses[winner], expectedStatusEntryId: seeded.statuses.draft },
      async () => held.wait(),
    )
    await held.wasReached
    const second = update(bus, seeded.scope, {
      id: orderId,
      statusEntryId: seeded.statuses[loser],
      expectedStatusEntryId: seeded.statuses.draft,
    })
    await waitForLockWaiter()
    held.open()

    const [winnerOutcome, loserOutcome] = await Promise.allSettled([first, second])
    expect(winnerOutcome.status).toBe('fulfilled')
    expect(conflictOf(loserOutcome)).toMatchObject({
      status: 409,
      body: { code: 'order_status_conflict', currentStatus: winner, currentStatusEntryId: seeded.statuses[winner] },
    })
    expect((await readOrder(orderId))?.status).toBe(winner)
    expect(emitted().map((event) => event.id)).toEqual([winner === 'confirmed' ? 'sales.order.confirmed' : 'sales.order.cancelled'])
    if (winner === 'confirmed') expect(emitted('sales.order.cancelled')).toEqual([])
  }, 60_000)

  it('c. answers 503 when the fenced cancel cannot enqueue, keeps the cancel, and replays it on retry', async () => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded)
    emitSalesEventMock.mockClear()
    const fencedCancel = { id: orderId, statusEntryId: seeded.statuses.canceled, expectedStatusEntryId: seeded.statuses.draft }
    emitSalesEventMock.mockImplementation(async (eventId: unknown) => {
      if (eventId === 'sales.order.cancelled') throw new Error('[internal] queue unavailable')
    })

    await expect(update(bus, seeded.scope, fencedCancel)).rejects.toMatchObject({
      status: 503,
      body: { code: 'order_event_not_enqueued' },
    })
    const cancelled = await readOrder(orderId)
    expect(cancelled?.status).toBe('canceled')
    expect(cancelled?.cancellationTransitionId).toEqual(expect.stringMatching(UUID_PATTERN))
    expect(await updateLogs(orderId)).toBe(0)
    expect(flushedEntityChanges).toContainEqual({ action: 'updated', id: orderId })
    const [refused] = emitted('sales.order.cancelled')
    expect(refused.options).toEqual({ persistent: true, deliverInline: false, ...seeded.scope })
    expect(refused.payload.transitionId).toBe(cancelled?.cancellationTransitionId)

    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
    await expect(update(bus, seeded.scope, fencedCancel)).rejects.toMatchObject({
      status: 409,
      body: { code: 'order_status_conflict', currentStatus: 'canceled' },
    })
    expect(emitted()).toEqual([
      {
        id: 'sales.order.cancelled',
        payload: expect.objectContaining({
          orderId,
          previousStatus: 'draft',
          status: 'canceled',
          transitionId: cancelled?.cancellationTransitionId,
        }),
        options: { persistent: true, deliverInline: false, ...seeded.scope },
      },
    ])
    expect((await readOrder(orderId))?.cancellationTransitionId).toBe(cancelled?.cancellationTransitionId)

    emitSalesEventMock.mockRejectedValue(new Error('[internal] queue unavailable'))
    await expect(update(bus, seeded.scope, fencedCancel)).rejects.toMatchObject({
      status: 503,
      body: { code: 'order_event_not_enqueued' },
    })
    expect(await updateLogs(orderId)).toBe(0)
  }, 60_000)

  it('d. revives on undo of a fenced cancel and mints a new transition id on the next cancel', async () => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded)
    const fencedCancel = { id: orderId, statusEntryId: seeded.statuses.canceled, expectedStatusEntryId: seeded.statuses.draft }

    const first = await update(bus, seeded.scope, fencedCancel)
    const firstTransitionId = (await readOrder(orderId))?.cancellationTransitionId
    expect(firstTransitionId).toEqual(expect.stringMatching(UUID_PATTERN))
    emitSalesEventMock.mockClear()

    await bus.undo(first.logEntry!.undoToken!, buildCtx(seeded.scope))
    expect((await readOrder(orderId))?.status).toBe('draft')
    expect(emitted().map((event) => event.id)).toEqual(['sales.order.revived'])
    emitSalesEventMock.mockClear()

    await update(bus, seeded.scope, fencedCancel)
    const secondTransitionId = (await readOrder(orderId))?.cancellationTransitionId
    expect(secondTransitionId).toEqual(expect.stringMatching(UUID_PATTERN))
    expect(secondTransitionId).not.toBe(firstTransitionId)
    expect(emitted('sales.order.cancelled').map((event) => event.payload.transitionId)).toEqual([secondTransitionId])
  }, 60_000)

  it('e. mints and carries the transition id on a cancel through sales.payments.create', async () => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded)
    emitSalesEventMock.mockClear()

    await bus.execute('sales.payments.create', {
      input: {
        ...seeded.scope,
        orderId,
        amount: '5.00',
        currencyCode: 'USD',
        statusEntryId: seeded.statuses.pendingPayment,
        documentStatusEntryId: seeded.statuses.canceled,
      },
      ctx: buildCtx(seeded.scope),
    })

    const order = await readOrder(orderId)
    expect(order?.status).toBe('canceled')
    expect(order?.cancellationTransitionId).toEqual(expect.stringMatching(UUID_PATTERN))
    expect(emitted('sales.order.cancelled')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ transitionId: order?.cancellationTransitionId }) }),
    ])
  }, 60_000)

  it('f. sends the deferred staff notification once, at the first confirmation', async () => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded, { suppressStaffNotification: true })
    expect(createdNotifications(orderId)).toBe(0)

    await update(bus, seeded.scope, { id: orderId, statusEntryId: seeded.statuses.confirmed, expectedStatusEntryId: seeded.statuses.draft })
    expect(createdNotifications(orderId)).toBe(1)

    await update(bus, seeded.scope, { id: orderId, statusEntryId: seeded.statuses.draft })
    await bus.execute('sales.payments.create', {
      input: { ...seeded.scope, orderId, amount: '5.00', currencyCode: 'USD', documentStatusEntryId: seeded.statuses.confirmed },
      ctx: buildCtx(seeded.scope),
    })
    expect((await readOrder(orderId))?.status).toBe('confirmed')
    expect(createdNotifications(orderId)).toBe(1)

    const unsuppressedId = await createOrder(bus, seeded)
    expect(createdNotifications(unsuppressedId)).toBe(1)
  }, 60_000)

  it('f2. sends the deferred notification once when a payment confirm races a fenced update confirm', async () => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded, { suppressStaffNotification: true })

    const outcomes = await Promise.allSettled([
      update(bus, seeded.scope, { id: orderId, statusEntryId: seeded.statuses.confirmed, expectedStatusEntryId: seeded.statuses.draft }),
      bus.execute('sales.payments.create', {
        input: {
          ...seeded.scope,
          orderId,
          amount: '5.00',
          currencyCode: 'USD',
          statusEntryId: seeded.statuses.pendingPayment,
          documentStatusEntryId: seeded.statuses.confirmed,
        },
        ctx: buildCtx(seeded.scope),
      }),
    ])

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled').length).toBeGreaterThanOrEqual(1)
    expect((await readOrder(orderId))).toMatchObject({ status: 'confirmed', staffNotificationDeferred: false })
    expect(createdNotifications(orderId)).toBe(1)
  }, 60_000)

  it('f3. keeps the owed notification across delete and undo, and mints a new id for a cancelled restore', async () => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const draftId = await createOrder(bus, seeded, { suppressStaffNotification: true })
    const removed = await bus.execute('sales.orders.delete', { input: { body: { id: draftId } }, ctx: buildCtx(seeded.scope) })
    await bus.undo(removed.logEntry!.undoToken!, buildCtx(seeded.scope))
    expect(await readOrder(draftId)).toMatchObject({ status: 'draft', staffNotificationDeferred: true })
    expect(createdNotifications(draftId)).toBe(0)
    await update(bus, seeded.scope, { id: draftId, statusEntryId: seeded.statuses.confirmed, expectedStatusEntryId: seeded.statuses.draft })
    expect(createdNotifications(draftId)).toBe(1)

    const cancelledId = await createOrder(bus, seeded)
    await update(bus, seeded.scope, { id: cancelledId, statusEntryId: seeded.statuses.canceled, expectedStatusEntryId: seeded.statuses.draft })
    const firstTransitionId = (await readOrder(cancelledId))?.cancellationTransitionId
    const removedCancelled = await bus.execute('sales.orders.delete', { input: { body: { id: cancelledId } }, ctx: buildCtx(seeded.scope) })
    await bus.undo(removedCancelled.logEntry!.undoToken!, buildCtx(seeded.scope))
    const restored = await readOrder(cancelledId)
    expect(restored?.status).toBe('canceled')
    expect(restored?.cancellationTransitionId).toEqual(expect.stringMatching(UUID_PATTERN))
    expect(restored?.cancellationTransitionId).not.toBe(firstTransitionId)
  }, 60_000)

  it.each([
    ['organization', (scope: Scope) => ({ tenantId: scope.tenantId, organizationId: randomUUID() })],
    ['tenant', (scope: Scope) => ({ tenantId: randomUUID(), organizationId: scope.organizationId })],
  ] as const)('g. refuses a fenced update of another %s\'s order as before and emits nothing', async (_label, otherScope) => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded)
    const before = await readOrder(orderId)
    emitSalesEventMock.mockClear()

    const unfenced = await update(bus, otherScope(seeded.scope), {
      id: orderId,
      statusEntryId: seeded.statuses.canceled,
    }).then(() => null, (error: { status?: number }) => error.status ?? 'thrown')
    const fenced = await update(bus, otherScope(seeded.scope), {
      id: orderId,
      statusEntryId: seeded.statuses.canceled,
      expectedStatusEntryId: seeded.statuses.draft,
    }).then(() => null, (error: { status?: number }) => error.status ?? 'thrown')

    expect(unfenced).not.toBeNull()
    expect(fenced).toBe(unfenced)
    expect(await readOrder(orderId)).toMatchObject({ status: 'draft', cancellationTransitionId: null })
    expect((await readOrder(orderId))?.updatedAt?.getTime()).toBe(before?.updatedAt?.getTime())
    expect(emitSalesEventMock).not.toHaveBeenCalled()
  }, 60_000)

  it('h. leaves concurrent unfenced transitions as on main: both apply, last writer wins', async () => {
    const seeded = await seedScope()
    const bus = new CommandBus()
    const orderId = await createOrder(bus, seeded)
    emitSalesEventMock.mockClear()
    const held = latch()

    const first = update(bus, seeded.scope, { id: orderId, statusEntryId: seeded.statuses.confirmed }, async () => held.wait())
    await held.wasReached
    const second = update(bus, seeded.scope, { id: orderId, statusEntryId: seeded.statuses.canceled })
    await waitForLockWaiter()
    held.open()
    await Promise.all([first, second])

    expect((await readOrder(orderId))?.status).toBe('canceled')
    expect(emitted().map((event) => event.id)).toEqual(['sales.order.confirmed', 'sales.order.cancelled'])
    expect(emitted('sales.order.cancelled')[0]).toMatchObject({
      payload: { previousStatus: 'confirmed' },
      options: { persistent: true, ...seeded.scope },
    })
    expect(await updateLogs(orderId)).toBe(2)
  }, 60_000)
})
