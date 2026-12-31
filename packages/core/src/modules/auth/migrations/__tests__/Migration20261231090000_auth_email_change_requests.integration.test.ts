import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261231090000_auth_email_change_requests } from '../Migration20261231090000_auth_email_change_requests'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Migration20261231090000_auth_email_change_requests against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'email_change_mig', POSTGRES_USER: 'mig', POSTGRES_PASSWORD: 'mig' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'email_change_mig',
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
    const migration = Object.create(Migration20261231090000_auth_email_change_requests.prototype) as Migration20261231090000_auth_email_change_requests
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
        WHERE table_schema = 'public' AND table_name = 'email_change_requests'
        ORDER BY column_name ASC`,
    )
    expect(columnsRes.rows.map((r) => r.column_name)).toEqual([
      'created_at',
      'expires_at',
      'id',
      'new_email',
      'new_email_hash',
      'organization_id',
      'previous_email_hash',
      'tenant_id',
      'token',
      'used_at',
      'user_id',
    ])

    const indexesRes = await client.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'email_change_requests'
        ORDER BY indexname ASC`,
    )
    expect(indexesRes.rows.map((r) => r.indexname)).toEqual([
      'email_change_requests_expires_at_idx',
      'email_change_requests_pkey',
      'email_change_requests_tenant_id_idx',
      'email_change_requests_token_unique',
      'email_change_requests_used_at_idx',
      'email_change_requests_user_id_idx',
    ])

    const fkRes = await client.query<{ conname: string; confdeltype: string }>(
      `SELECT conname, confdeltype::text AS confdeltype
         FROM pg_constraint
        WHERE conrelid = 'email_change_requests'::regclass AND contype = 'f'`,
    )
    expect(fkRes.rows).toEqual([{ conname: 'email_change_requests_user_id_foreign', confdeltype: 'c' }])

    const tokenHash = 'a'.repeat(64)
    const now = new Date()
    await client.query(
      `INSERT INTO email_change_requests (user_id, tenant_id, new_email, new_email_hash, token, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [userId, tenantId, 'next@example.test', 'hash-next', tokenHash, new Date(now.getTime() + 60_000), now],
    )
    await expect(
      client.query(
        `INSERT INTO email_change_requests (user_id, tenant_id, new_email, new_email_hash, token, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [userId, tenantId, 'other@example.test', 'hash-other', tokenHash, new Date(now.getTime() + 60_000), now],
      ),
    ).rejects.toMatchObject({ code: '23505' })

    await runMigration('up')

    await client.query('DELETE FROM users WHERE id = $1', [userId])
    const remaining = await client.query<{ count: string }>('SELECT count(*) AS count FROM email_change_requests')
    expect(Number(remaining.rows[0].count)).toBe(0)

    const survivingUserId = randomUUID()
    await client.query('INSERT INTO users (id) VALUES ($1)', [survivingUserId])
    await runMigration('down')
    expect((await client.query("SELECT to_regclass('email_change_requests') AS table_ref")).rows).toEqual([{ table_ref: null }])
    expect((await client.query('SELECT id FROM users')).rows).toEqual([{ id: survivingUserId }])

    await runMigration('up')
    expect((await client.query("SELECT to_regclass('email_change_requests')::text AS table_ref")).rows).toEqual([{ table_ref: 'email_change_requests' }])
  })
})
