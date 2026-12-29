/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261108120000_attachments } from '../Migration20261108120000_attachments'
import { Migration20261108120100_attachments } from '../Migration20261108120100_attachments'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

interface MigrationCtor {
  prototype: {
    up(): void | Promise<void>
    down(): void | Promise<void>
    isTransactional?: () => boolean
  }
}

async function runMigrationStatements(client: Client, ctor: MigrationCtor, direction: 'up' | 'down'): Promise<void> {
  const migration = Object.create(ctor.prototype) as {
    up(): void | Promise<void>
    down(): void | Promise<void>
  }
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (statement: string) => statements.push(statement),
  })
  await migration[direction]()
  for (const statement of statements) {
    // Each statement executes in autocommit mode so CONCURRENTLY statements run outside any transaction.
    await client.query(statement)
  }
}

describeWithPostgres('attachment partition column and concurrent GIN index migrations against PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'attachments_migration_test',
        POSTGRES_USER: 'attachments_migration_test',
        POSTGRES_PASSWORD: 'attachments_migration_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'attachments_migration_test',
      user: 'attachments_migration_test',
      password: 'attachments_migration_test',
    })
    await client.connect()
  }, 120_000)

  afterAll(async () => {
    await client?.end()
    await postgres?.stop()
  })

  beforeEach(async () => {
    const schema = `att_mig_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE SCHEMA "${schema}"`)
    await client.query(`SET search_path TO "${schema}", public`)
    await client.query(`
      CREATE TABLE "attachment_partitions" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "code" text NOT NULL,
        "title" text NOT NULL,
        "tenant_id" uuid NULL,
        "organization_id" uuid NULL,
        PRIMARY KEY ("id")
      );
      CREATE TABLE "attachments" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "partition_code" text NOT NULL,
        "storage_metadata" jsonb NULL,
        "tenant_id" uuid NULL,
        "organization_id" uuid NULL,
        PRIMARY KEY ("id")
      );
    `)
  })

  it('Migration20261108120000_attachments adds and drops library_excluded_entities while preserving existing partition rows', async () => {
    const partitionId = randomUUID()
    await client.query(
      `INSERT INTO attachment_partitions (id, code, title) VALUES ($1, 'privateAttachments', 'Private')`,
      [partitionId],
    )

    await runMigrationStatements(client, Migration20261108120000_attachments, 'up')

    const existing = await client.query(
      `SELECT code, library_excluded_entities FROM attachment_partitions WHERE id = $1`,
      [partitionId],
    )
    expect(existing.rows).toEqual([{ code: 'privateAttachments', library_excluded_entities: null }])

    await client.query(
      `UPDATE attachment_partitions SET library_excluded_entities = '["inbox_ops:inbox_email"]'::jsonb WHERE id = $1`,
      [partitionId],
    )
    const updated = await client.query(
      `SELECT library_excluded_entities FROM attachment_partitions WHERE id = $1`,
      [partitionId],
    )
    expect(updated.rows).toEqual([{ library_excluded_entities: ['inbox_ops:inbox_email'] }])

    await runMigrationStatements(client, Migration20261108120000_attachments, 'down')

    const colsAfterDown = await client.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'attachment_partitions'
         AND column_name = 'library_excluded_entities'`,
    )
    expect(colsAfterDown.rows).toEqual([])
    const surviving = await client.query(`SELECT id, code FROM attachment_partitions WHERE id = $1`, [partitionId])
    expect(surviving.rows).toEqual([{ id: partitionId, code: 'privateAttachments' }])

    // Reapply cleanly.
    await runMigrationStatements(client, Migration20261108120000_attachments, 'up')
    const colsAfterReapply = await client.query(
      `SELECT column_name, is_nullable, data_type FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'attachment_partitions'
         AND column_name = 'library_excluded_entities'`,
    )
    expect(colsAfterReapply.rows).toEqual([
      { column_name: 'library_excluded_entities', is_nullable: 'YES', data_type: 'jsonb' },
    ])
  })

  it('Migration20261108120100_attachments rebuilds the GIN index concurrently outside a transaction, supports @> containment queries, rolls back, and reapplies', async () => {
    const migration = Object.create(Migration20261108120100_attachments.prototype) as Migration20261108120100_attachments
    expect(migration.isTransactional()).toBe(false)

    // Pre-existing older default-opclass GIN index and existing attachment rows.
    await client.query(
      `CREATE INDEX "attachments_storage_metadata_gin_idx" ON "attachments" USING gin ("storage_metadata");`,
    )
    const ownerId = randomUUID()
    const matchingId = randomUUID()
    const otherId = randomUUID()
    await client.query(
      `INSERT INTO attachments (id, partition_code, storage_metadata)
       VALUES
         ($1, 'privateAttachments', $2::jsonb),
         ($3, 'privateAttachments', '{"assignments":[{"type":"customers:person","id":"other"}]}'::jsonb)`,
      [matchingId, JSON.stringify({ assignments: [{ type: 'inbox_ops:inbox_email', id: ownerId }] }), otherId],
    )

    // Upgrade concurrently (outside any transaction).
    await runMigrationStatements(client, Migration20261108120100_attachments, 'up')

    const idxInfo = await client.query<{ indisvalid: boolean; indisready: boolean; indexdef: string }>(
      `SELECT i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS indexdef
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema() AND c.relname = 'attachments_storage_metadata_gin_idx'`,
    )
    expect(idxInfo.rows).toHaveLength(1)
    expect(idxInfo.rows[0].indisvalid).toBe(true)
    expect(idxInfo.rows[0].indisready).toBe(true)
    expect(idxInfo.rows[0].indexdef).toContain('USING gin')
    expect(idxInfo.rows[0].indexdef).toContain('jsonb_path_ops')

    // Verify @> containment query matches existing rows accurately.
    const matched = await client.query<{ id: string }>(
      `SELECT id FROM attachments WHERE storage_metadata @> $1::jsonb`,
      [JSON.stringify({ assignments: [{ type: 'inbox_ops:inbox_email', id: ownerId }] })],
    )
    expect(matched.rows).toEqual([{ id: matchingId }])

    // Rollback concurrently drops the index while preserving all rows.
    await runMigrationStatements(client, Migration20261108120100_attachments, 'down')
    const idxAfterDown = await client.query(
      `SELECT c.relname FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema() AND c.relname = 'attachments_storage_metadata_gin_idx'`,
    )
    expect(idxAfterDown.rows).toEqual([])
    const countAfterDown = await client.query<{ count: string }>(`SELECT count(*) AS count FROM attachments`)
    expect(countAfterDown.rows).toEqual([{ count: '2' }])

    // Reapply concurrently leaves a valid jsonb_path_ops GIN index.
    await runMigrationStatements(client, Migration20261108120100_attachments, 'up')
    const idxAfterReapply = await client.query<{ indisvalid: boolean; indexdef: string }>(
      `SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS indexdef
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema() AND c.relname = 'attachments_storage_metadata_gin_idx'`,
    )
    expect(idxAfterReapply.rows).toHaveLength(1)
    expect(idxAfterReapply.rows[0].indisvalid).toBe(true)
    expect(idxAfterReapply.rows[0].indexdef).toContain('jsonb_path_ops')
  })
})
