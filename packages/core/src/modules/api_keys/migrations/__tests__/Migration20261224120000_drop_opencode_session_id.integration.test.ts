import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { Migration20261224120000_drop_opencode_session_id } from '../Migration20261224120000_drop_opencode_session_id'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Migration20261224120000_drop_opencode_session_id against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client
  const schema = `drop_opencode_session_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'api_keys_migration_test',
        POSTGRES_USER: 'api_keys_test',
        POSTGRES_PASSWORD: 'api_keys_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'api_keys_migration_test',
      user: 'api_keys_test',
      password: 'api_keys_test',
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

  beforeEach(async () => {
    await client.query(`drop table if exists "api_keys"`)
    await client.query(`
      create table "api_keys" (
        "id" uuid primary key default gen_random_uuid(),
        "name" text not null,
        "opencode_session_id" text null,
        "deleted_at" timestamptz null
      )
    `)
    await client.query(`
      create unique index "api_keys_opencode_session_id_uq"
      on "api_keys" ("opencode_session_id")
      where "opencode_session_id" is not null and "deleted_at" is null
    `)
  })

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(
      Migration20261224120000_drop_opencode_session_id.prototype,
    ) as Migration20261224120000_drop_opencode_session_id
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', {
      value: (sql: string) => statements.push(sql),
    })
    await migration[direction]()
    for (const statement of statements) {
      await client.query(statement)
    }
  }

  async function hasColumn(): Promise<boolean> {
    const { rows } = await client.query<{ exists: boolean }>(
      `select exists (
         select 1 from information_schema.columns
         where table_schema = $1 and table_name = 'api_keys' and column_name = 'opencode_session_id'
       ) as exists`,
      [schema],
    )
    return rows[0]?.exists === true
  }

  async function indexDef(): Promise<string | null> {
    const { rows } = await client.query<{ def: string }>(
      `select pg_get_indexdef(idx.oid) as def
       from pg_class idx
       join pg_namespace ns on ns.oid = idx.relnamespace
       where ns.nspname = $1 and idx.relname = 'api_keys_opencode_session_id_uq'`,
      [schema],
    )
    return rows[0]?.def ?? null
  }

  it('executes up -> down -> up cleanly, preserving live rows and partial unique index semantics', async () => {
    await client.query(
      `insert into "api_keys" ("name", "opencode_session_id", "deleted_at")
       values ('active-key', 'sess-1', null), ('deleted-key', 'sess-1', now())`,
    )

    // up() drops index & column while preserving existing api_keys rows
    await migrate('up')
    expect(await hasColumn()).toBe(false)
    expect(await indexDef()).toBeNull()
    const remaining = await client.query<{ name: string }>(`select "name" from "api_keys" order by "name"`)
    expect(remaining.rows.map((r) => r.name)).toEqual(['active-key', 'deleted-key'])

    // repeated up() is idempotent
    await migrate('up')
    expect(await hasColumn()).toBe(false)

    // down() restores nullable column and partial unique index
    await migrate('down')
    expect(await hasColumn()).toBe(true)
    const restoredDef = await indexDef()
    expect(restoredDef).toContain('CREATE UNIQUE INDEX api_keys_opencode_session_id_uq')
    expect(restoredDef).toContain('opencode_session_id IS NOT NULL')
    expect(restoredDef).toContain('deleted_at IS NULL')

    // verify restored partial unique index enforces uniqueness on active non-null rows
    // while allowing NULLs and soft-deleted duplicates
    await client.query(`insert into "api_keys" ("name", "opencode_session_id", "deleted_at") values ('a', 'sess-2', null)`)
    await client.query(`insert into "api_keys" ("name", "opencode_session_id", "deleted_at") values ('b', 'sess-2', now())`)
    await client.query(`insert into "api_keys" ("name", "opencode_session_id", "deleted_at") values ('c', null, null)`)
    await expect(
      client.query(`insert into "api_keys" ("name", "opencode_session_id", "deleted_at") values ('dup', 'sess-2', null)`),
    ).rejects.toThrow(/api_keys_opencode_session_id_uq/)

    // repeated down() is idempotent, and second up() cleanly drops both again
    await migrate('down')
    await migrate('up')
    expect(await hasColumn()).toBe(false)
    expect(await indexDef()).toBeNull()
  })
})
