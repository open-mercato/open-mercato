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
]

const CLEANUP_COLUMNS = [
  'deletion_cleanup_attempts',
  'deletion_cleanup_deleted_by',
  'deletion_cleanup_next_attempt_at',
  'deletion_cleanup_pending_at',
]

describeWithPostgres('Migration20261222120000_customer_accounts_deletion_cleanup against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'customer_accounts_migration_test',
        POSTGRES_USER: 'cacc_test',
        POSTGRES_PASSWORD: 'cacc_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'customer_accounts_migration_test',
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

  async function readCleanupColumns() {
    const result = await client.query<{
      column_name: string
      data_type: string
      is_nullable: string
      column_default: string | null
    }>(
      `select column_name, data_type, is_nullable, column_default
       from information_schema.columns
       where table_schema = 'public'
         and table_name = 'customer_users'
         and column_name = any($1::text[])
       order by column_name`,
      [CLEANUP_COLUMNS],
    )
    return result.rows
  }

  async function readPendingIndex() {
    const result = await client.query<{
      valid: boolean
      unique: boolean
      definition: string
    }>(
      `select indisvalid as valid, indisunique as unique, pg_get_indexdef(indexrelid) as definition
       from pg_index
       where indexrelid = to_regclass('customer_users_deletion_cleanup_pending_idx')`,
    )
    return result.rows[0]
  }

  it('upgrades existing customer_users with defaults and partial index, rolls back cleanly, and reapplies', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const activeUserId = randomUUID()
    const deletedUserId = randomUUID()
    const deletedById = randomUUID()
    const createdAt = new Date('2026-12-20T10:00:00.000Z')
    const deletedAt = new Date('2026-12-21T10:00:00.000Z')

    await client.query(
      `insert into customer_users
         (id, tenant_id, organization_id, email, email_hash, display_name, is_active, created_at, deleted_at)
       values
         ($1, $3, $4, 'active@example.test', 'hash-active', 'Active User', true, $5, null),
         ($2, $3, $4, $6, 'hash-deleted', 'Deleted User', false, $5, $7)`,
      [
        activeUserId,
        deletedUserId,
        tenantId,
        organizationId,
        createdAt,
        `erased+${deletedUserId}@erased.invalid`,
        deletedAt,
      ],
    )

    const readBaseUsers = async () =>
      (await client.query(
        `select id, tenant_id, organization_id, email, email_hash, display_name, is_active, deleted_at
         from customer_users
         where id = any($1::uuid[])
         order by email_hash`,
        [[activeUserId, deletedUserId]],
      )).rows

    const usersBefore = await readBaseUsers()
    expect(await readCleanupColumns()).toEqual([])
    expect(await readPendingIndex()).toBeUndefined()

    const TargetMigration = Migration20261222120000_customer_accounts_deletion_cleanup as unknown as MigrationConstructor

    await runMigration(TargetMigration, 'up')

    expect(await readCleanupColumns()).toEqual([
      {
        column_name: 'deletion_cleanup_attempts',
        data_type: 'integer',
        is_nullable: 'NO',
        column_default: '0',
      },
      {
        column_name: 'deletion_cleanup_deleted_by',
        data_type: 'text',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        column_name: 'deletion_cleanup_next_attempt_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        column_name: 'deletion_cleanup_pending_at',
        data_type: 'timestamp with time zone',
        is_nullable: 'YES',
        column_default: null,
      },
    ])

    expect(await readPendingIndex()).toEqual({
      valid: true,
      unique: false,
      definition:
        'CREATE INDEX customer_users_deletion_cleanup_pending_idx ON public.customer_users USING btree (tenant_id, deletion_cleanup_next_attempt_at) WHERE (deletion_cleanup_pending_at IS NOT NULL)',
    })

    expect(await readBaseUsers()).toEqual(usersBefore)
    expect(
      (await client.query(
        `select id, deletion_cleanup_pending_at, deletion_cleanup_deleted_by, deletion_cleanup_next_attempt_at, deletion_cleanup_attempts
         from customer_users
         where id = any($1::uuid[])
         order by email_hash`,
        [[activeUserId, deletedUserId]],
      )).rows,
    ).toEqual([
      {
        id: activeUserId,
        deletion_cleanup_pending_at: null,
        deletion_cleanup_deleted_by: null,
        deletion_cleanup_next_attempt_at: null,
        deletion_cleanup_attempts: 0,
      },
      {
        id: deletedUserId,
        deletion_cleanup_pending_at: null,
        deletion_cleanup_deleted_by: null,
        deletion_cleanup_next_attempt_at: null,
        deletion_cleanup_attempts: 0,
      },
    ])

    // Pending cleanup values can be recorded and NOT NULL on deletion_cleanup_attempts is enforced.
    const pendingAt = new Date('2026-12-22T12:00:00.000Z')
    await client.query(
      `update customer_users
       set deletion_cleanup_pending_at = $2,
           deletion_cleanup_deleted_by = $3,
           deletion_cleanup_next_attempt_at = $2,
           deletion_cleanup_attempts = 1
       where id = $1`,
      [deletedUserId, pendingAt, deletedById],
    )
    await expect(
      client.query('update customer_users set deletion_cleanup_attempts = null where id = $1', [deletedUserId]),
    ).rejects.toMatchObject({ code: '23502' })

    // Idempotent up() re-execution succeeds without altering stored state.
    await runMigration(TargetMigration, 'up')
    expect(
      (await client.query(
        'select deletion_cleanup_deleted_by, deletion_cleanup_attempts from customer_users where id = $1',
        [deletedUserId],
      )).rows,
    ).toEqual([{ deletion_cleanup_deleted_by: deletedById, deletion_cleanup_attempts: 1 }])

    // down() drops the partial index and columns while preserving pre-existing customer_users rows.
    await runMigration(TargetMigration, 'down')
    expect(await readPendingIndex()).toBeUndefined()
    expect(await readCleanupColumns()).toEqual([])
    expect(await readBaseUsers()).toEqual(usersBefore)

    // Idempotent down() re-execution succeeds cleanly.
    await runMigration(TargetMigration, 'down')
    expect(await readCleanupColumns()).toEqual([])

    // Rollback-and-reapply cycle restores the schema and preserves existing rows.
    await runMigration(TargetMigration, 'up')
    expect(await readCleanupColumns()).toHaveLength(4)
    expect(await readPendingIndex()).toMatchObject({ valid: true, unique: false })
    expect(await readBaseUsers()).toEqual(usersBefore)
  })
})
