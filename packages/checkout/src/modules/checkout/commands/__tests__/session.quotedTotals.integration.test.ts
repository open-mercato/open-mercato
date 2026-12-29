const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CheckoutSession, CheckoutSessionEvent } from '../../data/entities'
import { clearQuotedTotalsAfterCartChange } from '../../lib/quotedTotalsInvalidation'
import type { StoredQuotedTotals, StoredShippingMethod } from '../../lib/sessionView'
import { Migration20261214172825_checkout } from '../../migrations/Migration20261214172825_checkout'
import { Migration20261222150136_checkout } from '../../migrations/Migration20261222150136_checkout'
import { updateSessionCommand } from '../session'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 60_000
const DATABASE = 'checkout_session_quoted_totals_test'

const eur = (amount: string) => ({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })

function totals(cartUpdatedAt: string): StoredQuotedTotals {
  return {
    goodsGross: eur('123'), deliveryCost: eur('12.3'), deliveryDiscount: eur('0'), payableGross: eur('135.3'),
    currencyCode: 'EUR', appliedPromotionIds: [], cartUpdatedAt, evaluatedAt: '2026-12-22T10:00:00.000Z',
  }
}

const shippingMethod: StoredShippingMethod = {
  deliveryMethodCode: 'flat_rate', providerKey: null, serviceCode: null, label: 'Standard delivery',
  cost: eur('10'), estimatedDays: null, quotedAt: '2026-12-22T10:00:00.000Z', source: 'flat_rate', taxRate: '23',
}

const STALE_CART = '2026-12-22T09:00:00.000Z'
const LIVE_CART = '2026-12-22T09:30:00.000Z'

/**
 * §5.2 cart change under real PostgreSQL: the GET-side clear is one conditional update pinned to
 * the stale `cartUpdatedAt` (R10 CAS). It leaves `updated_at` alone, changes a row once however
 * many reads race, and never wipes totals a `/delivery` write stored in between.
 */
describeWithPostgres('checkout session quoted totals invalidation on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  let observer: Client
  const tenantId = randomUUID()
  const organizationId = randomUUID()

  function context(): CommandRuntimeContext {
    const registry: Record<string, unknown> = { em: orm.em.fork() }
    return {
      container: { resolve: (name: string) => registry[name] } as never,
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
  }

  async function seed(quotedTotals: StoredQuotedTotals | null): Promise<CheckoutSession> {
    const em = orm.em.fork()
    const session = em.create(CheckoutSession, {
      tenantId,
      organizationId,
      tokenHash: randomUUID(),
      cartId: randomUUID(),
      channel: 'storefront',
      status: 'open',
      step: 'payment',
      currencyCode: 'EUR',
      locale: 'en',
      email: 'buyer@example.com',
      shippingMethod,
      quotedTotals,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })
    em.persist(session)
    await em.flush()
    return session
  }

  async function readRow(id: string) {
    const result = await observer.query<{ quoted_totals: StoredQuotedTotals | null; invalidation_reason: string | null; updated_at: Date }>(
      'select quoted_totals, invalidation_reason, updated_at from checkout_sessions where id = $1',
      [id],
    )
    return result.rows[0]
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE, POSTGRES_USER: DATABASE, POSTGRES_PASSWORD: DATABASE })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(110_000)
      .start()
    const connection = {
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      user: DATABASE,
      password: DATABASE,
      database: DATABASE,
    }
    observer = new Client(connection)
    await observer.connect()
    for (const MigrationClass of [Migration20261214172825_checkout, Migration20261222150136_checkout]) {
      const migration = Object.create(MigrationClass.prototype) as { up(): void | Promise<void> }
      const statements: string[] = []
      Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
      await migration.up()
      for (const statement of statements) await observer.query(statement)
    }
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

  it('clears stale totals once when two reads race, without touching updated_at', async () => {
    const session = await seed(totals(STALE_CART))
    const before = await readRow(session.id)
    const affected: number[] = []
    const counting = () => {
      const em = orm.em.fork()
      return {
        execute: async (...args: Parameters<typeof em.execute>) => {
          const result = await em.execute(...args)
          affected.push(Number((result as { affectedRows?: number }).affectedRows ?? 0))
          return result
        },
      }
    }

    const shown = await Promise.all([
      clearQuotedTotalsAfterCartChange(counting() as never, session, LIVE_CART),
      clearQuotedTotalsAfterCartChange(counting() as never, session, LIVE_CART),
    ])

    expect(affected.sort()).toEqual([0, 1])
    for (const view of shown) expect(view.invalidationReason).toBe('cart_changed')
    const after = await readRow(session.id)
    expect(after.quoted_totals).toBeNull()
    expect(after.invalidation_reason).toBe('cart_changed')
    expect(after.updated_at.toISOString()).toBe(before.updated_at.toISOString())
  }, CASE_TIMEOUT_MS)

  it('never wipes totals a delivery selection stored after the stale read', async () => {
    const staleRead = await seed(totals(STALE_CART))
    await updateSessionCommand.execute(
      {
        sessionId: staleRead.id,
        tenantId,
        organizationId,
        patch: {},
        delivery: { shippingMethod, quotedTotals: totals(LIVE_CART), pricedAgainstUpdatedAt: staleRead.updatedAt.toISOString() },
      },
      context(),
    )

    await clearQuotedTotalsAfterCartChange(orm.em.fork(), staleRead, LIVE_CART)

    const after = await readRow(staleRead.id)
    expect(after.quoted_totals?.cartUpdatedAt).toBe(LIVE_CART)
    expect(after.invalidation_reason).toBeNull()
  }, CASE_TIMEOUT_MS)

  it('lets the next buyer write pass the optimistic lock after a clear', async () => {
    const session = await seed(totals(STALE_CART))
    await clearQuotedTotalsAfterCartChange(orm.em.fork(), session, LIVE_CART)

    await expect(updateSessionCommand.execute(
      {
        sessionId: session.id,
        tenantId,
        organizationId,
        patch: {},
        delivery: { shippingMethod, quotedTotals: totals(LIVE_CART), pricedAgainstUpdatedAt: session.updatedAt.toISOString() },
      },
      context(),
    )).resolves.toEqual(expect.objectContaining({ session: expect.objectContaining({ invalidationReason: null }) }))
  }, CASE_TIMEOUT_MS)
})
