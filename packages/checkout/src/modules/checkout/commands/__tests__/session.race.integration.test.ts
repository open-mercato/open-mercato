const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { PrivacyEraseResult } from '@open-mercato/shared/modules/privacy'
import { CheckoutSession, CheckoutSessionEvent } from '../../data/entities'
import type { CartCheckoutView } from '../../lib/cartCheckoutView'
import { createCheckoutSessionPrivacyHandler } from '../../lib/privacy'
import { Migration20261214172825_checkout } from '../../migrations/Migration20261214172825_checkout'
import { cancelSessionCommand, createSessionCommand } from '../session'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 60_000
const DATABASE = 'checkout_session_race_test'

/**
 * One live session per cart under real concurrency (§9.0): two `checkout.session.create` calls on
 * one cart, through the real command and the real partial unique index, leave exactly one live
 * session; the loser of the supersede status CAS skips the row without reporting it, and each
 * session is cancelled, recorded and announced once.
 */
describeWithPostgres('checkout.session.create concurrency on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  let observer: Client
  let connection: { host: string; port: number; user: string; password: string; database: string }
  const tenantId = randomUUID()
  const organizationId = randomUUID()

  const view: CartCheckoutView = {
    status: 'active',
    checkoutSessionId: null,
    checkoutAttempt: null,
    lockExpiresAt: null,
    channel: 'api',
    storeId: null,
    salesChannelId: randomUUID(),
    currencyCode: 'EUR',
    locale: 'en',
    customerId: null,
    customerUserId: null,
    companyId: null,
    approvalId: null,
    updatedAt: new Date().toISOString(),
    totals: {},
  }

  function context(): CommandRuntimeContext {
    const registry: Record<string, unknown> = {
      em: orm.em.fork(),
      cartService: { getCheckoutView: async () => view },
      salesDocumentLookupService: { findDocumentByCreationKey: async () => null },
    }
    return {
      container: { resolve: (name: string) => registry[name] } as never,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
  }

  function create(cartId: string) {
    return createSessionCommand.execute({ source: 'cart', cartId, tenantId, organizationId }, context())
  }

  async function sessionsOf(cartId: string): Promise<Array<{ id: string; status: string }>> {
    const result = await observer.query<{ id: string; status: string }>(
      'select id, status from checkout_sessions where cart_id = $1 order by created_at, id',
      [cartId],
    )
    return result.rows
  }

  async function cancelEventsFor(sessionId: string): Promise<number> {
    const result = await observer.query<{ count: string }>(
      `select count(*)::text as count from checkout_session_events where session_id = $1 and kind = 'session_canceled'`,
      [sessionId],
    )
    return Number(result.rows[0].count)
  }

  function cancelledEmitsFor(sessionId: string): number {
    return mockEmitCheckoutEvent.mock.calls.filter(
      ([eventId, payload]) => eventId === 'checkout.session.cancelled' && (payload as { sessionId?: string }).sessionId === sessionId,
    ).length
  }

  async function waitForBlockedBackends(count: number): Promise<void> {
    const deadline = Date.now() + 20_000
    for (;;) {
      const result = await observer.query<{ waiting: string }>(
        `select count(*)::text as waiting from pg_stat_activity
          where datname = $1 and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
        [DATABASE],
      )
      if (Number(result.rows[0].waiting) >= count) return
      if (Date.now() > deadline) throw new Error('[internal] the concurrent creates never reached the row lock')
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
    connection = {
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      user: DATABASE,
      password: DATABASE,
      database: DATABASE,
    }
    observer = new Client(connection)
    await observer.connect()
    const migration = Object.create(Migration20261214172825_checkout.prototype) as Migration20261214172825_checkout
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration.up()
    for (const statement of statements) await observer.query(statement)
    orm = await MikroORM.init({
      host: connection.host,
      port: connection.port,
      user: connection.user,
      password: connection.password,
      dbName: DATABASE,
      entities: [CheckoutSession, CheckoutSessionEvent],
      pool: { min: 1, max: 6 },
    })
  }, 120_000)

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
  })

  it('leaves exactly one live session when two creates run on a fresh cart', async () => {
    const cartId = randomUUID()

    const results = await Promise.all([create(cartId), create(cartId)])

    const rows = await sessionsOf(cartId)
    expect(rows).toHaveLength(2)
    expect(rows.filter((row) => row.status === 'open')).toHaveLength(1)
    expect(rows.filter((row) => row.status === 'canceled')).toHaveLength(1)
    const live = rows.find((row) => row.status === 'open')!
    const superseded = rows.find((row) => row.status === 'canceled')!
    expect(results.map((result) => result.session.id).sort()).toEqual(rows.map((row) => row.id).sort())
    expect(await cancelEventsFor(superseded.id)).toBe(1)
    expect(cancelledEmitsFor(superseded.id)).toBe(1)
    expect(cancelledEmitsFor(live.id)).toBe(0)
  }, CASE_TIMEOUT_MS)

  it('records and announces one cancellation when a buyer cancel races a superseding create', async () => {
    const cartId = randomUUID()
    const target = await create(cartId)
    mockEmitCheckoutEvent.mockClear()

    const blocker = new Client(connection)
    await blocker.connect()
    let outcomes: PromiseSettledResult<unknown>[]
    try {
      await blocker.query('begin')
      await blocker.query('select id from checkout_sessions where id = $1 for update', [target.session.id])

      const racing = Promise.allSettled([
        cancelSessionCommand.execute(
          { sessionId: target.session.id, tenantId, organizationId, reason: 'buyer' },
          context(),
        ),
        create(cartId),
      ])
      await waitForBlockedBackends(2)
      await blocker.query('commit')
      outcomes = await racing
    } finally {
      await blocker.end()
    }

    const [cancelOutcome, createOutcome] = outcomes
    expect(createOutcome.status).toBe('fulfilled')
    if (cancelOutcome.status === 'rejected') {
      expect(cancelOutcome.reason).toEqual(expect.objectContaining({
        status: 409,
        body: expect.objectContaining({ code: 'session_not_open' }),
      }))
    }
    const rows = await sessionsOf(cartId)
    expect(rows.find((row) => row.id === target.session.id)?.status).toBe('canceled')
    expect(rows.filter((row) => row.status === 'open')).toHaveLength(1)
    expect(await cancelEventsFor(target.session.id)).toBe(1)
    expect(cancelledEmitsFor(target.session.id)).toBe(1)
  }, CASE_TIMEOUT_MS)

  it('retains personal data and reports a blocker when submission wins the erasure row lock', async () => {
    const target = await create(randomUUID())
    const email = `qa-erasure-${randomUUID()}@example.test`
    const phone = '+48123456789'
    await observer.query('update checkout_sessions set email = $1, phone = $2 where id = $3', [email, phone, target.session.id])
    const handler = createCheckoutSessionPrivacyHandler({ em: orm.em.fork() })
    const blocker = new Client(connection)
    await blocker.connect()
    let erasure: Promise<PrivacyEraseResult> | undefined
    try {
      await blocker.query('begin')
      await blocker.query('select id from checkout_sessions where id = $1 for update', [target.session.id])
      erasure = handler.eraseSubject!({
        scope: { tenantId, organizationId },
        lookup: { emails: [email] },
      }, { dryRun: false, mode: 'anonymize' })
      await waitForBlockedBackends(1)
      await blocker.query("update checkout_sessions set status = 'submitting', updated_at = now() where id = $1", [target.session.id])
      await blocker.query('commit')

      const result = await erasure
      expect(result.anonymized).toBe(0)
      expect(result.anonymizedRefs).toEqual([])
      expect(result.blockers).toEqual([
        expect.objectContaining({ table: 'checkout_sessions', count: 1, reason: 'open_case' }),
      ])
      const stored = await observer.query('select status, email, phone from checkout_sessions where id = $1', [target.session.id])
      expect(stored.rows).toEqual([{ status: 'submitting', email, phone }])
    } finally {
      await blocker.end()
      if (erasure) await Promise.allSettled([erasure])
    }
  }, CASE_TIMEOUT_MS)

  it('tolerates losing the supersede CAS and still ends with one live session', async () => {
    const cartId = randomUUID()
    const earlier = await create(cartId)
    mockEmitCheckoutEvent.mockClear()

    const blocker = new Client(connection)
    await blocker.connect()
    try {
      await blocker.query('begin')
      await blocker.query('select id from checkout_sessions where id = $1 for update', [earlier.session.id])

      const racing = Promise.allSettled([create(cartId), create(cartId)])
      await waitForBlockedBackends(2)
      await blocker.query('commit')
      const results = await racing

      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
    } finally {
      await blocker.end()
    }

    const rows = await sessionsOf(cartId)
    expect(rows).toHaveLength(3)
    expect(rows.filter((row) => row.status === 'open')).toHaveLength(1)
    expect(rows.find((row) => row.id === earlier.session.id)?.status).toBe('canceled')
    expect(await cancelEventsFor(earlier.session.id)).toBe(1)
    expect(cancelledEmitsFor(earlier.session.id)).toBe(1)
    for (const row of rows.filter((candidate) => candidate.status === 'canceled')) {
      expect(await cancelEventsFor(row.id)).toBe(1)
      expect(cancelledEmitsFor(row.id)).toBe(1)
    }
  }, CASE_TIMEOUT_MS)
})
