/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261223120000_ai_mcp_tool_policies } from '../Migration20261223120000_ai_mcp_tool_policies'

const explicitPgUrl = process.env.OM_AI_ASSISTANT_PG_URL ?? ''
const describeWithPostgres =
  Boolean(explicitPgUrl) || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

async function runMigration(client: Client, direction: 'up' | 'down'): Promise<void> {
  const migration = Object.create(
    Migration20261223120000_ai_mcp_tool_policies.prototype,
  ) as {
    up(): Promise<void>
    down(): Promise<void>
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

const EXPECTED_INDEXES = [
  'ai_mcp_tool_policies_pkey',
  'ai_mcp_tool_policies_tenant_org_tool_uq',
  'ai_mcp_tool_policies_tenant_tool_null_org_uq',
  'ai_mcp_tool_policies_tenant_org_active_idx',
  'ai_mcp_tool_policies_tenant_org_updated_idx',
]

describeWithPostgres('Migration20261223120000_ai_mcp_tool_policies against PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let client: Client
  let schema: string

  beforeAll(async () => {
    if (explicitPgUrl) {
      client = new Client({ connectionString: explicitPgUrl })
      await client.connect()
      return
    }
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'ai_mcp_policies_migration_test',
        POSTGRES_USER: 'ai_mcp_policies_migration_test',
        POSTGRES_PASSWORD: 'ai_mcp_policies_migration_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'ai_mcp_policies_migration_test',
      user: 'ai_mcp_policies_migration_test',
      password: 'ai_mcp_policies_migration_test',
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

  beforeEach(async () => {
    schema = `ai_mcp_mig_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE SCHEMA "${schema}"`)
    await client.query(`SET search_path TO "${schema}", public`)
  })

  afterEach(async () => {
    if (schema) {
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    }
  })

  it('applies up(), enforces check constraint and partial unique indexes, rolls back cleanly on down(), and reapplies', async () => {
    const tenantId = randomUUID()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const now = new Date('2026-12-23T12:00:00.000Z').toISOString()

    await runMigration(client, 'up')

    // All expected indexes exist and are valid/ready in pg_index
    const indexStatus = await client.query<{ name: string; indisvalid: boolean; indisready: boolean }>(
      `SELECT c.relname AS name, i.indisvalid, i.indisready
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = ANY($2::text[])
       ORDER BY c.relname`,
      [schema, EXPECTED_INDEXES],
    )
    expect(indexStatus.rows).toEqual(
      EXPECTED_INDEXES.slice().sort().map((name) => ({ name, indisvalid: true, indisready: true })),
    )

    // Check constraint rejects invalid mutation_mode values
    await expect(
      client.query(
        `INSERT INTO "ai_mcp_tool_policies"
           ("tenant_id", "organization_id", "tool_name", "mutation_mode", "created_at", "updated_at")
         VALUES ($1, $2, 'staff.start_timer', 'invalid_mode', $3, $3)`,
        [tenantId, orgA, now],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'ai_mcp_tool_policies_mutation_mode_chk' })

    // Partial unique index for non-null organization_id rejects duplicate active rows
    await client.query(
      `INSERT INTO "ai_mcp_tool_policies"
         ("tenant_id", "organization_id", "tool_name", "mutation_mode", "created_at", "updated_at", "deleted_at")
       VALUES ($1, $2, 'staff.start_timer', 'direct', $3, $3, NULL)`,
      [tenantId, orgA, now],
    )
    await expect(
      client.query(
        `INSERT INTO "ai_mcp_tool_policies"
           ("tenant_id", "organization_id", "tool_name", "mutation_mode", "created_at", "updated_at", "deleted_at")
         VALUES ($1, $2, 'staff.start_timer', 'deny', $3, $3, NULL)`,
        [tenantId, orgA, now],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'ai_mcp_tool_policies_tenant_org_tool_uq' })

    // Soft-deleted tombstone for the same (tenant, org, tool) and active row in another org are allowed
    await client.query(
      `INSERT INTO "ai_mcp_tool_policies"
         ("tenant_id", "organization_id", "tool_name", "mutation_mode", "created_at", "updated_at", "deleted_at")
       VALUES ($1, $2, 'staff.start_timer', 'approval', $3, $3, $3)`,
      [tenantId, orgA, now],
    )
    await client.query(
      `INSERT INTO "ai_mcp_tool_policies"
         ("tenant_id", "organization_id", "tool_name", "mutation_mode", "created_at", "updated_at", "deleted_at")
       VALUES ($1, $2, 'staff.start_timer', 'deny', $3, $3, NULL)`,
      [tenantId, orgB, now],
    )

    // Partial unique index for tenant-wide (organization_id IS NULL) rejects duplicate active NULL-org rows
    await client.query(
      `INSERT INTO "ai_mcp_tool_policies"
         ("tenant_id", "organization_id", "tool_name", "mutation_mode", "created_at", "updated_at", "deleted_at")
       VALUES ($1, NULL, 'staff.start_timer', 'approval', $2, $2, NULL)`,
      [tenantId, now],
    )
    await expect(
      client.query(
        `INSERT INTO "ai_mcp_tool_policies"
           ("tenant_id", "organization_id", "tool_name", "mutation_mode", "created_at", "updated_at", "deleted_at")
         VALUES ($1, NULL, 'staff.start_timer', 'deny', $2, $2, NULL)`,
        [tenantId, now],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'ai_mcp_tool_policies_tenant_tool_null_org_uq' })

    // Soft-deleted tombstone for (tenant, NULL, tool) is allowed alongside the active tenant-wide row
    await client.query(
      `INSERT INTO "ai_mcp_tool_policies"
         ("tenant_id", "organization_id", "tool_name", "mutation_mode", "created_at", "updated_at", "deleted_at")
       VALUES ($1, NULL, 'staff.start_timer', 'deny', $2, $2, $2)`,
      [tenantId, now],
    )

    // Rollback via down() drops the table and all indexes cleanly (and is idempotent)
    await runMigration(client, 'down')
    const existsAfterDown = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('ai_mcp_tool_policies') IS NOT NULL AS exists`,
    )
    expect(existsAfterDown.rows).toEqual([{ exists: false }])

    const indexesAfterDown = await client.query<{ name: string }>(
      `SELECT c.relname AS name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = ANY($2::text[])`,
      [schema, EXPECTED_INDEXES],
    )
    expect(indexesAfterDown.rows).toEqual([])

    // Repeated down() succeeds without error
    await runMigration(client, 'down')

    // Reapply up() cleanly restores table and indexes
    await runMigration(client, 'up')
    const existsAfterReapply = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('ai_mcp_tool_policies') IS NOT NULL AS exists`,
    )
    expect(existsAfterReapply.rows).toEqual([{ exists: true }])
  })
})
