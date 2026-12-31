import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261221120000_auth_login_tokens } from '../Migration20261221120000_auth_login_tokens'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Migration20261221120000_auth_login_tokens against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'login_tokens_mig', POSTGRES_USER: 'mig', POSTGRES_PASSWORD: 'mig' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'login_tokens_mig',
      user: 'mig',
      password: 'mig',
    })
    await client.connect()
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function runMigration(direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(Migration20261221120000_auth_login_tokens.prototype) as Migration20261221120000_auth_login_tokens
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    migration[direction]()
    for (const sql of statements) {
      await client.query(sql)
    }
  }

  it('creates columns, constraints, indexes, ON DELETE CASCADE, supports idempotent re-up, down, and clean re-up', async () => {
    await client.query('CREATE TABLE users (id uuid PRIMARY KEY)')
    const userId = randomUUID()
    const tenantId = randomUUID()
    await client.query('INSERT INTO users (id) VALUES ($1)', [userId])

    await runMigration('up')

    const columnsRes = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'login_tokens'
        ORDER BY column_name ASC`,
    )
    expect(columnsRes.rows.map((r) => r.column_name)).toEqual([
      'created_at',
      'embedded',
      'expires_at',
      'id',
      'issued_by',
      'organization_id',
      'redirect_path',
      'session_expires_at',
      'tenant_id',
      'token',
      'used_at',
      'user_id',
    ])

    const indexesRes = await client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'login_tokens'
        ORDER BY indexname ASC`,
    )
    expect(indexesRes.rows.map((r) => r.indexname)).toEqual([
      'login_tokens_expires_at_idx',
      'login_tokens_pkey',
      'login_tokens_tenant_id_idx',
      'login_tokens_token_unique',
      'login_tokens_user_id_idx',
    ])

    const fkRes = await client.query<{ conname: string; confdeltype: string }>(
      `SELECT conname, confdeltype::text AS confdeltype
         FROM pg_constraint
        WHERE conrelid = 'login_tokens'::regclass AND contype = 'f'`,
    )
    expect(fkRes.rows).toEqual([{ conname: 'login_tokens_user_id_foreign', confdeltype: 'c' }])

    // Unique constraint on token rejects duplicates.
    const tokenHash = 'a'.repeat(64)
    const now = new Date()
    await client.query(
      `INSERT INTO login_tokens (user_id, tenant_id, token, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, tenantId, tokenHash, new Date(now.getTime() + 60_000), now],
    )
    await expect(
      client.query(
        `INSERT INTO login_tokens (user_id, tenant_id, token, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [userId, tenantId, tokenHash, new Date(now.getTime() + 60_000), now],
      ),
    ).rejects.toMatchObject({ code: '23505' })

    // Re-running up() on an existing table is idempotent.
    await runMigration('up')

    // ON DELETE CASCADE removes login_tokens when the parent user is deleted.
    await client.query('DELETE FROM users WHERE id = $1', [userId])
    const remaining = await client.query<{ count: string }>('SELECT count(*) AS count FROM login_tokens')
    expect(Number(remaining.rows[0].count)).toBe(0)

    // down() drops login_tokens while leaving users intact.
    const survivingUserId = randomUUID()
    await client.query('INSERT INTO users (id) VALUES ($1)', [survivingUserId])
    await runMigration('down')
    expect((await client.query("SELECT to_regclass('login_tokens') AS table_ref")).rows).toEqual([{ table_ref: null }])
    expect((await client.query('SELECT id FROM users')).rows).toEqual([{ id: survivingUserId }])

    // Re-running up() after down() restores the table cleanly.
    await runMigration('up')
    expect((await client.query("SELECT to_regclass('login_tokens')::text AS table_ref")).rows).toEqual([{ table_ref: 'login_tokens' }])
    await client.query(
      `INSERT INTO login_tokens (user_id, tenant_id, token, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [survivingUserId, tenantId, 'b'.repeat(64), new Date(now.getTime() + 60_000), now],
    )
    expect(Number((await client.query('SELECT count(*) AS count FROM login_tokens')).rows[0].count)).toBe(1)
  })
})
