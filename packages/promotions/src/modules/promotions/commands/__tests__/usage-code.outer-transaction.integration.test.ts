/** @jest-environment node */
process.env.ENABLE_CRUD_API_CACHE = 'true'

type CallerPhase = 'open' | 'committed' | 'rolled_back'
const callerState: { phase: CallerPhase } = { phase: 'open' }
const mockEmitted: Array<{ eventId: string; phase: CallerPhase }> = []
jest.mock('../../events', () => ({
  emitPromotionsEvent: async (eventId: string) => {
    mockEmitted.push({ eventId, phase: callerState.phase })
  },
}))

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
  type TransactionOutcome,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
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
import '../codes'
import '../usage'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE = 'promotions_outer_transaction_test'
const CASE_TIMEOUT_MS = 60_000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

class CallerRollback extends Error {}

/**
 * D-CH4-4 = A: `promotions.usage.register` and `promotions.code.use`, through the real command bus,
 * on one caller transaction that also writes its own row, the way checkout's submit step 6c runs
 * them: `ctx.transactionalEm` with an active transaction lifetime, a trusted system actor and a
 * scope-only `auth`. Rolling the caller back leaves no promotion write; committing leaves one of
 * each; a budget-exceeded answer is the caller's signal to roll back.
 */
describeWithPostgres('promotions usage and code use on a caller transaction (PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm
  const deleteByTags = jest.fn(async (_tags: string[]) => 0)
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }

  function makeContainer(): AwilixContainer {
    const container = createContainer()
    container.register({
      em: asValue(orm.em.fork()),
      commandBus: asValue(new CommandBus()),
      promotionUsageService: asValue(new PromotionUsageService()),
      cache: asValue({ get: async () => null, set: async () => undefined, deleteByTags }),
    })
    container.register('promotionCodeService', asValue(new PromotionCodeService(container as never)))
    return container
  }

  function callerContext(container: AwilixContainer, trx: EntityManager): CommandRuntimeContext {
    const { ctx } = buildTrustedCommandContext({ ...scope, actorType: 'system', reason: 'checkout.submit' })
    return {
      ...ctx,
      container,
      auth: { tenantId: scope.tenantId, orgId: scope.organizationId } as CommandRuntimeContext['auth'],
      transactionalEm: trx,
    }
  }

  async function inCallerTransaction(
    work: (bus: CommandBus, ctx: CommandRuntimeContext, trx: EntityManager) => Promise<void>,
  ): Promise<CallerPhase> {
    const container = makeContainer()
    const bus = container.resolve('commandBus') as CommandBus
    const completion: { settle?: (outcome: TransactionOutcome) => Promise<void> } = {}
    callerState.phase = 'open'
    try {
      await orm.em.fork().transactional(async (trx) => {
        const lifetime = beginTransactionLifetime(trx as EntityManager)
        completion.settle = AsyncLocalStorage.bind((outcome: TransactionOutcome) => {
          ;(trx as EntityManager).resetTransactionContext()
          return completeTransactionLifetime(trx as EntityManager, lifetime, outcome)
        })
        await trx.execute('insert into caller_rows (id) values (?)', [randomUUID()])
        await work(bus, callerContext(container, trx as EntityManager), trx as EntityManager)
      })
    } catch (error) {
      callerState.phase = 'rolled_back'
      await completion.settle?.('rolled_back')
      if (error instanceof CallerRollback) return 'rolled_back'
      throw error
    }
    callerState.phase = 'committed'
    await completion.settle?.('committed')
    return 'committed'
  }

  async function seed(options: { maxBudget?: string } = {}) {
    const em = orm.em.fork()
    const promotion = em.create(Promotion, {
      ...scope,
      name: 'Ten percent',
      order: 1,
      active: true,
      maxBudget: options.maxBudget ?? null,
      budgetCurrency: options.maxBudget ? 'EUR' : null,
    } as never)
    const code = em.create(Code, {
      ...scope,
      name: 'Spring',
      type: 'static',
      code: `SPRING${randomUUID().slice(0, 6).toUpperCase()}`,
      usage: 'multiple',
      usageAmount: 5,
      active: true,
    } as never)
    em.persist([promotion, code])
    await em.flush()
    return { promotion: promotion as Promotion, code: code as Code, orderId: randomUUID(), cartId: randomUUID() }
  }

  function register(bus: CommandBus, ctx: CommandRuntimeContext, fixture: Awaited<ReturnType<typeof seed>>, amountNet = '2.00') {
    return bus.execute<unknown, { ok: true; budgetExceeded: string[] }>('promotions.usage.register', {
      input: {
        orderId: fixture.orderId,
        orderType: 'order',
        customerId: null,
        currency: 'EUR',
        appliedPromotions: [{
          promotionId: fixture.promotion.id,
          promotionName: fixture.promotion.name,
          effects: [{ type: 'CART_DISCOUNT', amountNet, amountGross: amountNet }],
        }],
      },
      ctx,
    })
  }

  function useCode(bus: CommandBus, ctx: CommandRuntimeContext, fixture: Awaited<ReturnType<typeof seed>>) {
    return bus.execute('promotions.code.use', {
      input: {
        codeId: fixture.code.id,
        codeString: fixture.code.code,
        cartId: fixture.cartId,
        orderId: fixture.orderId,
        customerId: null,
        type: 'static',
      },
      ctx,
    })
  }

  async function writes(fixture: Awaited<ReturnType<typeof seed>>) {
    const em = orm.em.fork()
    const [usages] = await em.execute<Array<{ count: number }>>('select count(*)::int as count from promotion_usages where order_id = ?', [fixture.orderId])
    const [codeUses] = await em.execute<Array<{ count: number }>>('select count(*)::int as count from promotion_code_usages where order_id = ?', [fixture.orderId])
    const [code] = await em.execute<Array<{ used: number }>>('select used from promotion_codes where id = ?', [fixture.code.id])
    return { usages: usages.count, codeUses: codeUses.count, used: code.used }
  }

  async function callerRows(): Promise<number> {
    const [row] = await orm.em.fork().execute<Array<{ count: number }>>('select count(*)::int as count from caller_rows')
    return row.count
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE, POSTGRES_USER: DATABASE, POSTGRES_PASSWORD: DATABASE })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(110_000)
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE,
      user: DATABASE,
      password: DATABASE,
      entities: [Promotion, RuleGroup, Rule, Benefit, Code, GeneratedCode, CodeReservation, CodeUsage, PromotionUsage],
      debug: false,
      pool: { min: 0, max: 4 },
    })
    await orm.schema.create()
    await orm.em.fork().execute('create table caller_rows (id uuid primary key)')
  }, 180_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 120_000)

  beforeEach(() => {
    mockEmitted.length = 0
    deleteByTags.mockClear()
  })

  it('leaves zero usage, code-use or counter rows when the caller rolls back', async () => {
    const fixture = await seed()
    const before = await callerRows()

    const outcome = await inCallerTransaction(async (bus, ctx) => {
      expect((await register(bus, ctx, fixture)).result).toEqual({ ok: true, budgetExceeded: [] })
      await useCode(bus, ctx, fixture)
      throw new CallerRollback()
    })

    expect(outcome).toBe('rolled_back')
    expect(await writes(fixture)).toEqual({ usages: 0, codeUses: 0, used: 0 })
    expect(await callerRows()).toBe(before)
  }, CASE_TIMEOUT_MS)

  it('commits exactly one usage, one code use and one counter step with the caller, and its effects ran by then', async () => {
    const fixture = await seed()
    const before = await callerRows()

    const outcome = await inCallerTransaction(async (bus, ctx) => {
      await register(bus, ctx, fixture)
      await useCode(bus, ctx, fixture)
    })

    expect(outcome).toBe('committed')
    expect(await writes(fixture)).toEqual({ usages: 1, codeUses: 1, used: 1 })
    expect(await callerRows()).toBe(before + 1)
    expect(mockEmitted.filter((entry) => entry.eventId === 'promotions.usage.registered')).toHaveLength(1)
    const invalidated = deleteByTags.mock.calls.flatMap(([tags]) => tags)
    expect(invalidated.some((tag) => tag.includes(fixture.code.id))).toBe(true)
  }, CASE_TIMEOUT_MS)

  it('answers budgetExceeded without writing the usage, and the caller rolling back keeps the code unused', async () => {
    const fixture = await seed({ maxBudget: '1.00' })

    const outcome = await inCallerTransaction(async (bus, ctx) => {
      const { result } = await register(bus, ctx, fixture, '5.00')
      expect(result).toEqual({ ok: true, budgetExceeded: [fixture.promotion.id] })
      await useCode(bus, ctx, fixture)
      throw new CallerRollback()
    })

    expect(outcome).toBe('rolled_back')
    expect(await writes(fixture)).toEqual({ usages: 0, codeUses: 0, used: 0 })
    expect(mockEmitted.map((entry) => entry.eventId)).toContain('promotions.promotion.budget_exhausted')
  }, CASE_TIMEOUT_MS)

  it('refuses an exhausted code with 422 inside the caller transaction', async () => {
    const fixture = await seed()
    await orm.em.fork().execute('update promotion_codes set used = usage_amount, active = false where id = ?', [fixture.code.id])

    let refused: unknown = null
    const outcome = await inCallerTransaction(async (bus, ctx) => {
      await register(bus, ctx, fixture)
      try {
        await useCode(bus, ctx, fixture)
      } catch (error) {
        refused = error
        throw new CallerRollback()
      }
    })

    expect(outcome).toBe('rolled_back')
    expect(isCrudHttpError(refused) && refused.status).toBe(422)
    expect(await writes(fixture)).toEqual({ usages: 0, codeUses: 0, used: 5 })
  }, CASE_TIMEOUT_MS)
})
