/** @jest-environment node */
/**
 * SPEC-055 §Release 5 acceptance RC8: the order lifecycle revert (PR1b) and reinstate (PR1c)
 * handlers under redelivery, stale events and real PostgreSQL concurrency, including the
 * refusal that cancels a revived order no cap or budget can back.
 *
 * Real: the subscriber default exports (called the way the event dispatcher calls them, with
 * a bare `{ resolve }` context), `PromotionUsageService` and `PromotionCodeService` (fixtures
 * are written through their real `registerUsage` and `useCode`), the real `CommandBus` the
 * refusal dispatches through, and PostgreSQL with independent pooled connections.
 *
 * Stand-ins:
 * - `sales_orders (id, tenant_id, organization_id, status)` and the `dictionaries` /
 *   `dictionary_entries` columns the refusal reads. `promotions` reaches `sales` only through
 *   raw reads of these tables and the `sales.orders.update` command.
 * - `sales.orders.update`, registered under the real id with the real handler's transaction
 *   contract: one `withAtomicFlush({ transaction: true })`, lock the order row, call
 *   `ctx.beforeTransactionalWrite(em, input)`, refuse a cancel with `409` when the test says
 *   so (the `assertOrderCanBeCancelled` stand-in), write the status from the dictionary entry,
 *   and record `sales.order.cancelled` after commit for the test to deliver.
 * - The staff notification (`createUsageReinstateBlockedNotification`), recorded per call.
 * Event delivery is driven by the test, which pins each interleaving instead of leaving it to
 * dispatcher timing.
 */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import {
  CommandBus,
  registerCommand,
  type CommandExecuteResult,
  type CommandExecutionOptions,
  type CommandHandler,
} from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isCancelledOrderStatus } from '@open-mercato/shared/lib/sales/orderStatus'
import {
  Benefit,
  Code,
  CodeReservation,
  CodeUsage,
  GeneratedCode,
  Promotion,
  PromotionUsage,
  Rule,
  RuleGroup,
} from '../../data/entities'
import { PromotionCodeService } from '../../lib/code-service'
import { PromotionUsageService } from '../../lib/promotion-usage-service'
import handleOrderCancelled from '../order-cancelled-usage-revert'
import handleOrderConfirmed from '../order-confirmed-usage-reinstate'
import handleOrderDeleted from '../order-deleted-usage-revert'
import handleOrderRevived from '../order-revived-usage-reinstate'

jest.mock('../../events', () => ({ emitPromotionsEvent: jest.fn(async () => {}) }))
jest.mock('../../lib/usageAccountingNotifications', () => ({
  createUsageReinstateBlockedNotification: jest.fn(async () => {}),
}))
const { emitPromotionsEvent } = require('../../events') as { emitPromotionsEvent: jest.Mock }
const { createUsageReinstateBlockedNotification: notifyStaff } = require('../../lib/usageAccountingNotifications') as {
  createUsageReinstateBlockedNotification: jest.Mock
}

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'promotions_usage_lifecycle_test'
const DATABASE_USER = 'promotions_usage_lifecycle'
const DATABASE_PASSWORD = 'promotions_usage_lifecycle'
const CURRENCY = 'USD'
const CASE_TIMEOUT_MS = 60_000
const POLL_INTERVAL_MS = 20
const WAIT_TIMEOUT_MS = 10_000
const TIGHT_POOL = 3

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type OrderEventPayload = {
  id: string
  orderId: string
  tenantId: string
  organizationId: string
  previousStatus?: string | null
  status?: string
}

type PromotedOrder = { tenantId: string; organizationId: string; orderId: string; promotionId: string; codeId: string }

type SubscriberCtx = { resolve: <T>(name: string) => T; hasRegistration: (name: string) => boolean }

type Pause = { reached: Promise<void>; release: () => void }

class PauseRegistry {
  private readonly armed = new Map<string, Array<{ signalReached: () => void; released: Promise<void> }>>()
  private readonly issued: Array<() => void> = []

  arm(name: string): Pause {
    let signalReached: () => void = () => undefined
    let release: () => void = () => undefined
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const queue = this.armed.get(name) ?? []
    queue.push({ signalReached, released })
    this.armed.set(name, queue)
    this.issued.push(release)
    return { reached, release }
  }

  async pass(name: string): Promise<void> {
    const next = this.armed.get(name)?.shift()
    if (!next) return
    next.signalReached()
    await next.released
  }

  releaseAll(): void {
    for (const release of this.issued) release()
    this.issued.length = 0
    this.armed.clear()
  }
}

class PausableCommandBus extends CommandBus {
  constructor(private readonly pauses: PauseRegistry) {
    super()
  }

  override async execute<TInput = unknown, TResult = unknown>(
    commandId: string,
    options: CommandExecutionOptions<TInput>,
  ): Promise<CommandExecuteResult<TResult>> {
    await this.pauses.pass(`before:${commandId}`)
    return super.execute<TInput, TResult>(commandId, options)
  }
}

const pauses = new PauseRegistry()
const cancelledEvents: OrderEventPayload[] = []
const ordersRefusingCancel = new Set<string>()

const salesOrdersUpdateStandIn: CommandHandler<unknown, { orderId: string }> = {
  id: 'sales.orders.update',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = rawInput as { id: string; statusEntryId?: string }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let cancelled: OrderEventPayload | null = null
    await withAtomicFlush(
      em,
      [
        async () => {
          const [order] = await em.execute<Array<{ tenant_id: string; organization_id: string; status: string | null }>>(
            'select tenant_id, organization_id, status from sales_orders where id = ? for update',
            [input.id],
          )
          if (!order) throw new CrudHttpError(404, { error: '[internal] Sales order not found' })
          await ctx.beforeTransactionalWrite?.(em, rawInput)
          await pauses.pass('inside:sales.orders.update')
          if (!input.statusEntryId || isCancelledOrderStatus(order.status)) return
          const [entry] = await em.execute<Array<{ normalized_value: string }>>(
            'select normalized_value from dictionary_entries where id = ? and tenant_id = ? and organization_id = ?',
            [input.statusEntryId, order.tenant_id, order.organization_id],
          )
          if (!entry) throw new CrudHttpError(400, { error: '[internal] unknown status entry' })
          if (isCancelledOrderStatus(entry.normalized_value) && ordersRefusingCancel.has(input.id)) {
            throw new CrudHttpError(409, { error: 'This order has payments that were not refunded.' })
          }
          await em.execute('update sales_orders set status = ? where id = ?', [entry.normalized_value, input.id])
          if (isCancelledOrderStatus(entry.normalized_value)) {
            cancelled = {
              id: input.id,
              orderId: input.id,
              tenantId: order.tenant_id,
              organizationId: order.organization_id,
              previousStatus: order.status,
              status: entry.normalized_value,
            }
          }
        },
      ],
      { transaction: true, label: 'sales.orders.update' },
    )
    if (cancelled) cancelledEvents.push(cancelled)
    return { orderId: input.id }
  },
}

function buildContainer(em: EntityManager): AwilixContainer {
  const container = createContainer()
  container.register({
    em: asValue(em),
    commandBus: asValue(new PausableCommandBus(pauses)),
    promotionUsageService: asValue(new PromotionUsageService()),
  })
  container.register({ promotionCodeService: asValue(new PromotionCodeService(container)) })
  return container
}

describeWithPostgres('promotions order usage revert under redelivery and real PostgreSQL concurrency (RC8, PR1b)', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null
  let container: AwilixContainer

  function rootEm(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not started')
    return orm.em.fork()
  }

  function subscriberCtx(): SubscriberCtx {
    return { resolve: <T,>(name: string): T => container.resolve<T>(name), hasRegistration: (name: string) => container.hasRegistration(name) }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE_NAME, POSTGRES_USER: DATABASE_USER, POSTGRES_PASSWORD: DATABASE_PASSWORD })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [Promotion, RuleGroup, Rule, Benefit, Code, GeneratedCode, CodeReservation, CodeUsage, PromotionUsage],
      debug: false,
      pool: { min: 0, max: 16 },
    })
    await orm.schema.create()
    await orm.em.fork().execute(
      'create table sales_orders (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, status text)',
    )
    await orm.em.fork().execute(
      'create table dictionaries (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, key text not null, deleted_at timestamptz)',
    )
    await orm.em.fork().execute(
      `create table dictionary_entries (id uuid primary key, dictionary_id uuid not null references dictionaries (id),
        tenant_id uuid not null, organization_id uuid not null, normalized_value text not null)`,
    )
    registerCommand(salesOrdersUpdateStandIn as CommandHandler)
    container = buildContainer(orm.em)
  }, 120_000)

  beforeEach(() => {
    emitPromotionsEvent.mockClear()
    notifyStaff.mockClear()
  })

  afterEach(() => {
    pauses.releaseAll()
    cancelledEvents.length = 0
    ordersRefusingCancel.clear()
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  async function insertOrderRow(fixture: PromotedOrder, orderId: string, status: string): Promise<void> {
    await rootEm().execute(
      'insert into sales_orders (id, tenant_id, organization_id, status) values (?, ?, ?, ?)',
      [orderId, fixture.tenantId, fixture.organizationId, status],
    )
  }

  async function placeOrderUsingCode(fixture: PromotedOrder, orderId: string): Promise<void> {
    await insertOrderRow(fixture, orderId, 'confirmed')
    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const customerId = randomUUID()
    const usageService = container.resolve<PromotionUsageService>('promotionUsageService')
    const codeService = container.resolve<PromotionCodeService>('promotionCodeService')
    await usageService.registerUsage(
      rootEm(),
      {
        orderId,
        orderType: 'order',
        customerId,
        currency: CURRENCY,
        appliedPromotions: [
          {
            promotionId: fixture.promotionId,
            promotionName: 'Ten off',
            effects: [
              { type: 'CART_DISCOUNT', appliesTo: 'order', currency: CURRENCY, label: { en: 'Ten off' }, amountNet: '-10.00', amountGross: '-12.30', basis: 'gross' },
            ],
          },
        ],
      },
      scope,
    )
    const code = await rootEm().findOneOrFail(Code, { id: fixture.codeId })
    await codeService.useCode(
      rootEm(),
      { codeId: fixture.codeId, codeString: code.code ?? '', cartId: randomUUID(), orderId, customerId, type: 'static' },
      scope,
    )
  }

  async function seedPromotedOrder(
    codeLimit: { usage: 'single' } | { usage: 'multiple'; usageAmount: number } = { usage: 'single' },
  ): Promise<PromotedOrder> {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const em = rootEm()
    const dictionaryId = randomUUID()
    await em.execute('insert into dictionaries (id, tenant_id, organization_id, key) values (?, ?, ?, ?)', [
      dictionaryId,
      tenantId,
      organizationId,
      'sales.order_status',
    ])
    for (const value of ['confirmed', 'canceled']) {
      await em.execute(
        'insert into dictionary_entries (id, dictionary_id, tenant_id, organization_id, normalized_value) values (?, ?, ?, ?, ?)',
        [randomUUID(), dictionaryId, tenantId, organizationId, value],
      )
    }
    const promotion = em.create(Promotion, { tenantId, organizationId, name: 'Ten off', order: 0, active: true })
    const code = em.create(Code, {
      tenantId,
      organizationId,
      name: 'Launch code',
      type: 'static',
      code: `LAUNCH${randomUUID().slice(0, 8).toUpperCase()}`,
      ...codeLimit,
    })
    em.persist([promotion, code])
    await em.flush()
    const fixture = { tenantId, organizationId, orderId: randomUUID(), promotionId: promotion.id, codeId: code.id }
    await placeOrderUsingCode(fixture, fixture.orderId)
    return fixture
  }

  async function seedPromotedOrders(count: number): Promise<PromotedOrder[]> {
    const fixtures: PromotedOrder[] = []
    for (let index = 0; index < count; index += 1) fixtures.push(await seedPromotedOrder())
    return fixtures
  }

  function eventPayload(fixture: PromotedOrder, orderId: string): OrderEventPayload {
    return { id: orderId, orderId, tenantId: fixture.tenantId, organizationId: fixture.organizationId }
  }

  async function deleteOrder(fixture: PromotedOrder): Promise<OrderEventPayload> {
    await rootEm().execute('delete from sales_orders where id = ?', [fixture.orderId])
    return eventPayload(fixture, fixture.orderId)
  }

  async function undoDelete(fixture: PromotedOrder): Promise<OrderEventPayload> {
    await insertOrderRow(fixture, fixture.orderId, 'confirmed')
    return { ...eventPayload(fixture, fixture.orderId), previousStatus: null, status: 'confirmed' }
  }

  async function setOrderStatus(orderId: string, status: string): Promise<void> {
    await rootEm().execute('update sales_orders set status = ? where id = ?', [status, orderId])
  }

  async function usageOf(fixture: PromotedOrder, orderId: string): Promise<{ promotionUsageLive: boolean; codeUsageLive: boolean }> {
    const em = rootEm()
    const promotionUsage = await em.findOneOrFail(PromotionUsage, { orderId, promotionId: fixture.promotionId })
    const codeUsage = await em.findOneOrFail(CodeUsage, { orderId, codeId: fixture.codeId })
    return { promotionUsageLive: promotionUsage.revertedAt == null, codeUsageLive: codeUsage.revertedAt == null }
  }

  async function codeCounter(fixture: PromotedOrder): Promise<{ used: number; active: boolean }> {
    const code = await rootEm().findOneOrFail(Code, { id: fixture.codeId })
    return { used: code.used, active: code.active }
  }

  function revertedEmits(): number {
    return emitPromotionsEvent.mock.calls.filter(([eventId]) => eventId === 'promotions.usage.reverted').length
  }

  async function pollUntil(description: string, condition: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await condition()) return
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    throw new Error(`[internal] timed out waiting for ${description}`)
  }

  async function countRowLockWaiters(table: 'promotion_usages'): Promise<number> {
    const rows = await rootEm().execute<Array<{ waiting: number }>>(
      `select count(*)::int as waiting from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and position(? in query) > 0`,
      [`from "${table}"`],
    )
    return rows[0]?.waiting ?? 0
  }

  async function countLifecycleLockWaiters(orderId: string): Promise<number> {
    const rows = await rootEm().execute<Array<{ waiting: number }>>(
      `select count(*)::int as waiting from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'
         and position(? in query) > 0`,
      [`promotions_usage_lifecycle:${orderId}`],
    )
    return rows[0]?.waiting ?? 0
  }

  async function orderStatus(orderId: string): Promise<string | null> {
    const [row] = await rootEm().execute<Array<{ status: string | null }>>('select status from sales_orders where id = ?', [orderId])
    return row?.status ?? null
  }

  async function countSessionsBlockedBy(holderPid: number): Promise<number> {
    const rows = await rootEm().execute<Array<{ waiting: number }>>(
      'select count(*)::int as waiting from pg_stat_activity where ?::int = any(pg_blocking_pids(pid))',
      [holderPid],
    )
    return rows[0]?.waiting ?? 0
  }

  function track(promise: Promise<void>): { settled: () => boolean; done: Promise<void> } {
    let finished = false
    const done = promise.finally(() => {
      finished = true
    })
    return { settled: () => finished, done }
  }

  function notifiedOutcomes(): string[] {
    return notifyStaff.mock.calls.map(([, input]) => (input as { outcome: string }).outcome)
  }

  async function holdRowLock(
    table: 'promotion_usages' | 'promotion_code_usages',
    id: string,
  ): Promise<{ holderPid: number; release: () => Promise<void> }> {
    let signalAcquired: (holderPid: number) => void = () => undefined
    let signalRelease: () => void = () => undefined
    const acquired = new Promise<number>((resolve) => {
      signalAcquired = resolve
    })
    const releaseRequested = new Promise<void>((resolve) => {
      signalRelease = resolve
    })
    const holding = rootEm().transactional(async (trx) => {
      await trx.execute(`select id from ${table} where id = ? for update`, [id])
      const [backend] = await trx.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      signalAcquired(backend.pid)
      await releaseRequested
    })
    const holderPid = await Promise.race([acquired, holding.then(() => -1)])
    if (holderPid < 0) throw new Error('[internal] the row-lock holder finished before acquiring the lock')
    return {
      holderPid,
      release: async () => {
        signalRelease()
        await holding
      },
    }
  }

  it('a delete reverts the promotion and the code usage and frees the code', async () => {
    const fixture = await seedPromotedOrder()
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })

    await handleOrderDeleted(await deleteOrder(fixture), subscriberCtx())

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: false, codeUsageLive: false })
    expect(await codeCounter(fixture)).toEqual({ used: 0, active: true })
    expect(revertedEmits()).toBe(1)
  }, CASE_TIMEOUT_MS)

  it('a delete delivered after an undo restored the order is skipped', async () => {
    const fixture = await seedPromotedOrder()
    const deleted = await deleteOrder(fixture)
    await undoDelete(fixture)

    await handleOrderDeleted(deleted, subscriberCtx())
    await handleOrderDeleted(deleted, subscriberCtx())

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })
  }, CASE_TIMEOUT_MS)

  it('a stale cancel delivered after the order was revived is skipped', async () => {
    const fixture = await seedPromotedOrder()
    await setOrderStatus(fixture.orderId, 'canceled')
    const cancelled = eventPayload(fixture, fixture.orderId)
    await setOrderStatus(fixture.orderId, 'on_hold')

    await handleOrderCancelled(cancelled, subscriberCtx())

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })
  }, CASE_TIMEOUT_MS)

  it('a cancel redelivered sequentially and concurrently reverts the order once', async () => {
    const fixture = await seedPromotedOrder({ usage: 'multiple', usageAmount: 5 })
    const otherOrderId = randomUUID()
    await placeOrderUsingCode(fixture, otherOrderId)
    expect(await codeCounter(fixture)).toEqual({ used: 2, active: true })
    await setOrderStatus(fixture.orderId, 'cancelled')
    const cancelled = eventPayload(fixture, fixture.orderId)

    await handleOrderCancelled(cancelled, subscriberCtx())
    await handleOrderCancelled(cancelled, subscriberCtx())
    await Promise.all([handleOrderCancelled(cancelled, subscriberCtx()), handleOrderCancelled(cancelled, subscriberCtx())])

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: false, codeUsageLive: false })
    expect(await usageOf(fixture, otherOrderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: true })
    expect(revertedEmits()).toBe(1)
  }, CASE_TIMEOUT_MS)

  it('a cancel racing a direct revertUsage reverts the promotion usage once and emits once', async () => {
    const fixture = await seedPromotedOrder()
    await setOrderStatus(fixture.orderId, 'canceled')
    const usageRow = await rootEm().findOneOrFail(PromotionUsage, { orderId: fixture.orderId })
    const scope = { tenantId: fixture.tenantId, organizationId: fixture.organizationId }
    const usageService = container.resolve<PromotionUsageService>('promotionUsageService')

    const usageLock = await holdRowLock('promotion_usages', usageRow.id)
    let handler: Promise<void> | null = null
    let direct: Promise<{ ok: true; revertedCount: number }> | null = null
    try {
      handler = handleOrderCancelled(eventPayload(fixture, fixture.orderId), subscriberCtx())
      direct = rootEm().transactional((tx) => usageService.revertUsage(tx as EntityManager, { orderId: fixture.orderId }, scope))
      await pollUntil('both reversals to wait on the usage row lock', async () => (await countRowLockWaiters('promotion_usages')) >= 2)
    } finally {
      await usageLock.release()
    }
    const [, directResult] = await Promise.all([handler, direct])
    const revertedAt = (await rootEm().findOneOrFail(PromotionUsage, { id: usageRow.id })).revertedAt

    expect(revertedAt).not.toBeNull()
    expect(revertedEmits()).toBe(1)
    expect([0, 1]).toContain(directResult?.revertedCount)
    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: false, codeUsageLive: false })
    expect(await codeCounter(fixture)).toEqual({ used: 0, active: true })
  }, CASE_TIMEOUT_MS)

  it(`${TIGHT_POOL} concurrent delete reverts for different orders complete on a pool of ${TIGHT_POOL} connections`, async () => {
    const fixtures = await seedPromotedOrders(TIGHT_POOL)
    const deletions = await Promise.all(fixtures.map((fixture) => deleteOrder(fixture)))
    const tight = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres!.getHost(),
      port: postgres!.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [Promotion, RuleGroup, Rule, Benefit, Code, GeneratedCode, CodeReservation, CodeUsage, PromotionUsage],
      debug: false,
      pool: { min: 0, max: TIGHT_POOL },
      driverOptions: { connectionTimeoutMillis: 1_500 },
    })
    const tightContainer = buildContainer(tight.em)
    const tightCtx: SubscriberCtx = { resolve: <T,>(name: string): T => tightContainer.resolve<T>(name), hasRegistration: (name: string) => tightContainer.hasRegistration(name) }

    let signalAcquired: () => void = () => undefined
    let signalRelease: () => void = () => undefined
    const acquired = new Promise<void>((resolve) => {
      signalAcquired = resolve
    })
    const releaseRequested = new Promise<void>((resolve) => {
      signalRelease = resolve
    })
    const holding = rootEm().transactional(async (trx) => {
      for (const fixture of fixtures) {
        await trx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`promotions_usage_lifecycle:${fixture.orderId}`])
      }
      signalAcquired()
      await releaseRequested
    })
    try {
      await Promise.race([acquired, holding])
      const delivered = Promise.allSettled(deletions.map((payload) => handleOrderDeleted(payload, tightCtx)))
      try {
        await pollUntil('every delivery to park on its lifecycle lock', async () => {
          const waiting = await Promise.all(fixtures.map((fixture) => countLifecycleLockWaiters(fixture.orderId)))
          return waiting.every((count) => count >= 1)
        })
      } finally {
        signalRelease()
        await holding
      }
      const outcomes = await delivered
      expect(outcomes.map((outcome) => outcome.status)).toEqual(fixtures.map(() => 'fulfilled'))
    } finally {
      await tight.close(true)
    }

    for (const fixture of fixtures) {
      expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: false, codeUsageLive: false })
    }
  }, CASE_TIMEOUT_MS)

  async function seedRevivalWithClaimedCode(): Promise<{ fixture: PromotedOrder; otherOrderId: string; confirmed: OrderEventPayload }> {
    const fixture = await seedPromotedOrder()
    await handleOrderDeleted(await deleteOrder(fixture), subscriberCtx())
    const otherOrderId = randomUUID()
    await placeOrderUsingCode(fixture, otherOrderId)
    const confirmed = await undoDelete(fixture)
    return { fixture, otherOrderId, confirmed }
  }

  it('in order: a delete reverts promotion and code usage, the undo reinstates both', async () => {
    const fixture = await seedPromotedOrder()
    await handleOrderDeleted(await deleteOrder(fixture), subscriberCtx())
    expect(await codeCounter(fixture)).toEqual({ used: 0, active: true })
    emitPromotionsEvent.mockClear()

    await handleOrderConfirmed(await undoDelete(fixture), subscriberCtx())

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })
    expect(emitPromotionsEvent.mock.calls.filter(([eventId]) => eventId === 'promotions.usage.registered')).toHaveLength(1)
  }, CASE_TIMEOUT_MS)

  it('a delete redelivered after the undo reinstated the usage does not revert it again', async () => {
    const fixture = await seedPromotedOrder()
    const deleted = await deleteOrder(fixture)
    await handleOrderDeleted(deleted, subscriberCtx())
    await handleOrderConfirmed(await undoDelete(fixture), subscriberCtx())

    await handleOrderDeleted(deleted, subscriberCtx())

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })
  }, CASE_TIMEOUT_MS)

  it('duplicate confirmations, sequential and concurrent, reinstate the code use exactly once', async () => {
    const fixture = await seedPromotedOrder({ usage: 'multiple', usageAmount: 5 })
    await handleOrderDeleted(await deleteOrder(fixture), subscriberCtx())
    const confirmed = await undoDelete(fixture)

    await handleOrderConfirmed(confirmed, subscriberCtx())
    await handleOrderConfirmed(confirmed, subscriberCtx())
    await Promise.all([handleOrderConfirmed(confirmed, subscriberCtx()), handleOrderConfirmed(confirmed, subscriberCtx())])

    expect(await codeCounter(fixture)).toEqual({ used: 1, active: true })
    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await orderStatus(fixture.orderId)).toBe('confirmed')
  }, CASE_TIMEOUT_MS)

  it('a confirmation redelivered after the order was deleted again does not re-register usage', async () => {
    const fixture = await seedPromotedOrder()
    await handleOrderDeleted(await deleteOrder(fixture), subscriberCtx())
    const confirmed = await undoDelete(fixture)
    await handleOrderConfirmed(confirmed, subscriberCtx())
    await handleOrderDeleted(await deleteOrder(fixture), subscriberCtx())

    await handleOrderConfirmed(confirmed, subscriberCtx())

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: false, codeUsageLive: false })
    expect(await codeCounter(fixture)).toEqual({ used: 0, active: true })
  }, CASE_TIMEOUT_MS)

  it('a revert still running when the undo lands makes the reinstate wait, and the reinstate then restores the usage', async () => {
    const fixture = await seedPromotedOrder()
    const deleted = await deleteOrder(fixture)
    const codeUsageRow = await rootEm().findOneOrFail(CodeUsage, { orderId: fixture.orderId })

    const codeUsageLock = await holdRowLock('promotion_code_usages', codeUsageRow.id)
    const revert = track(handleOrderDeleted(deleted, subscriberCtx()))
    let reinstate: ReturnType<typeof track> | null = null
    try {
      await pollUntil('the revert to block on the code usage', async () => revert.settled() || (await countSessionsBlockedBy(codeUsageLock.holderPid)) >= 1)
      expect(revert.settled()).toBe(false)
      reinstate = track(handleOrderConfirmed(await undoDelete(fixture), subscriberCtx()))
      const pending = reinstate
      await pollUntil('the reinstate to wait on the lifecycle lock', async () => pending.settled() || (await countLifecycleLockWaiters(fixture.orderId)) >= 1)
      expect(reinstate.settled()).toBe(false)
    } finally {
      await codeUsageLock.release()
      await Promise.allSettled([revert.done, reinstate?.done])
    }
    await revert.done
    if (!reinstate) throw new Error('[internal] the reinstate was never started')
    await reinstate.done

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })
  }, CASE_TIMEOUT_MS)

  it('a revival to another live status reinstates through sales.order.revived', async () => {
    const fixture = await seedPromotedOrder()
    await setOrderStatus(fixture.orderId, 'canceled')
    await handleOrderCancelled(eventPayload(fixture, fixture.orderId), subscriberCtx())
    await setOrderStatus(fixture.orderId, 'on_hold')

    await handleOrderRevived({ ...eventPayload(fixture, fixture.orderId), previousStatus: 'canceled', status: 'on_hold' }, subscriberCtx())

    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })
    expect(await orderStatus(fixture.orderId)).toBe('on_hold')
  }, CASE_TIMEOUT_MS)

  it('a refused reinstatement cancels the revived order through the fenced sales.orders.update and notifies "cancelled"', async () => {
    const { fixture, otherOrderId, confirmed } = await seedRevivalWithClaimedCode()

    await handleOrderConfirmed(confirmed, subscriberCtx())

    expect(await orderStatus(fixture.orderId)).toBe('canceled')
    expect(cancelledEvents.map((event) => event.orderId)).toEqual([fixture.orderId])
    expect(notifiedOutcomes()).toEqual(['cancelled'])
    await handleOrderCancelled(cancelledEvents[0], subscriberCtx())
    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: false, codeUsageLive: false })
    expect(await usageOf(fixture, otherOrderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })
  }, CASE_TIMEOUT_MS)

  it('a revival delivered as both sales.order.revived and sales.order.confirmed cancels once and notifies once', async () => {
    const { fixture, confirmed } = await seedRevivalWithClaimedCode()
    const revived = { ...confirmed, previousStatus: 'canceled' }

    await Promise.all([handleOrderRevived(revived, subscriberCtx()), handleOrderConfirmed(confirmed, subscriberCtx())])
    await handleOrderConfirmed(confirmed, subscriberCtx())

    expect(await orderStatus(fixture.orderId)).toBe('canceled')
    expect(cancelledEvents.map((event) => event.orderId)).toEqual([fixture.orderId])
    expect(notifiedOutcomes()).toEqual(['cancelled'])
  }, CASE_TIMEOUT_MS)

  it('a re-cancel that sales refuses with 409 leaves the order live, notifies "not cancelled" and acknowledges', async () => {
    const { fixture, confirmed } = await seedRevivalWithClaimedCode()
    ordersRefusingCancel.add(fixture.orderId)

    await expect(handleOrderConfirmed(confirmed, subscriberCtx())).resolves.toBeUndefined()

    expect(await orderStatus(fixture.orderId)).toBe('confirmed')
    expect(cancelledEvents).toEqual([])
    expect(notifiedOutcomes()).toEqual(['not_cancelled'])
    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: false })
  }, CASE_TIMEOUT_MS)

  it('the refusal rolls back when the code use became reinstatable before the cancel could commit', async () => {
    const { fixture, otherOrderId, confirmed } = await seedRevivalWithClaimedCode()

    const refusalAboutToCancel = pauses.arm('before:sales.orders.update')
    const refusal = handleOrderConfirmed(confirmed, subscriberCtx())
    await refusalAboutToCancel.reached
    await setOrderStatus(otherOrderId, 'canceled')
    await handleOrderCancelled(eventPayload(fixture, otherOrderId), subscriberCtx())
    await handleOrderConfirmed(confirmed, subscriberCtx())
    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })

    refusalAboutToCancel.release()
    await refusal

    expect(await orderStatus(fixture.orderId)).toBe('confirmed')
    expect(cancelledEvents).toEqual([])
    expect(notifiedOutcomes()).toEqual([])
    expect(await codeCounter(fixture)).toEqual({ used: 1, active: false })
  }, CASE_TIMEOUT_MS)

  it('the refusal still cancels when the order moved to another live status before the cancel could commit', async () => {
    const { fixture, confirmed } = await seedRevivalWithClaimedCode()

    const refusalAboutToCancel = pauses.arm('before:sales.orders.update')
    const refusal = handleOrderConfirmed(confirmed, subscriberCtx())
    await refusalAboutToCancel.reached
    await setOrderStatus(fixture.orderId, 'on_hold')

    refusalAboutToCancel.release()
    await refusal

    expect(await orderStatus(fixture.orderId)).toBe('canceled')
    expect(cancelledEvents).toEqual([expect.objectContaining({ orderId: fixture.orderId, previousStatus: 'on_hold' })])
    expect(notifiedOutcomes()).toEqual(['cancelled'])
    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: false })
  }, CASE_TIMEOUT_MS)

  it('the refusal is superseded when the order was cancelled before the cancel could commit', async () => {
    const { fixture, confirmed } = await seedRevivalWithClaimedCode()

    const refusalAboutToCancel = pauses.arm('before:sales.orders.update')
    const refusal = handleOrderConfirmed(confirmed, subscriberCtx())
    await refusalAboutToCancel.reached
    await setOrderStatus(fixture.orderId, 'canceled')

    refusalAboutToCancel.release()
    await expect(refusal).resolves.toBeUndefined()

    expect(await orderStatus(fixture.orderId)).toBe('canceled')
    expect(cancelledEvents).toEqual([])
    expect(notifiedOutcomes()).toEqual([])
  }, CASE_TIMEOUT_MS)

  it('a move to another live status that sales refuses to cancel leaves the order live and notifies "not cancelled"', async () => {
    const { fixture, confirmed } = await seedRevivalWithClaimedCode()
    ordersRefusingCancel.add(fixture.orderId)

    const refusalAboutToCancel = pauses.arm('before:sales.orders.update')
    const refusal = handleOrderConfirmed(confirmed, subscriberCtx())
    await refusalAboutToCancel.reached
    await setOrderStatus(fixture.orderId, 'on_hold')

    refusalAboutToCancel.release()
    await expect(refusal).resolves.toBeUndefined()

    expect(await orderStatus(fixture.orderId)).toBe('on_hold')
    expect(cancelledEvents).toEqual([])
    expect(notifiedOutcomes()).toEqual(['not_cancelled'])
  }, CASE_TIMEOUT_MS)

  it('a confirmation redelivered while the refusal cancel is in flight waits on the fence and then skips the cancelled order', async () => {
    const { fixture, confirmed } = await seedRevivalWithClaimedCode()

    const cancelInFlight = pauses.arm('inside:sales.orders.update')
    const refusal = track(handleOrderConfirmed(confirmed, subscriberCtx()))
    let redelivery: ReturnType<typeof track> | null = null
    try {
      await cancelInFlight.reached
      redelivery = track(handleOrderConfirmed(confirmed, subscriberCtx()))
      const pending = redelivery
      await pollUntil('the redelivery to wait on the lifecycle lock', async () => pending.settled() || (await countLifecycleLockWaiters(fixture.orderId)) >= 1)
      expect(redelivery.settled()).toBe(false)
    } finally {
      cancelInFlight.release()
      await Promise.allSettled([refusal.done, redelivery?.done])
    }
    await refusal.done
    if (!redelivery) throw new Error('[internal] the redelivery was never started')
    await redelivery.done

    expect(await orderStatus(fixture.orderId)).toBe('canceled')
    expect(cancelledEvents.map((event) => event.orderId)).toEqual([fixture.orderId])
    expect(notifiedOutcomes()).toEqual(['cancelled'])
    expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: false })
  }, CASE_TIMEOUT_MS)

  it(`control: ${TIGHT_POOL} concurrent reinstates (read on the lock transaction) complete on a pool of ${TIGHT_POOL} connections`, async () => {
    const fixtures = await seedPromotedOrders(TIGHT_POOL)
    const confirmations: OrderEventPayload[] = []
    for (const fixture of fixtures) {
      await handleOrderDeleted(await deleteOrder(fixture), subscriberCtx())
      confirmations.push(await undoDelete(fixture))
    }
    const tight = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres!.getHost(),
      port: postgres!.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [Promotion, RuleGroup, Rule, Benefit, Code, GeneratedCode, CodeReservation, CodeUsage, PromotionUsage],
      debug: false,
      pool: { min: 0, max: TIGHT_POOL },
      driverOptions: { connectionTimeoutMillis: 1_500 },
    })
    const tightContainer = buildContainer(tight.em)
    const tightCtx: SubscriberCtx = { resolve: <T,>(name: string): T => tightContainer.resolve<T>(name), hasRegistration: (name: string) => tightContainer.hasRegistration(name) }

    let signalAcquired: () => void = () => undefined
    let signalRelease: () => void = () => undefined
    const acquired = new Promise<void>((resolve) => {
      signalAcquired = resolve
    })
    const releaseRequested = new Promise<void>((resolve) => {
      signalRelease = resolve
    })
    const holding = rootEm().transactional(async (trx) => {
      for (const fixture of fixtures) {
        await trx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`promotions_usage_lifecycle:${fixture.orderId}`])
      }
      signalAcquired()
      await releaseRequested
    })
    try {
      await Promise.race([acquired, holding])
      const delivered = Promise.allSettled(confirmations.map((payload) => handleOrderConfirmed(payload, tightCtx)))
      try {
        await pollUntil('every delivery to park on its lifecycle lock', async () => {
          const waiting = await Promise.all(fixtures.map((fixture) => countLifecycleLockWaiters(fixture.orderId)))
          return waiting.every((count) => count >= 1)
        })
      } finally {
        signalRelease()
        await holding
      }
      const outcomes = await delivered
      expect(outcomes.map((outcome) => outcome.status)).toEqual(fixtures.map(() => 'fulfilled'))
    } finally {
      await tight.close(true)
    }

    for (const fixture of fixtures) {
      expect(await usageOf(fixture, fixture.orderId)).toEqual({ promotionUsageLive: true, codeUsageLive: true })
    }
  }, CASE_TIMEOUT_MS)
})
