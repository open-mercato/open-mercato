/** @jest-environment node */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import type { Migration } from '@mikro-orm/migrations'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20260313222043 } from '../Migration20260313222043'
import { Migration20260411113503 } from '../Migration20260411113503'
import { Migration20260430120000_customer_accounts } from '../Migration20260430120000_customer_accounts'
import { Migration20260723120000_customer_accounts } from '../Migration20260723120000_customer_accounts'
import { Migration20260724120000_customer_accounts } from '../Migration20260724120000_customer_accounts'
import { Migration20260827160000_customer_accounts } from '../Migration20260827160000_customer_accounts'
import { Migration20261106120000_customer_accounts } from '../Migration20261106120000_customer_accounts'
import { Migration20261207120000_customer_accounts } from '../Migration20261207120000_customer_accounts'
import { Migration20261211122000_customer_accounts_anonymized_at } from '../Migration20261211122000_customer_accounts_anonymized_at'
import { Migration20261214120000_customer_accounts_retention_indexes } from '../Migration20261214120000_customer_accounts_retention_indexes'
import { Migration20261216120000_customer_accounts } from '../Migration20261216120000_customer_accounts'
import { Migration20261222120000_customer_accounts_deletion_cleanup } from '../Migration20261222120000_customer_accounts_deletion_cleanup'
import { Migration20261231120000_customer_accounts_session_scope } from '../Migration20261231120000_customer_accounts_session_scope'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type MigrationConstructor = new (...args: never[]) => Migration

const PRIOR_MIGRATIONS: MigrationConstructor[] = [
  Migration20260313222043 as unknown as MigrationConstructor,
  Migration20260411113503 as unknown as MigrationConstructor,
  Migration20260430120000_customer_accounts as unknown as MigrationConstructor,
  Migration20260723120000_customer_accounts as unknown as MigrationConstructor,
  Migration20260724120000_customer_accounts as unknown as MigrationConstructor,
  Migration20260827160000_customer_accounts as unknown as MigrationConstructor,
  Migration20261106120000_customer_accounts as unknown as MigrationConstructor,
  Migration20261207120000_customer_accounts as unknown as MigrationConstructor,
  Migration20261211122000_customer_accounts_anonymized_at as unknown as MigrationConstructor,
  Migration20261214120000_customer_accounts_retention_indexes as unknown as MigrationConstructor,
  Migration20261216120000_customer_accounts as unknown as MigrationConstructor,
  Migration20261222120000_customer_accounts_deletion_cleanup as unknown as MigrationConstructor,
]

describeWithPostgres('Migration20261231120000_customer_accounts_session_scope against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'customer_accounts_session_scope_test',
        POSTGRES_USER: 'cacc_test',
        POSTGRES_PASSWORD: 'cacc_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'customer_accounts_session_scope_test',
      user: 'cacc_test',
      password: 'cacc_test',
    })
    await client.connect()
    for (const MigrationClass of PRIOR_MIGRATIONS) {
      await runMigration(MigrationClass, 'up')
    }
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function runMigration(MigrationClass: MigrationConstructor, direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(MigrationClass.prototype) as Migration
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', {
      value: (sql: string) => statements.push(sql),
    })
    await migration[direction]()
    for (const statement of statements) {
      await client.query(statement)
    }
  }

  async function readScopeColumns() {
    const result = await client.query<{
      column_name: string
      data_type: string
      is_nullable: string
    }>(
      `select column_name, data_type, is_nullable
       from information_schema.columns
       where table_schema = 'public'
         and table_name = 'customer_user_sessions'
         and column_name in ('tenant_id', 'organization_id')
       order by column_name`,
    )
    return result.rows
  }

  async function readScopeIndex() {
    const result = await client.query<{
      valid: boolean
      unique: boolean
      definition: string
    }>(
      `select indisvalid as valid, indisunique as unique, pg_get_indexdef(indexrelid) as definition
       from pg_index
       where indexrelid = to_regclass('customer_user_sessions_tenant_org_idx')`,
    )
    return result.rows[0]
  }

  it('adds nullable scope columns, safely backfills existing sessions from customer_users, rolls back, and reapplies', async () => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const userA = randomUUID()
    const userB = randomUUID()
    const sessionA = randomUUID()
    const sessionB = randomUUID()
    const now = new Date('2026-12-30T10:00:00.000Z')
    const expires = new Date('2027-01-30T10:00:00.000Z')

    await client.query(
      `insert into customer_users
         (id, tenant_id, organization_id, email, email_hash, display_name, is_active, created_at)
       values
         ($1, $3, $4, 'a@example.test', 'hash-a', 'User A', true, $7),
         ($2, $5, $6, 'b@example.test', 'hash-b', 'User B', true, $7)`,
      [userA, userB, tenantA, orgA, tenantB, orgB, now],
    )
    await client.query(
      `insert into customer_user_sessions
         (id, user_id, token_hash, ip_address, user_agent, expires_at, created_at)
       values
         ($1, $3, 'tok-a', '203.0.113.1', 'LegacyBrowser/1.0', $5, $6),
         ($2, $4, 'tok-b', null, 'LegacyBrowser/2.0', $5, $6)`,
      [sessionA, sessionB, userA, userB, expires, now],
    )

    expect(await readScopeColumns()).toEqual([])
    expect(await readScopeIndex()).toBeUndefined()

    const TargetMigration = Migration20261231120000_customer_accounts_session_scope as unknown as MigrationConstructor
    await runMigration(TargetMigration, 'up')

    expect(await readScopeColumns()).toEqual([
      { column_name: 'organization_id', data_type: 'uuid', is_nullable: 'YES' },
      { column_name: 'tenant_id', data_type: 'uuid', is_nullable: 'YES' },
    ])
    expect(await readScopeIndex()).toEqual({
      valid: true,
      unique: false,
      definition:
        'CREATE INDEX customer_user_sessions_tenant_org_idx ON public.customer_user_sessions USING btree (tenant_id, organization_id)',
    })

    const backfilled = (await client.query(
      `select id, tenant_id, organization_id, token_hash, ip_address, user_agent
       from customer_user_sessions
       where id = any($1::uuid[])
       order by token_hash`,
      [[sessionA, sessionB]],
    )).rows
    expect(backfilled).toEqual([
      {
        id: sessionA,
        tenant_id: tenantA,
        organization_id: orgA,
        token_hash: 'tok-a',
        ip_address: '203.0.113.1',
        user_agent: 'LegacyBrowser/1.0',
      },
      {
        id: sessionB,
        tenant_id: tenantB,
        organization_id: orgB,
        token_hash: 'tok-b',
        ip_address: null,
        user_agent: 'LegacyBrowser/2.0',
      },
    ])

    // Legacy inserts omitting tenant_id/organization_id remain non-breaking (rolling-upgrade safe).
    const rollingSession = randomUUID()
    await client.query(
      `insert into customer_user_sessions (id, user_id, token_hash, expires_at, created_at)
       values ($1, $2, 'tok-rolling', $3, $4)`,
      [rollingSession, userA, expires, now],
    )

    // Idempotent re-run backfills any newly inserted null-scoped rows without clobbering existing rows.
    await runMigration(TargetMigration, 'up')
    const rollingRow = (await client.query(
      'select tenant_id, organization_id from customer_user_sessions where id = $1',
      [rollingSession],
    )).rows[0]
    expect(rollingRow).toEqual({ tenant_id: tenantA, organization_id: orgA })

    // Rollback drops index and columns while preserving session rows.
    await runMigration(TargetMigration, 'down')
    expect(await readScopeIndex()).toBeUndefined()
    expect(await readScopeColumns()).toEqual([])
    const surviving = (await client.query(
      'select count(*)::int as count from customer_user_sessions where id = any($1::uuid[])',
      [[sessionA, sessionB, rollingSession]],
    )).rows[0]
    expect(surviving.count).toBe(3)

    // Reapply restores schema and backfills again.
    await runMigration(TargetMigration, 'up')
    expect(await readScopeColumns()).toHaveLength(2)
    expect(await readScopeIndex()).toMatchObject({ valid: true, unique: false })
    const reapplied = (await client.query(
      'select tenant_id, organization_id from customer_user_sessions where id = $1',
      [sessionA],
    )).rows[0]
    expect(reapplied).toEqual({ tenant_id: tenantA, organization_id: orgA })
  })
})
