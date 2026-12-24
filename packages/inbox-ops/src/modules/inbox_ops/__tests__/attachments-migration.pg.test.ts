/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20260216151619 } from '../migrations/Migration20260216151619'
import { Migration20260221021831 } from '../migrations/Migration20260221021831'
import { Migration20260303173020 } from '../migrations/Migration20260303173020'
import { Migration20260303173215 } from '../migrations/Migration20260303173215'
import { Migration20260607205834 } from '../migrations/Migration20260607205834'
import { Migration20261108130000_inbox_ops } from '../migrations/Migration20261108130000_inbox_ops'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

interface MigrationCtor {
  prototype: {
    up(): void | Promise<void>
    down(): void | Promise<void>
  }
}

async function runMigration(client: Client, ctor: MigrationCtor, direction: 'up' | 'down'): Promise<void> {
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
    await client.query(statement)
  }
}

describeWithPostgres('Migration20261108130000_inbox_ops up/down against PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'inbox_ops_migration_test',
        POSTGRES_USER: 'inbox_ops_migration_test',
        POSTGRES_PASSWORD: 'inbox_ops_migration_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'inbox_ops_migration_test',
      user: 'inbox_ops_migration_test',
      password: 'inbox_ops_migration_test',
    })
    await client.connect()
  }, 120_000)

  afterAll(async () => {
    await client?.end()
    await postgres?.stop()
  })

  beforeEach(async () => {
    const schema = `inbox_ops_mig_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE SCHEMA "${schema}"`)
    await client.query(`SET search_path TO "${schema}", public`)

    // Pre-migration schema: prior Inbox Ops migrations + encryption_maps table.
    await runMigration(client, Migration20260216151619, 'up')
    await runMigration(client, Migration20260221021831, 'up')
    await runMigration(client, Migration20260303173020, 'up')
    await runMigration(client, Migration20260303173215, 'up')
    await runMigration(client, Migration20260607205834, 'up')
    await client.query(`
      CREATE TABLE "encryption_maps" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "entity_id" text NOT NULL,
        "tenant_id" uuid NULL,
        "organization_id" uuid NULL,
        "fields_json" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "deleted_at" timestamptz NULL,
        PRIMARY KEY ("id")
      );
    `)
  })

  it('upgrades an existing pre-migration schema with rows, validates constraints/indexes, rolls back cleanly, preserves forward-only encryption backfills, and reapplies', async () => {
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const emailId = randomUUID()
    const proposalId = randomUUID()
    const actionId = randomUUID()
    const now = new Date().toISOString()

    // Seed pre-existing tenant encryption map (admin previously removed execution_error).
    await client.query(
      `INSERT INTO "encryption_maps" ("entity_id", "tenant_id", "organization_id", "fields_json", "is_active")
       VALUES ('inbox_ops:inbox_proposal_action', $1, $2, '[{"field":"description"},{"field":"payload"}]'::jsonb, true)`,
      [tenantId, orgId],
    )
    // Seed existing Inbox Ops rows created before the migration.
    await client.query(
      `INSERT INTO "inbox_emails" ("id", "forwarded_by_address", "to_address", "subject", "received_at", "organization_id", "tenant_id", "created_at", "updated_at")
       VALUES ($1, 'buyer@example.test', 'ops@example.test', 'Order', $2, $3, $4, $2, $2)`,
      [emailId, now, orgId, tenantId],
    )
    await client.query(
      `INSERT INTO "inbox_proposals" ("id", "inbox_email_id", "summary", "participants", "confidence", "organization_id", "tenant_id", "created_at", "updated_at")
       VALUES ($1, $2, 'Summary', '[]'::jsonb, 0.90, $3, $4, $5, $5)`,
      [proposalId, emailId, orgId, tenantId, now],
    )
    await client.query(
      `INSERT INTO "inbox_proposal_actions" ("id", "proposal_id", "sort_order", "action_type", "description", "payload", "confidence", "organization_id", "tenant_id", "created_at", "updated_at")
       VALUES ($1, $2, 0, 'create_order', 'Create order', '{}'::jsonb, 0.90, $3, $4, $5, $5)`,
      [actionId, proposalId, orgId, tenantId, now],
    )

    // 1. Upgrade
    await runMigration(client, Migration20261108130000_inbox_ops, 'up')

    // Existing rows survive with nullable attachment columns and 0 generation defaults.
    const emailRow = await client.query(
      `SELECT subject, attachments_status, claim_token, attachments_ingest_generation, attachments_current_generation
       FROM inbox_emails WHERE id = $1`,
      [emailId],
    )
    expect(emailRow.rows).toEqual([
      {
        subject: 'Order',
        attachments_status: null,
        claim_token: null,
        attachments_ingest_generation: 0,
        attachments_current_generation: 0,
      },
    ])

    const actionRow = await client.query(
      `SELECT description, source_refs FROM inbox_proposal_actions WHERE id = $1`,
      [actionId],
    )
    expect(actionRow.rows).toEqual([{ description: 'Create order', source_refs: null }])

    // Ledger table enforces unique (inbox_email_id, part_key).
    await client.query(
      `INSERT INTO inbox_email_attachments
         (inbox_email_id, part_key, disposition, status, organization_id, tenant_id, created_at, updated_at)
       VALUES ($1, 'resend:att-1', 'attachment', 'stored', $2, $3, $4, $4)`,
      [emailId, orgId, tenantId, now],
    )
    await expect(
      client.query(
        `INSERT INTO inbox_email_attachments
           (inbox_email_id, part_key, disposition, status, organization_id, tenant_id, created_at, updated_at)
         VALUES ($1, 'resend:att-1', 'attachment', 'pending', $2, $3, $4, $4)`,
        [emailId, orgId, tenantId, now],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'inbox_email_attachments_email_part_key_unique' })

    // Every created index is valid and ready in pg_index.
    const expectedIndexes = [
      'inbox_email_attachments_scope_email_idx',
      'inbox_email_attachments_stored_idx',
      'inbox_emails_attachments_status_attachments_next_run_at_index',
      'inbox_emails_attachments_status_attachments_claimed_at_index',
      'inbox_emails_attachments_release_pending_idx',
    ]
    const indexStatus = await client.query<{ name: string; indisvalid: boolean; indisready: boolean }>(
      `SELECT c.relname AS name, i.indisvalid, i.indisready
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])
       ORDER BY c.relname`,
      [expectedIndexes],
    )
    expect(indexStatus.rows).toEqual(
      expectedIndexes.slice().sort().map((name) => ({ name, indisvalid: true, indisready: true })),
    )

    // Backfilled encryption maps: new attachment map created, existing action map gains source_refs
    // without re-adding the admin-removed execution_error rule.
    const mapsAfterUp = await client.query<{ entity_id: string; fields_json: Array<{ field: string }> }>(
      `SELECT entity_id, fields_json FROM encryption_maps WHERE tenant_id = $1 ORDER BY entity_id`,
      [tenantId],
    )
    expect(mapsAfterUp.rows).toEqual([
      {
        entity_id: 'inbox_ops:inbox_email_attachment',
        fields_json: [{ field: 'file_name' }, { field: 'extracted_text' }],
      },
      {
        entity_id: 'inbox_ops:inbox_proposal_action',
        fields_json: [{ field: 'description' }, { field: 'payload' }, { field: 'source_refs' }],
      },
    ])

    // 2. Rollback
    await runMigration(client, Migration20261108130000_inbox_ops, 'down')

    // Ledger table, new columns, and new indexes are dropped while pre-existing rows survive.
    const ledgerExists = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('inbox_email_attachments') IS NOT NULL AS exists`,
    )
    expect(ledgerExists.rows).toEqual([{ exists: false }])

    const droppedCols = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND ((table_name = 'inbox_emails' AND column_name IN ('attachments_status', 'claim_token', 'attachments_ingest_generation'))
           OR (table_name = 'inbox_proposal_actions' AND column_name = 'source_refs'))`,
    )
    expect(droppedCols.rows).toEqual([])

    const indexesAfterDown = await client.query<{ name: string }>(
      `SELECT c.relname AS name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])`,
      [expectedIndexes],
    )
    expect(indexesAfterDown.rows).toEqual([])

    const survivingEmail = await client.query(`SELECT id, subject FROM inbox_emails WHERE id = $1`, [emailId])
    expect(survivingEmail.rows).toEqual([{ id: emailId, subject: 'Order' }])
    const survivingAction = await client.query(`SELECT id, description FROM inbox_proposal_actions WHERE id = $1`, [actionId])
    expect(survivingAction.rows).toEqual([{ id: actionId, description: 'Create order' }])

    // Encryption-map backfill is forward-only: down() does not delete or alter backfilled maps.
    const mapsAfterDown = await client.query<{ entity_id: string; fields_json: Array<{ field: string }> }>(
      `SELECT entity_id, fields_json FROM encryption_maps WHERE tenant_id = $1 ORDER BY entity_id`,
      [tenantId],
    )
    expect(mapsAfterDown.rows).toEqual(mapsAfterUp.rows)

    // 3. Reapply (idempotent encryption backfill, clean DDL)
    await runMigration(client, Migration20261108130000_inbox_ops, 'up')
    const mapsAfterReapply = await client.query<{ entity_id: string; fields_json: Array<{ field: string }> }>(
      `SELECT entity_id, fields_json FROM encryption_maps WHERE tenant_id = $1 ORDER BY entity_id`,
      [tenantId],
    )
    expect(mapsAfterReapply.rows).toEqual(mapsAfterUp.rows)
  })
})
