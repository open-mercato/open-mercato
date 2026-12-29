import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261214172825_checkout } from '../Migration20261214172825_checkout'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 60_000

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(Migration20261214172825_checkout.prototype) as Migration20261214172825_checkout
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

/**
 * The session schema against real PostgreSQL: the migration applies, rolls back and applies again,
 * and the partial unique index enforces one live session per cart (§9.0, §4.1), counting a failed
 * session whose order cancellation is unresolved as live.
 */
describeWithPostgres('checkout session schema migration on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let db: Client
  const tenantId = randomUUID()
  const organizationId = randomUUID()

  async function run(direction: 'up' | 'down'): Promise<void> {
    for (const statement of await collectSql(direction)) await db.query(statement)
  }

  async function tables(): Promise<string[]> {
    const result = await db.query<{ table_name: string }>(
      `select table_name from information_schema.tables
        where table_name in ('checkout_sessions', 'checkout_session_events') order by table_name`,
    )
    return result.rows.map((row) => row.table_name)
  }

  async function insertSession(
    cartId: string,
    status: string,
    options: { submitProgress?: string | null; organizationId?: string } = {},
  ): Promise<string> {
    const id = randomUUID()
    await db.query(
      `insert into checkout_sessions
        (id, tenant_id, organization_id, token_hash, cart_id, channel, status, currency_code, locale, submit_progress, expires_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'api', $6, 'EUR', 'en', $7, now() + interval '1 hour', now(), now())`,
      [id, tenantId, options.organizationId ?? organizationId, randomUUID(), cartId, status, options.submitProgress ?? null],
    )
    return id
  }

  const liveSessionConflict = { code: '23505', constraint: 'checkout_sessions_live_cart_unique' }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'checkout_session_schema', POSTGRES_USER: 'checkout_test', POSTGRES_PASSWORD: 'checkout_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(110_000)
      .start()
    db = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      user: 'checkout_test',
      password: 'checkout_test',
      database: 'checkout_session_schema',
    })
    await db.connect()
  }, 120_000)

  afterAll(async () => {
    try {
      await db?.end()
    } finally {
      await postgres?.stop()
    }
  }, 120_000)

  it('applies up, down and up again', async () => {
    await run('up')
    expect(await tables()).toEqual(['checkout_session_events', 'checkout_sessions'])
    await run('down')
    expect(await tables()).toEqual([])
    await run('up')
    expect(await tables()).toEqual(['checkout_session_events', 'checkout_sessions'])
  }, CASE_TIMEOUT_MS)

  it.each(['open', 'awaiting_approval', 'submitting', 'awaiting_payment'])(
    'refuses a second live session next to a %s session',
    async (status) => {
      const cartId = randomUUID()
      await insertSession(cartId, status)
      await expect(insertSession(cartId, 'open')).rejects.toMatchObject(liveSessionConflict)
    },
    CASE_TIMEOUT_MS,
  )

  it('counts a failed session at compensating as live and a compensated one as finished', async () => {
    const cartId = randomUUID()
    await insertSession(cartId, 'failed', { submitProgress: 'compensating' })
    await expect(insertSession(cartId, 'open')).rejects.toMatchObject(liveSessionConflict)

    const otherCart = randomUUID()
    await insertSession(otherCart, 'failed', { submitProgress: 'compensated' })
    await insertSession(otherCart, 'completed', { submitProgress: 'order_confirmed' })
    await expect(insertSession(otherCart, 'open')).resolves.toEqual(expect.any(String))
  }, CASE_TIMEOUT_MS)

  it('allows a new live session once the earlier one is canceled, and per organization', async () => {
    const cartId = randomUUID()
    const first = await insertSession(cartId, 'open')
    await db.query(`update checkout_sessions set status = 'canceled' where id = $1`, [first])
    await expect(insertSession(cartId, 'open')).resolves.toEqual(expect.any(String))
    await expect(insertSession(cartId, 'open', { organizationId: randomUUID() })).resolves.toEqual(expect.any(String))
  }, CASE_TIMEOUT_MS)

  it('keeps the token hash unique', async () => {
    const tokenHash = randomUUID()
    const insert = (cartId: string) => db.query(
      `insert into checkout_sessions
        (tenant_id, organization_id, token_hash, cart_id, channel, status, currency_code, locale, expires_at, created_at, updated_at)
       values ($1, $2, $3, $4, 'api', 'canceled', 'EUR', 'en', now(), now(), now())`,
      [tenantId, organizationId, tokenHash, cartId],
    )
    await insert(randomUUID())
    await expect(insert(randomUUID())).rejects.toMatchObject({ code: '23505', constraint: 'checkout_sessions_token_hash_unique' })
  }, CASE_TIMEOUT_MS)
})
