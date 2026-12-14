/** @jest-environment node */
/**
 * SPEC-055 §Release 5 acceptance RC8 (revert half, step PR1b): the order lifecycle revert
 * handlers under redelivery, stale events and real PostgreSQL concurrency. PR1c adds the
 * reinstate cases to this file.
 *
 * Real: both subscriber default exports (called the way the event dispatcher calls them, with
 * a bare `{ resolve }` context), `PromotionUsageService` and `PromotionCodeService` (fixtures
 * are written through their real `registerUsage` and `useCode`), and PostgreSQL with
 * independent pooled connections.
 *
 * Stand-in: `sales_orders (id, tenant_id, organization_id, status)`. `promotions` reaches
 * `sales` only through raw reads of that table, so "the row exists with this status, or it
 * does not" is all the sales side shows the handlers. Event delivery is driven by the test,
 * which pins each interleaving instead of leaving it to dispatcher timing.
 */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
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
import handleOrderDeleted from '../order-deleted-usage-revert'

jest.mock('../../events', () => ({ emitPromotionsEvent: jest.fn(async () => {}) }))
const { emitPromotionsEvent } = require('../../events') as { emitPromotionsEvent: jest.Mock }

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

type OrderEventPayload = { id: string; orderId: string; tenantId: string; organizationId: string }

type PromotedOrder = { tenantId: string; organizationId: string; orderId: string; promotionId: string; codeId: string }

type SubscriberCtx = { resolve: <T>(name: string) => T }

function buildContainer(em: EntityManager): AwilixContainer {
  const container = createContainer()
  container.register({ em: asValue(em), promotionUsageService: asValue(new PromotionUsageService()) })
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
    return { resolve: <T,>(name: string): T => container.resolve<T>(name) }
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
    container = buildContainer(orm.em)
  }, 120_000)

  beforeEach(() => {
    emitPromotionsEvent.mockClear()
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

  async function undoDelete(fixture: PromotedOrder): Promise<void> {
    await insertOrderRow(fixture, fixture.orderId, 'confirmed')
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

  async function holdRowLock(table: 'promotion_usages', id: string): Promise<{ release: () => Promise<void> }> {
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
    const tightCtx: SubscriberCtx = { resolve: <T,>(name: string): T => tightContainer.resolve<T>(name) }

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
})
