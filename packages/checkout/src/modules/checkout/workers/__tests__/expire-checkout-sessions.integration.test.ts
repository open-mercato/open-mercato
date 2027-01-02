const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

let mockLockGate: { reached: () => void; release: Promise<void> } | null = null
jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: async () => {
    const gate = mockLockGate
    if (!gate) return
    gate.reached()
    await gate.release
  },
}))

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CheckoutSession, CheckoutSessionEvent } from '../../data/entities'
import type { CartCheckoutView } from '../../lib/cartCheckoutView'
import { Migration20261214172825_checkout } from '../../migrations/Migration20261214172825_checkout'
import { cancelSessionCommand, createSessionCommand, updateSessionCommand } from '../../commands/session'
import handleExpiry, { type ExpireCheckoutSessionsJob } from '../expire-checkout-sessions.worker'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 60_000
const DATABASE = 'checkout_session_expiry_test'

/**
 * §12 expiry sweep under real concurrency: the sweep and every other writer of an `open` session
 * meet at the row lock and the status CAS, so exactly one terminal status, one session event and one
 * emit survive, and the loser stays silent (or answers `409 session_not_open` when it is a buyer write).
 */
describeWithPostgres('expire-checkout-sessions on PostgreSQL', () => {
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

  function sweep(): Promise<void> {
    const ctx = {
      jobId: randomUUID(),
      attemptNumber: 1,
      queueName: 'checkout-expire-sessions',
      resolve: <T,>(name: string): T => {
        if (name === 'em') return orm.em.fork() as T
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    } as JobContext & { resolve: <T = unknown>(name: string) => T }
    const job = { id: ctx.jobId, createdAt: new Date().toISOString(), payload: { tenantId, organizationId } }
    return handleExpiry(job as QueuedJob<ExpireCheckoutSessionsJob>, ctx)
  }

  async function overdueSession(): Promise<{ id: string; cartId: string }> {
    const cartId = randomUUID()
    const { session } = await createSessionCommand.execute({ source: 'cart', cartId, tenantId, organizationId }, context())
    await observer.query(`update checkout_sessions set expires_at = now() - interval '1 minute' where id = $1`, [session.id])
    mockEmitCheckoutEvent.mockClear()
    return { id: session.id, cartId }
  }

  async function statusOf(sessionId: string): Promise<string> {
    const result = await observer.query<{ status: string }>('select status from checkout_sessions where id = $1', [sessionId])
    return result.rows[0].status
  }

  async function terminalEventsFor(sessionId: string): Promise<string[]> {
    const result = await observer.query<{ kind: string }>(
      `select kind from checkout_session_events
        where session_id = $1 and kind in ('session_canceled', 'session_expired') order by created_at, id`,
      [sessionId],
    )
    return result.rows.map((row) => row.kind)
  }

  function terminalEmitsFor(sessionId: string): string[] {
    return mockEmitCheckoutEvent.mock.calls
      .filter(([eventId, payload]) =>
        (eventId === 'checkout.session.cancelled' || eventId === 'checkout.session.expired')
        && (payload as { sessionId?: string }).sessionId === sessionId)
      .map(([eventId]) => eventId as string)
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
      if (Date.now() > deadline) throw new Error('[internal] the concurrent writers never reached the row lock')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  async function raceUnderLock(sessionId: string, writers: Array<() => Promise<unknown>>): Promise<PromiseSettledResult<unknown>[]> {
    const blocker = new Client(connection)
    await blocker.connect()
    try {
      await blocker.query('begin')
      await blocker.query('select id from checkout_sessions where id = $1 for update', [sessionId])
      const running: Promise<unknown>[] = []
      for (const [index, writer] of writers.entries()) {
        running.push(writer())
        await waitForBlockedBackends(index + 1)
      }
      await blocker.query('commit')
      return await Promise.allSettled(running)
    } finally {
      await blocker.end()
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
    mockLockGate = null
  })

  describe('TC-CHKT-PG-EXP-01: the sweep racing a buyer cancel', () => {
    it('ends with one terminal status, one event and one emit; the loser is silent or 409', async () => {
      const target = await overdueSession()

      const [sweepOutcome, cancelOutcome] = await raceUnderLock(target.id, [
        () => sweep(),
        () => cancelSessionCommand.execute({ sessionId: target.id, tenantId, organizationId, reason: 'buyer' }, context()),
      ])

      expect(sweepOutcome.status).toBe('fulfilled')
      const status = await statusOf(target.id)
      expect(['expired', 'canceled']).toContain(status)
      if (cancelOutcome.status === 'rejected') {
        expect(status).toBe('expired')
        expect(cancelOutcome.reason).toEqual(expect.objectContaining({
          status: 409,
          body: expect.objectContaining({ code: 'session_not_open' }),
        }))
      }
      const events = await terminalEventsFor(target.id)
      const emits = terminalEmitsFor(target.id)
      expect(events).toHaveLength(1)
      expect(emits).toHaveLength(1)
      expect(events[0]).toBe(status === 'expired' ? 'session_expired' : 'session_canceled')
      expect(emits[0]).toBe(status === 'expired' ? 'checkout.session.expired' : 'checkout.session.cancelled')
    }, CASE_TIMEOUT_MS)
  })

  describe('TC-CHKT-PG-EXP-02: the sweep racing a superseding create', () => {
    it('ends with one terminal status, one event and one emit for the old session and one live session', async () => {
      const target = await overdueSession()

      const outcomes = await raceUnderLock(target.id, [
        () => sweep(),
        () => createSessionCommand.execute({ source: 'cart', cartId: target.cartId, tenantId, organizationId }, context()),
      ])

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled'])
      const status = await statusOf(target.id)
      expect(['expired', 'canceled']).toContain(status)
      expect(await terminalEventsFor(target.id)).toHaveLength(1)
      expect(terminalEmitsFor(target.id)).toHaveLength(1)
      const live = await observer.query(`select id from checkout_sessions where cart_id = $1 and status = 'open'`, [target.cartId])
      expect(live.rows).toHaveLength(1)
    }, CASE_TIMEOUT_MS)
  })

  describe('TC-CHKT-PG-EXP-03: a PATCH holding the row lock while the sweep runs', () => {
    it('commits the PATCH, then the sweep expires the row', async () => {
      const target = await overdueSession()
      let reached: () => void = () => undefined
      let release: () => void = () => undefined
      const reachedLock = new Promise<void>((resolve) => { reached = resolve })
      mockLockGate = { reached: () => reached(), release: new Promise<void>((resolve) => { release = resolve }) }

      const patch = updateSessionCommand.execute(
        { sessionId: target.id, tenantId, organizationId, patch: { locale: 'de' } },
        context(),
      )
      await reachedLock
      const sweeping = sweep()
      await waitForBlockedBackends(1)
      release()

      await expect(patch).resolves.toEqual(expect.objectContaining({ session: expect.objectContaining({ locale: 'de' }) }))
      await expect(sweeping).resolves.toBeUndefined()
      const stored = await observer.query('select status, locale from checkout_sessions where id = $1', [target.id])
      expect(stored.rows).toEqual([{ status: 'expired', locale: 'de' }])
      expect(await terminalEventsFor(target.id)).toEqual(['session_expired'])
      expect(terminalEmitsFor(target.id)).toEqual(['checkout.session.expired'])
    }, CASE_TIMEOUT_MS)
  })

  describe('TC-CHKT-PG-EXP-04: the sweep holding the row lock before a PATCH', () => {
    it('expires the row and the PATCH answers 409 session_not_open', async () => {
      const target = await overdueSession()

      const [sweepOutcome, patchOutcome] = await raceUnderLock(target.id, [
        () => sweep(),
        () => updateSessionCommand.execute({ sessionId: target.id, tenantId, organizationId, patch: { locale: 'de' } }, context()),
      ])

      expect(sweepOutcome.status).toBe('fulfilled')
      expect(patchOutcome).toEqual(expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ status: 409, body: expect.objectContaining({ code: 'session_not_open' }) }),
      }))
      const stored = await observer.query('select status, locale from checkout_sessions where id = $1', [target.id])
      expect(stored.rows).toEqual([{ status: 'expired', locale: 'en' }])
      expect(await terminalEventsFor(target.id)).toEqual(['session_expired'])
    }, CASE_TIMEOUT_MS)
  })
})
