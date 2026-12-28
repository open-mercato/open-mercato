/** @jest-environment node */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { Migration20261224120000_drop_agent_run_sessions } from '../Migration20261224120000_drop_agent_run_sessions'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Migration20261224120000_drop_agent_run_sessions against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client
  const schema = `drop_agent_run_sessions_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'agent_orchestrator_migration_test',
        POSTGRES_USER: 'agent_test',
        POSTGRES_PASSWORD: 'agent_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'agent_orchestrator_migration_test',
      user: 'agent_test',
      password: 'agent_test',
      ...getPgSessionConfig(),
    })
    await client.connect()
    await client.query(`create schema "${schema}"`)
    await client.query(`set search_path to "${schema}"`)
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function setupEncryptionMaps(): Promise<void> {
    await client.query(`drop table if exists "encryption_maps"`)
    await client.query(`
      create table "encryption_maps" (
        "id" uuid primary key default gen_random_uuid(),
        "entity_id" text not null,
        "tenant_id" uuid null,
        "organization_id" uuid null,
        "fields_json" jsonb not null default '[]'::jsonb,
        "is_active" boolean not null default true,
        "created_at" timestamptz not null default now(),
        "updated_at" timestamptz not null default now(),
        "deleted_at" timestamptz null
      )
    `)
    await client.query(`
      create unique index "encryption_maps_scope_unique"
      on "encryption_maps" ("entity_id", "tenant_id", "organization_id")
      nulls not distinct
      where "deleted_at" is null
    `)
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(
      Migration20261224120000_drop_agent_run_sessions.prototype,
    ) as Migration20261224120000_drop_agent_run_sessions
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', {
      value: (sql: string) => statements.push(sql),
    })
    migration[direction]()
    for (const statement of statements) {
      await client.query(statement)
    }
  }

  async function tableExists(tableName: string): Promise<boolean> {
    const { rows } = await client.query<{ name: string | null }>(
      `select to_regclass($1) as name`,
      [tableName],
    )
    return rows[0]?.name !== null
  }

  beforeEach(async () => {
    await client.query(`drop table if exists "agent_run_sessions"`)
    await setupEncryptionMaps()
  })

  it('executes up -> down -> up cleanly, soft-deleting live encryption_maps rows without touching other entities', async () => {
    const tenantId = randomUUID()
    const orgId = randomUUID()
    // Seed initial table via down() first so it matches pre-migration schema, then seed rows
    await migrate('down')
    await client.query(
      `insert into "agent_run_sessions"
         ("session_token", "agent_id", "tenant_id", "organization_id", "created_at", "updated_at")
       values ('tok-1', 'deals.health', $1, $2, now(), now())`,
      [tenantId, orgId],
    )
    await client.query(
      `insert into "encryption_maps" ("entity_id", "tenant_id", "organization_id", "fields_json", "is_active")
       values
         ('agent_orchestrator:agent_run_session', $1, null, '[{"field":"outcome"}]'::jsonb, true),
         ('agent_orchestrator:agent_run', $1, null, '[{"field":"input"}]'::jsonb, true)`,
      [tenantId],
    )

    // 1. up(): drops table and soft-deletes live agent_run_session encryption_maps row
    await migrate('up')
    expect(await tableExists('agent_run_sessions')).toBe(false)

    const afterFirstUp = await client.query<{
      entity_id: string
      is_active: boolean
      deleted_at: Date | null
    }>(`select "entity_id", "is_active", "deleted_at" from "encryption_maps" order by "entity_id"`)
    const sessionMap = afterFirstUp.rows.find((r) => r.entity_id === 'agent_orchestrator:agent_run_session')
    const otherMap = afterFirstUp.rows.find((r) => r.entity_id === 'agent_orchestrator:agent_run')
    expect(sessionMap?.is_active).toBe(false)
    expect(sessionMap?.deleted_at).toBeInstanceOf(Date)
    expect(otherMap?.is_active).toBe(true)
    expect(otherMap?.deleted_at).toBeNull()

    // repeated up() is idempotent
    await migrate('up')
    expect(await tableExists('agent_run_sessions')).toBe(false)

    // 2. down(): recreates table, indexes, and re-seeds an active encryption_maps row for existing tenant
    await migrate('down')
    expect(await tableExists('agent_run_sessions')).toBe(true)
    const indexes = await client.query<{ indexname: string }>(
      `select indexname from pg_indexes where schemaname = $1 and tablename = 'agent_run_sessions' order by indexname`,
      [schema],
    )
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      'agent_run_sessions_expires_at_idx',
      'agent_run_sessions_pkey',
      'agent_run_sessions_session_token_unique',
      'agent_run_sessions_tenant_org_idx',
    ])

    const activeAfterDown = await client.query<{
      entity_id: string
      fields_json: unknown
      is_active: boolean
    }>(
      `select "entity_id", "fields_json", "is_active" from "encryption_maps"
       where "entity_id" = 'agent_orchestrator:agent_run_session' and "deleted_at" is null`,
    )
    expect(activeAfterDown.rows).toEqual([
      {
        entity_id: 'agent_orchestrator:agent_run_session',
        fields_json: [{ field: 'outcome' }],
        is_active: true,
      },
    ])

    // 3. second up(): cleanly drops recreated table and soft-deletes the re-seeded encryption map
    await migrate('up')
    expect(await tableExists('agent_run_sessions')).toBe(false)
    const activeAfterSecondUp = await client.query(
      `select 1 from "encryption_maps" where "entity_id" = 'agent_orchestrator:agent_run_session' and "deleted_at" is null`,
    )
    expect(activeAfterSecondUp.rows).toHaveLength(0)
  })

  it('succeeds when encryption_maps is absent (e.g. fresh or partial schema)', async () => {
    await client.query(`drop table if exists "encryption_maps"`)
    await expect(migrate('up')).resolves.toBeUndefined()
    await expect(migrate('down')).resolves.toBeUndefined()
    expect(await tableExists('agent_run_sessions')).toBe(true)
    await expect(migrate('up')).resolves.toBeUndefined()
    expect(await tableExists('agent_run_sessions')).toBe(false)
  })
})
