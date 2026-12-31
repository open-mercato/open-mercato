const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

const mockNotify = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../lib/opsNotification', () => ({
  ...jest.requireActual('../../lib/opsNotification'),
  notifyCheckoutAttentionRequired: (...args: unknown[]) => mockNotify(...args),
}))

import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import type { SalesAdjustmentDraft, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import { CommandBus, registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  CheckoutLink,
  CheckoutLinkCartTemplate,
  CheckoutLinkTemplate,
  CheckoutSession,
  CheckoutSessionAttempt,
  CheckoutSessionEvent,
  CheckoutTransaction,
} from '../../data/entities'
import { priceDelivery, toPricedOption } from '../../lib/deliveryPricing'
import { releaseCheckoutLinkSlot } from '../../lib/payLinkCartSeed'
import { readStoredShippingMethod } from '../../lib/sessionView'
import { appendPendingSessionEvents, writeCheckpoint } from '../../lib/submitCheckpoints'
import { submitCheckoutSession } from '../../lib/submitSaga'
import { Migration20260319151615 } from '../../migrations/Migration20260319151615'
import { Migration20260319190203 } from '../../migrations/Migration20260319190203'
import { Migration20260319190701 } from '../../migrations/Migration20260319190701'
import { Migration20260319212129 } from '../../migrations/Migration20260319212129'
import { Migration20261014082519_checkout } from '../../migrations/Migration20261014082519_checkout'
import { Migration20261109120000 } from '../../migrations/Migration20261109120000'
import { Migration20261119143000_checkout } from '../../migrations/Migration20261119143000_checkout'
import { Migration20261214172825_checkout } from '../../migrations/Migration20261214172825_checkout'
import { Migration20261214172900_checkout } from '../../migrations/Migration20261214172900_checkout'
import { Migration20261222150136_checkout } from '../../migrations/Migration20261222150136_checkout'
import { Migration20261223161355_checkout } from '../../migrations/Migration20261223161355_checkout'
import { Migration20261231120401_checkout } from '../../migrations/Migration20261231120401_checkout'
import '../index'
import type { SubmitLockResult } from '../submit'
import { buildCart, discountDraft, eur, line, type Row } from './submitHarness'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE = 'checkout_submit_saga_test'
const CASE_TIMEOUT_MS = 90_000
const POOL_MAX = 5
const PARALLEL_SUBMITS = 20

const MIGRATIONS = [
  Migration20260319151615,
  Migration20260319190203,
  Migration20260319190701,
  Migration20260319212129,
  Migration20261014082519_checkout,
  Migration20261109120000,
  Migration20261119143000_checkout,
  Migration20261214172825_checkout,
  Migration20261214172900_checkout,
  Migration20261222150136_checkout,
  Migration20261223161355_checkout,
  Migration20261231120401_checkout,
]

const STUB_TABLES = [
  `create table stub_stock_holds (idempotency_key text primary key, session_id uuid not null, state text not null)`,
  `create table stub_promotion_usages (order_id uuid not null, promotion_id text not null, primary key (order_id, promotion_id))`,
  `create table stub_code_uses (order_id uuid not null, code_id text not null, primary key (order_id, code_id))`,
]

const CHANNEL_ID = randomUUID()
const DRAFT_ENTRY = randomUUID()
const CANCELED_ENTRY = randomUUID()
const CART_UPDATED_AT = '2026-12-31T09:59:00.000Z'
const APPLIED = [{ promotionId: 'promo-cart-10', promotionName: 'Ten', effects: [{ type: 'CART_DISCOUNT' }] }]
const REFUSED_CODE = 'code-refused'

type Order = { id: string; number: string; statusEntryId: string; totals: Record<string, string>; lines: Array<{ id: string; cartLineId: string | null }> }

type CartBehaviour = { repriceOnLock?: boolean; codes?: string[] }

function requireTransaction(ctx: CommandRuntimeContext, commandId: string): EntityManager {
  const trx = ctx.transactionalEm as EntityManager | undefined
  if (!trx || !trx.isInTransaction() || !getTransactionLifetime(trx)) {
    throw new Error(`[internal] ${commandId} must run on the checkout transaction with its active lifetime`)
  }
  return trx
}

/**
 * The availability and promotions peers run their own SQL on `ctx.transactionalEm` (the checkout
 * transaction they join through the real command bus), so their rows commit or roll back with
 * the checkpoint. Sales and cart commit on their own, outside any checkout transaction.
 */
function registerPeerStubs(sales: ReturnType<typeof salesStub>) {
  const stub = (id: string, execute: CommandHandler<Row, unknown>['execute']): void => {
    registerCommand({ id, isUndoable: false, execute } as CommandHandler)
  }
  stub('availability.reserve', async (input, ctx) => {
    const trx = requireTransaction(ctx, 'availability.reserve')
    await trx.execute(
      `insert into stub_stock_holds (idempotency_key, session_id, state) values (?, ?, 'active') on conflict do nothing`,
      [input.idempotencyKey, input.sourceId],
    )
    return { reserved: true, reservationId: randomUUID(), status: 'active', lines: [], shortfall: [] }
  })
  stub('availability.release', async (input, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.execute(`update stub_stock_holds set state = 'released' where idempotency_key = ? and state = 'active'`, [input.idempotencyKey])
    return { released: true }
  })
  stub('availability.commit', async (input, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await em.execute(`update stub_stock_holds set state = 'committed' where idempotency_key = ? and state = 'active'`, [input.idempotencyKey])
    return { reservationId: null, status: 'committed', shortfall: [] }
  })
  stub('promotions.usage.register', async (input, ctx) => {
    const trx = requireTransaction(ctx, 'promotions.usage.register')
    for (const applied of input.appliedPromotions as Array<{ promotionId: string }>) {
      await trx.execute(`insert into stub_promotion_usages (order_id, promotion_id) values (?, ?)`, [input.orderId, applied.promotionId])
    }
    return { ok: true, budgetExceeded: [] }
  })
  stub('promotions.code.use', async (input, ctx) => {
    const trx = requireTransaction(ctx, 'promotions.code.use')
    if (input.codeId === REFUSED_CODE) throw new CrudHttpError(422, { error: 'code_invalid', code: 'code_invalid' })
    await trx.execute(`insert into stub_code_uses (order_id, code_id) values (?, ?)`, [input.orderId, input.codeId])
    return { ok: true }
  })
  stub('sales.orders.create', (input) => sales.create(input))
  stub('sales.orders.update', (input) => sales.update(input))
  stub('sales.documents.retire_creation_key', (input) => sales.retire(input))
}

function exactTotals(totals: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [field, value] of Object.entries(totals)) {
    if (field.endsWith('Exact') || value === undefined || value === null) continue
    const exact = totals[`${field}Exact`]
    result[field] = String(typeof exact === 'string' ? exact : value)
  }
  return result
}

function salesStub() {
  const orders = new Map<string, Order>()
  const keys = new Map<string, { state: 'created' | 'retired'; orderId: string | null }>()
  const calculation = new DefaultSalesCalculationService()
  const statusOf = (entry: string) => (entry === DRAFT_ENTRY ? 'draft' : entry === CANCELED_ENTRY ? 'canceled' : 'other')
  return {
    orders,
    async create(input: Row) {
      const key = input.creationKey as string
      const known = keys.get(key)
      if (known?.state === 'retired') throw new CrudHttpError(409, { error: 'retired', code: 'document_creation_key_retired' })
      if (known?.orderId) return { orderId: known.orderId, duplicate: true }
      const lines = input.lines as SalesLineSnapshot[]
      const computed = await calculation.calculateDocumentTotals({
        documentKind: 'order',
        lines,
        adjustments: input.adjustments as SalesAdjustmentDraft[],
        context: { tenantId: input.tenantId as string, organizationId: input.organizationId as string, currencyCode: 'EUR', amountDecimalPlaces: 2 },
      })
      const order: Order = {
        id: randomUUID(),
        number: `SO-${orders.size + 1}`,
        statusEntryId: input.statusEntryId as string,
        totals: exactTotals(computed.totals as Record<string, unknown>),
        lines: lines.map((entry, index) => ({ id: `order-line-${index + 1}`, cartLineId: (entry.metadata as Row | null)?.cartLineId as string })),
      }
      orders.set(order.id, order)
      keys.set(key, { state: 'created', orderId: order.id })
      return { orderId: order.id }
    },
    async update(input: Row) {
      const order = orders.get(input.id as string)
      if (!order) throw new CrudHttpError(404, { error: 'not found' })
      if (input.expectedStatusEntryId && order.statusEntryId !== input.expectedStatusEntryId) {
        throw new CrudHttpError(409, { error: 'conflict', code: 'order_status_conflict', currentStatus: statusOf(order.statusEntryId) })
      }
      order.statusEntryId = input.statusEntryId as string
      return { orderId: order.id }
    },
    async retire(input: Row) {
      const key = input.creationKey as string
      const known = keys.get(key)
      if (known?.orderId) return { retired: false, documentId: known.orderId }
      keys.set(key, { state: 'retired', orderId: null })
      return { retired: true }
    },
    lookup: {
      resolveOrderStatusEntryId: async ({ value }: { value: string }) => (value === 'draft' ? DRAFT_ENTRY : value === 'canceled' ? CANCELED_ENTRY : null),
      findDocumentByCreationKey: async ({ creationKey }: { creationKey: string }) => {
        const known = keys.get(creationKey)
        if (!known) return null
        const order = known.orderId ? orders.get(known.orderId) ?? null : null
        return { documentKind: 'order', state: known.state, document: order ? { ...order } : null }
      },
    },
  }
}

describeWithPostgres('checkout submit saga on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  let observer: Client
  let connection: { host: string; port: number; user: string; password: string; database: string }
  let built: Awaited<ReturnType<typeof buildCart>>
  let quotedTotals: Row
  const sales = salesStub()
  const carts = new Map<string, { holder: { sessionId: string; attempt: number } | null; behaviour: CartBehaviour }>()
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const scope = { tenantId, organizationId }

  const shippingMethod = {
    deliveryMethodCode: 'courier',
    providerKey: null,
    serviceCode: null,
    label: 'Courier',
    cost: eur('10.00'),
    estimatedDays: 2,
    quotedAt: '2026-12-31T09:59:30.000Z',
    source: 'flat_rate',
    taxRate: '23',
  }

  function cartOf(cartId: string) {
    const cart = carts.get(cartId)
    if (!cart) throw new CrudHttpError(404, { error: 'cart not found' })
    return cart
  }

  const cartService = {
    getCheckoutView: async ({ cartId }: { cartId: string }) => {
      const cart = cartOf(cartId)
      return {
        status: cart.holder ? 'locked' : 'active',
        checkoutSessionId: cart.holder?.sessionId ?? null,
        checkoutAttempt: cart.holder?.attempt ?? null,
        lockExpiresAt: null,
        channel: 'api',
        storeId: null,
        salesChannelId: CHANNEL_ID,
        currencyCode: 'EUR',
        locale: 'en',
        customerId: null,
        customerUserId: null,
        companyId: null,
        approvalId: null,
        updatedAt: CART_UPDATED_AT,
        totals: {},
      }
    },
    lock: async (input: { cartId: string; checkoutSessionId: string; checkoutAttempt: number }) => {
      const cart = cartOf(input.cartId)
      if (cart.holder && cart.holder.sessionId !== input.checkoutSessionId) throw new CrudHttpError(423, { error: 'locked', code: 'cart_locked' })
      cart.holder = { sessionId: input.checkoutSessionId, attempt: input.checkoutAttempt }
      return { cart: {}, priceChanges: cart.behaviour.repriceOnLock ? [{ reason: 'price_changed' }] : [] }
    },
    unlock: async (input: { cartId: string; checkoutSessionId: string; checkoutAttempt: number }) => {
      const cart = cartOf(input.cartId)
      if (!cart.holder || cart.holder.sessionId !== input.checkoutSessionId || cart.holder.attempt !== input.checkoutAttempt) {
        throw new CrudHttpError(404, { error: 'not locked by this attempt' })
      }
      cart.holder = null
      return { ok: true }
    },
    getSalesSnapshot: async ({ cartId }: { cartId: string }) => {
      const codes = cartOf(cartId).behaviour.codes ?? []
      return { ...built.snapshot, appliedCodes: codes.map((codeId) => ({ codeId, codeString: codeId.toUpperCase(), promotionId: 'promo-cart-10' })) }
    },
    getCheckoutPricingInput: async () => built.pricingInput,
  }

  function makeContainer(): AwilixContainer {
    const container = createContainer()
    container.register({
      em: asValue(orm.em.fork()),
      commandBus: asValue(new CommandBus()),
      cartService: asValue(cartService),
      salesCalculationService: asValue(new DefaultSalesCalculationService()),
      salesDocumentLookupService: asValue(sales.lookup),
      promotionsService: asValue({ evaluate: async () => ({ appliedPromotions: APPLIED }) }),
      policyResolutionService: asValue({}),
      paymentGatewayDescriptorService: asValue({
        listResolved: async () => [{ providerKey: 'stripe', label: 'Stripe', isConfigured: true, sessionConfig: { supportedCurrencies: '*' } }],
      }),
    })
    return container
  }

  function makeCtx(container: AwilixContainer = makeContainer()): CommandRuntimeContext {
    return {
      container,
      auth: { sub: randomUUID(), tenantId, orgId: organizationId } as CommandRuntimeContext['auth'],
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
    }
  }

  async function seedLink(maxCompletions: number | null): Promise<string> {
    const em = orm.em.fork()
    const link = em.create(CheckoutLink, {
      ...scope,
      name: 'Pay link',
      pricingMode: 'fixed',
      slug: `pay-${randomUUID()}`,
      status: 'active',
      maxCompletions,
      gatewayProviderKey: 'stripe',
      salesChannelId: CHANNEL_ID,
    } as never)
    em.persist(link)
    await em.flush()
    return (link as CheckoutLink).id
  }

  async function seedSession(options: { linkId?: string | null; behaviour?: CartBehaviour } = {}): Promise<{ sessionId: string; cartId: string }> {
    const cartId = randomUUID()
    carts.set(cartId, { holder: null, behaviour: options.behaviour ?? {} })
    const em = orm.em.fork()
    const session = em.create(CheckoutSession, {
      ...scope,
      tokenHash: randomUUID(),
      cartId,
      linkId: options.linkId ?? null,
      channel: 'api',
      status: 'open',
      step: 'review',
      currencyCode: 'EUR',
      locale: 'en',
      email: 'buyer@example.com',
      shippingAddress: { name: 'Ada Buyer', addressLine1: 'Main 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' },
      billingSameAsShipping: true,
      shippingMethod,
      paymentMethodCode: 'stripe',
      quotedTotals,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    } as never)
    em.persist(session)
    await em.flush()
    return { sessionId: (session as CheckoutSession).id, cartId }
  }

  async function submitInput(sessionId: string, idempotencyKey: string) {
    const [row] = await query<{ updated_at: Date }>('select updated_at from checkout_sessions where id = $1', [sessionId])
    return { sessionId, ...scope, idempotencyKey, expectedUpdatedAt: row.updated_at.toISOString() }
  }

  async function submit(sessionId: string, idempotencyKey = `submit-${randomUUID()}`) {
    return submitCheckoutSession(makeCtx(), await submitInput(sessionId, idempotencyKey))
  }

  async function settle(promise: Promise<unknown>) {
    return promise.then(
      (value) => ({ ok: true as const, value, status: null, code: null }),
      (error: unknown) => ({
        ok: false as const,
        value: error,
        status: isCrudHttpError(error) ? error.status : null,
        code: isCrudHttpError(error) ? ((error.body as Row | undefined)?.code ?? null) : null,
      }),
    )
  }

  async function query<T extends Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await observer.query<T>(sql, params)
    return result.rows
  }

  async function sessionRow(sessionId: string) {
    const [row] = await query<{ status: string; submit_attempt: number; submit_progress: string | null; sales_order_id: string | null; link_slot_attempt: number | null; failure_code: string | null }>(
      'select status, submit_attempt, submit_progress, sales_order_id, link_slot_attempt, failure_code from checkout_sessions where id = $1',
      [sessionId],
    )
    return row
  }

  async function attemptRows(sessionId: string) {
    return query<{ attempt: number; idempotency_key: string; outcome: string }>(
      'select attempt, idempotency_key, outcome from checkout_session_attempts where session_id = $1 order by attempt',
      [sessionId],
    )
  }

  async function linkRow(linkId: string) {
    const [row] = await query<{ active_reservation_count: number; completion_count: number; is_locked: boolean }>(
      'select active_reservation_count, completion_count, is_locked from checkout_links where id = $1',
      [linkId],
    )
    return row
  }

  async function holdBlocker(sql: string, params: unknown[]): Promise<Client> {
    const blocker = new Client(connection)
    await blocker.connect()
    await blocker.query('begin')
    await blocker.query(sql, params)
    return blocker
  }

  async function waitForBlockedBackends(count: number): Promise<void> {
    const deadline = Date.now() + 20_000
    for (;;) {
      const [row] = await query<{ waiting: string }>(
        `select count(*)::text as waiting from pg_stat_activity where datname = $1 and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
        [DATABASE],
      )
      if (Number(row.waiting) >= count) return
      if (Date.now() > deadline) throw new Error(`[internal] ${count} writers never reached the row lock`)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE, POSTGRES_USER: DATABASE, POSTGRES_PASSWORD: DATABASE })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(110_000)
      .start()
    connection = { host: postgres.getHost(), port: postgres.getMappedPort(5432), user: DATABASE, password: DATABASE, database: DATABASE }
    observer = new Client(connection)
    await observer.connect()
    for (const MigrationClass of MIGRATIONS) {
      const migration = Object.create(MigrationClass.prototype) as { up(): void | Promise<void> }
      const statements: string[] = []
      Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
      await migration.up()
      await observer.query('begin')
      for (const statement of statements) await observer.query(statement)
      await observer.query('commit')
    }
    for (const statement of STUB_TABLES) await observer.query(statement)
    orm = await MikroORM.init({
      host: connection.host,
      port: connection.port,
      user: connection.user,
      password: connection.password,
      dbName: DATABASE,
      entities: [CheckoutLinkTemplate, CheckoutLink, CheckoutLinkCartTemplate, CheckoutTransaction, CheckoutSession, CheckoutSessionEvent, CheckoutSessionAttempt],
      pool: { min: 1, max: POOL_MAX },
      driverOptions: { connectionTimeoutMillis: 5_000 },
    })
    registerPeerStubs(sales)
    built = await buildCart({ lines: [line()], adjustments: [discountDraft()] })
    const priced = await priceDelivery(makeContainer(), {
      pricingInput: built.pricingInput as never,
      option: toPricedOption(readStoredShippingMethod(shippingMethod)!, { code: 'EUR', decimalPlaces: 2 } as never),
      currency: { code: 'EUR', decimalPlaces: 2 } as never,
      scope: { ...scope, sessionId: randomUUID() },
    })
    quotedTotals = priced.quotedTotals as unknown as Row
  }, 180_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
      await observer?.end()
    } finally {
      await postgres?.stop()
    }
  }, 120_000)

  beforeEach(() => {
    mockEmitCheckoutEvent.mockClear()
    mockNotify.mockClear()
  })

  it('finalizes with the stock hold and the promotion writes committed on the checkout transactions', async () => {
    const { sessionId } = await seedSession({ behaviour: { codes: ['code-a', 'code-b'] } })

    const result = await submit(sessionId)

    expect(result).toEqual(expect.objectContaining({ status: 'finalized', sessionId, attempt: 1 }))
    const salesOrderId = (result as { salesOrderId: string }).salesOrderId
    expect(await sessionRow(sessionId)).toEqual(expect.objectContaining({ status: 'submitting', submit_attempt: 1, submit_progress: 'finalized', sales_order_id: salesOrderId }))
    expect(await attemptRows(sessionId)).toEqual([expect.objectContaining({ attempt: 1, outcome: 'in_flight' })])
    expect(await query('select state from stub_stock_holds where session_id = $1', [sessionId])).toEqual([{ state: 'committed' }])
    expect(await query('select promotion_id from stub_promotion_usages where order_id = $1', [salesOrderId])).toEqual([{ promotion_id: 'promo-cart-10' }])
    expect(await query('select code_id from stub_code_uses where order_id = $1 order by code_id', [salesOrderId])).toEqual([{ code_id: 'code-a' }, { code_id: 'code-b' }])
    const kinds = await query<{ kind: string }>('select kind from checkout_session_events where session_id = $1 order by created_at, id', [sessionId])
    expect(kinds.map((row) => row.kind)).toEqual(expect.arrayContaining(['cart_locked', 'stock_reserved', 'document_created', 'promotions_registered']))
  }, CASE_TIMEOUT_MS)

  it('rolls the whole step 6c back with the finalized checkpoint when a code is refused, then cancels the order', async () => {
    const { sessionId, cartId } = await seedSession({ behaviour: { codes: ['code-a', REFUSED_CODE] } })

    const outcome = await settle(submit(sessionId))

    expect(outcome).toEqual(expect.objectContaining({ ok: false, status: 409, code: 'promotion_unavailable' }))
    const row = await sessionRow(sessionId)
    expect(row).toEqual(expect.objectContaining({ status: 'failed', submit_progress: 'compensated', failure_code: 'promotion_unavailable' }))
    expect(sales.orders.get(row.sales_order_id!)?.statusEntryId).toBe(CANCELED_ENTRY)
    expect(await query('select 1 from stub_promotion_usages where order_id = $1', [row.sales_order_id])).toEqual([])
    expect(await query('select 1 from stub_code_uses where order_id = $1', [row.sales_order_id])).toEqual([])
    expect(await query(`select 1 from checkout_session_events where session_id = $1 and kind = 'promotions_registered'`, [sessionId])).toEqual([])
    expect(await attemptRows(sessionId)).toEqual([expect.objectContaining({ attempt: 1, outcome: 'failed' })])
    expect(carts.get(cartId)?.holder).toBeNull()
  }, CASE_TIMEOUT_MS)

  it('starts exactly one attempt when two step 0s race on one session', async () => {
    const { sessionId } = await seedSession()
    const blocker = await holdBlocker('select id from checkout_sessions where id = $1 for update', [sessionId])
    let outcomes: Awaited<ReturnType<typeof settle>>[]
    try {
      const racing = Promise.all([settle(submit(sessionId)), settle(submit(sessionId))])
      await waitForBlockedBackends(2)
      await blocker.query('commit')
      outcomes = await racing
    } finally {
      await blocker.end()
    }

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1)
    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([expect.objectContaining({ status: 409, code: 'session_not_open' })])
    expect(await attemptRows(sessionId)).toEqual([expect.objectContaining({ attempt: 1 })])
    expect(await sessionRow(sessionId)).toEqual(expect.objectContaining({ submit_attempt: 1, submit_progress: 'finalized' }))
  }, CASE_TIMEOUT_MS)

  it('gives the last slot of a one-use link to exactly one of two racing sessions', async () => {
    const linkId = await seedLink(1)
    const first = await seedSession({ linkId })
    const second = await seedSession({ linkId })
    const blocker = await holdBlocker('select id from checkout_links where id = $1 for update', [linkId])
    let outcomes: Awaited<ReturnType<typeof settle>>[]
    try {
      const racing = Promise.all([settle(submit(first.sessionId)), settle(submit(second.sessionId))])
      await waitForBlockedBackends(2)
      await blocker.query('commit')
      outcomes = await racing
    } finally {
      await blocker.end()
    }

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1)
    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([expect.objectContaining({ status: 409, code: 'link_usage_limit_reached' })])
    const winner = outcomes[0].ok ? first : second
    const loser = outcomes[0].ok ? second : first
    expect(await sessionRow(winner.sessionId)).toEqual(expect.objectContaining({ submit_progress: 'finalized', link_slot_attempt: 1 }))
    expect(await sessionRow(loser.sessionId)).toEqual(expect.objectContaining({ status: 'open', submit_attempt: 0, link_slot_attempt: null }))
    expect(await attemptRows(loser.sessionId)).toEqual([])
    expect(await linkRow(linkId)).toEqual({ active_reservation_count: 1, completion_count: 0, is_locked: true })
  }, CASE_TIMEOUT_MS)

  it('keeps a held session slot through releaseReservations and still refuses the next session (RL-86)', async () => {
    const linkId = await seedLink(1)
    const holder = await seedSession({ linkId })
    await submit(holder.sessionId)
    await observer.query('update checkout_links set active_reservation_count = 3 where id = $1', [linkId])

    const { result } = await (makeCtx().container.resolve('commandBus') as CommandBus).execute<Row, Row>('checkout.link.releaseReservations', {
      input: { id: linkId },
      ctx: makeCtx(),
    })

    expect(result).toEqual(expect.objectContaining({ ok: true, releasedCount: 0, activeReservationCount: 1, isLocked: true }))
    expect(await linkRow(linkId)).toEqual({ active_reservation_count: 1, completion_count: 0, is_locked: true })
    const next = await seedSession({ linkId })
    expect(await settle(submit(next.sessionId))).toEqual(expect.objectContaining({ ok: false, status: 409, code: 'link_usage_limit_reached' }))
    expect(await sessionRow(next.sessionId)).toEqual(expect.objectContaining({ status: 'open', submit_attempt: 0 }))
  }, CASE_TIMEOUT_MS)

  it('lets a stale step writer lose after a reopen and write nothing', async () => {
    const { sessionId } = await seedSession()
    const bus = makeCtx().container.resolve('commandBus') as CommandBus
    const { result: lock } = await bus.execute<Row, SubmitLockResult>('checkout.session.lock', {
      input: await submitInput(sessionId, `submit-${randomUUID()}`),
      ctx: makeCtx(),
    })
    expect(await sessionRow(sessionId)).toEqual(expect.objectContaining({ status: 'submitting', submit_progress: 'locked' }))
    const { result: reopened } = await bus.execute<Row, Row>('checkout.session.compensate', {
      input: { sessionId, ...scope, attempt: lock.attempt, failure: { code: 'price_changed', httpStatus: 409, atStep: '2' } },
      ctx: makeCtx(),
    })
    expect(reopened).toEqual(expect.objectContaining({ outcome: 'reopened' }))

    const stale = await settle(bus.execute('checkout.session.reserveStock', { input: { lock }, ctx: makeCtx() }))

    expect(stale).toEqual(expect.objectContaining({ ok: false, status: 409, code: 'submit_interrupted' }))
    expect(await sessionRow(sessionId)).toEqual(expect.objectContaining({ status: 'open', submit_attempt: 1, submit_progress: null }))
    expect(await query('select 1 from stub_stock_holds where session_id = $1', [sessionId])).toEqual([])
    expect(await query(`select 1 from checkout_session_events where session_id = $1 and kind = 'stock_reserved'`, [sessionId])).toEqual([])
    const lostCheckpoint = await writeCheckpoint(orm.em.fork(), scope, {
      sessionId,
      attempt: lock.attempt,
      eligibleStatuses: ['submitting'],
      expectedPrior: ['locked'],
      set: { submitProgress: 'stock_reserved' },
    })
    expect(lostCheckpoint).toBe(false)
    expect(await attemptRows(sessionId)).toEqual([expect.objectContaining({ attempt: 1, outcome: 'failed' })])
  }, CASE_TIMEOUT_MS)

  it('decrements a released slot once when two callers release it', async () => {
    const linkId = await seedLink(null)
    const { sessionId } = await seedSession({ linkId })
    await submit(sessionId)
    await observer.query('update checkout_links set active_reservation_count = active_reservation_count + 1 where id = $1', [linkId])
    expect(await linkRow(linkId)).toEqual(expect.objectContaining({ active_reservation_count: 2, is_locked: true }))
    const release = () => orm.em.fork().transactional((trx) =>
      releaseCheckoutLinkSlot(trx as EntityManager, { scope, sessionId, linkId, attempt: 1, completed: false }))

    const blocker = await holdBlocker('select id from checkout_sessions where id = $1 for update', [sessionId])
    let released: boolean[]
    try {
      const racing = Promise.all([release(), release()])
      await waitForBlockedBackends(2)
      await blocker.query('commit')
      released = await racing
    } finally {
      await blocker.end()
    }

    expect(released.sort()).toEqual([false, true])
    expect(await linkRow(linkId)).toEqual({ active_reservation_count: 1, completion_count: 0, is_locked: true })
    expect(await sessionRow(sessionId)).toEqual(expect.objectContaining({ link_slot_attempt: null }))
  }, CASE_TIMEOUT_MS)

  it('keeps every pending event appended under concurrency, the owed head first', async () => {
    const { sessionId } = await seedSession()
    const entry = (eventId: string) => ({ eventId, payload: { sessionId } })
    await appendPendingSessionEvents(orm.em.fork(), scope, sessionId, [entry('checkout.session.failed')])
    const append = (eventId: string) => orm.em.fork().transactional((trx) =>
      appendPendingSessionEvents(trx as EntityManager, scope, sessionId, [entry(eventId)]))

    const blocker = await holdBlocker('select id from checkout_sessions where id = $1 for update', [sessionId])
    try {
      const racing = Promise.all([append('checkout.session.completed'), append('checkout.session.expired')])
      await waitForBlockedBackends(2)
      await blocker.query('commit')
      await racing
    } finally {
      await blocker.end()
    }

    const [row] = await query<{ pending_events: Array<{ eventId: string }> }>('select pending_events from checkout_sessions where id = $1', [sessionId])
    expect(row.pending_events).toHaveLength(3)
    expect(row.pending_events[0].eventId).toBe('checkout.session.failed')
    expect(row.pending_events.slice(1).map((event) => event.eventId).sort()).toEqual(['checkout.session.completed', 'checkout.session.expired'])
  }, CASE_TIMEOUT_MS)

  it(`finalizes ${PARALLEL_SUBMITS} parallel submits on a pool of ${POOL_MAX} without a pool timeout`, async () => {
    const sessions = await Promise.all(Array.from({ length: PARALLEL_SUBMITS }, () => seedSession({ behaviour: { codes: ['code-a'] } })))

    const outcomes = await Promise.all(sessions.map(({ sessionId }) => settle(submit(sessionId))))

    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([])
    const rows = await query<{ submit_progress: string }>(
      'select submit_progress from checkout_sessions where id = any($1::uuid[])',
      [sessions.map((session) => session.sessionId)],
    )
    expect(rows.map((row) => row.submit_progress)).toEqual(Array(PARALLEL_SUBMITS).fill('finalized'))
    const [holds] = await query<{ committed: string }>(
      `select count(*)::text as committed from stub_stock_holds where session_id = any($1::uuid[]) and state = 'committed'`,
      [sessions.map((session) => session.sessionId)],
    )
    expect(Number(holds.committed)).toBe(PARALLEL_SUBMITS)
  }, CASE_TIMEOUT_MS)

  it('enforces the attempt-row unique keys and refuses a replayed key without starting an attempt', async () => {
    const { sessionId } = await seedSession({ behaviour: { repriceOnLock: true } })
    const key = `submit-${randomUUID()}`
    expect(await settle(submit(sessionId, key))).toEqual(expect.objectContaining({ ok: false, status: 409, code: 'price_changed' }))
    expect(await sessionRow(sessionId)).toEqual(expect.objectContaining({ status: 'open', submit_attempt: 1 }))

    expect(await settle(submit(sessionId, key))).toEqual(expect.objectContaining({ ok: false, status: 409, code: 'submit_in_progress' }))
    expect(await sessionRow(sessionId)).toEqual(expect.objectContaining({ status: 'open', submit_attempt: 1, submit_progress: null }))
    expect(await attemptRows(sessionId)).toEqual([expect.objectContaining({ attempt: 1, idempotency_key: key, outcome: 'failed' })])

    const insert = (attempt: number, idempotencyKey: string, session = sessionId) => observer.query(
      `insert into checkout_session_attempts (organization_id, tenant_id, session_id, attempt, idempotency_key, created_at, updated_at)
       values ($1, $2, $3, $4, $5, now(), now())`,
      [organizationId, tenantId, session, attempt, idempotencyKey],
    )
    await expect(insert(1, `other-${randomUUID()}`)).rejects.toMatchObject({ code: '23505', constraint: 'checkout_session_attempts_attempt_unique' })
    await expect(insert(2, key)).rejects.toMatchObject({ code: '23505', constraint: 'checkout_session_attempts_idempotency_key_unique' })
    const other = await seedSession()
    await expect(insert(1, key, other.sessionId)).resolves.toBeDefined()
  }, CASE_TIMEOUT_MS)
})
