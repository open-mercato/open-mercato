/** @jest-environment node */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import type { Migration } from '@mikro-orm/migrations'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { getPgSessionConfig } from '@open-mercato/shared/lib/db/session'
import { Migration20261211114024_access_scope_fixtures } from '../../../access_scope_fixtures/migrations/Migration20261211114024_access_scope_fixtures'
import { Migration20261211091158_access_scopes } from '../Migration20261211091158_access_scopes'
import { Migration20261211110334_access_scopes } from '../Migration20261211110334_access_scopes'
import { Migration20261211132057_access_scopes } from '../Migration20261211132057_access_scopes'
import { Migration20261211134954_access_scopes } from '../Migration20261211134954_access_scopes'
import { Migration20261211150000_access_scopes } from '../Migration20261211150000_access_scopes'
import { Migration20261211170000_access_scopes } from '../Migration20261211170000_access_scopes'
import { Migration20261211200000_access_scopes } from '../Migration20261211200000_access_scopes'
import { Migration20261212090000_access_scopes } from '../Migration20261212090000_access_scopes'
import { Migration20261212100000_access_scopes } from '../Migration20261212100000_access_scopes'
import { Migration20261230200000_access_scopes } from '../Migration20261230200000_access_scopes'

type MigrationClass = new (...args: never[]) => Migration

const TABLE_MIGRATIONS: MigrationClass[] = [
  Migration20261211091158_access_scopes,
  Migration20261211110334_access_scopes,
  Migration20261211114024_access_scope_fixtures,
  Migration20261211132057_access_scopes,
  Migration20261211134954_access_scopes,
  Migration20261211150000_access_scopes,
  Migration20261211170000_access_scopes,
  Migration20261211200000_access_scopes,
]
const ALL_MIGRATIONS: MigrationClass[] = [
  ...TABLE_MIGRATIONS,
  Migration20261212090000_access_scopes,
  Migration20261212100000_access_scopes,
  Migration20261230200000_access_scopes,
]

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('access_scopes migrations against PostgreSQL', () => {
  let postgres: StartedTestContainer
  let client: Client
  let schema: string
  const tenantId = randomUUID()

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'access_scopes_test', POSTGRES_USER: 'access_test', POSTGRES_PASSWORD: 'access_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'access_scopes_test',
      user: 'access_test',
      password: 'access_test',
      ...getPgSessionConfig(),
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
    schema = `access_scopes_${randomUUID().replaceAll('-', '')}`
    await client.query(`create schema "${schema}"`)
    await client.query(`set search_path to "${schema}"`)
  })

  async function run(migrationClass: MigrationClass, direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(migrationClass.prototype) as Migration
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
    await migration[direction]()
    for (const statement of statements) await client.query(statement)
  }

  async function runAll(migrations: readonly MigrationClass[], direction: 'up' | 'down'): Promise<void> {
    for (const migration of direction === 'up' ? migrations : [...migrations].reverse()) await run(migration, direction)
  }

  async function describeSchema(): Promise<unknown> {
    const columns = await client.query(
      `select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns
       where table_schema = $1 order by table_name, column_name`,
      [schema],
    )
    const indexes = await client.query(`select replace(indexdef, $1, '') as definition from pg_indexes where schemaname = $1 order by indexname`, [schema])
    return { columns: columns.rows, indexes: indexes.rows }
  }

  async function insertGrant(subjectKind: string, subjectId: string): Promise<string> {
    const id = randomUUID()
    await client.query(
      `insert into "access_scope_grants" ("id", "tenant_id", "subject_kind", "subject_id", "created_at", "updated_at")
       values ($1, $2, $3, $4, now(), now())`,
      [id, tenantId, subjectKind, subjectId],
    )
    return id
  }

  async function insertAssignment(input: {
    recordId: string
    relation: 'owner' | 'assignee'
    userId?: string
    teamId?: string
    createdAt?: string
  }): Promise<string> {
    const id = randomUUID()
    await client.query(
      `insert into "access_scope_record_assignments"
         ("id", "tenant_id", "entity_id", "record_id", "user_id", "team_id", "relation", "created_at", "updated_at")
       values ($1, $2, 'catalog:catalog_product', $3, $4, $5, $6, $7, now())`,
      [id, tenantId, input.recordId, input.userId ?? null, input.teamId ?? null, input.relation, input.createdAt ?? '2026-12-12T00:00:00Z'],
    )
    return id
  }

  async function liveAssignmentIds(): Promise<string[]> {
    const { rows } = await client.query<{ id: string }>(`select "id" from "access_scope_record_assignments" where "deleted_at" is null`)
    return rows.map((row) => row.id).sort()
  }

  it('applies, rolls back to an empty schema and applies again with the same result', async () => {
    await runAll(ALL_MIGRATIONS, 'up')
    const applied = await describeSchema()
    await runAll(ALL_MIGRATIONS, 'down')
    expect(await describeSchema()).toEqual({ columns: [], indexes: [] })
    await runAll(ALL_MIGRATIONS, 'up')
    expect(await describeSchema()).toEqual(applied)
  })

  it('rolls back only its own changes when the tables hold rows', async () => {
    await runAll(TABLE_MIGRATIONS, 'up')
    const before = await describeSchema()
    await insertGrant('role', randomUUID())
    await insertAssignment({ recordId: randomUUID(), relation: 'owner', userId: randomUUID() })
    const alterations = ALL_MIGRATIONS.slice(TABLE_MIGRATIONS.length)
    await runAll(alterations, 'up')
    await runAll(alterations, 'down')
    expect(await describeSchema()).toEqual(before)
    await runAll(alterations, 'up')
    expect(await liveAssignmentIds()).toHaveLength(1)
  })

  it('moves role assignment grants to the user and role, and retires grants of a missing assignment', async () => {
    await client.query('create table "user_roles" ("id" uuid primary key, "user_id" uuid not null, "role_id" uuid not null)')
    const link = { id: randomUUID(), userId: randomUUID(), roleId: randomUUID() }
    await client.query('insert into "user_roles" values ($1, $2, $3)', [link.id, link.userId, link.roleId])
    await runAll(TABLE_MIGRATIONS, 'up')
    const mapped = await insertGrant('role_assignment', link.id)
    const unmapped = await insertGrant('role_assignment', randomUUID())
    const roleGrant = await insertGrant('role', link.roleId)

    await run(Migration20261212090000_access_scopes, 'up')

    const { rows } = await client.query<{ id: string; subject_id: string; role_id: string | null; live: boolean }>(
      'select "id", "subject_id", "role_id", "deleted_at" is null as "live" from "access_scope_grants"',
    )
    const byId = new Map(rows.map((row) => [row.id, row]))
    expect(byId.get(mapped)).toMatchObject({ subject_id: link.userId, role_id: link.roleId, live: true })
    expect(byId.get(unmapped)).toMatchObject({ role_id: null, live: false })
    expect(byId.get(roleGrant)).toMatchObject({ subject_id: link.roleId, role_id: null, live: true })
  })

  it('keeps the newest duplicate assignment and then rejects new duplicates', async () => {
    await runAll(TABLE_MIGRATIONS, 'up')
    await run(Migration20261212090000_access_scopes, 'up')
    const recordId = randomUUID()
    const userId = randomUUID()
    const teamId = randomUUID()
    const newer = '2026-12-13T00:00:00Z'
    await insertAssignment({ recordId, relation: 'owner', userId: randomUUID() })
    const owner = await insertAssignment({ recordId, relation: 'owner', userId, createdAt: newer })
    await insertAssignment({ recordId, relation: 'assignee', userId })
    const assignee = await insertAssignment({ recordId, relation: 'assignee', userId, createdAt: newer })
    await insertAssignment({ recordId, relation: 'assignee', teamId })
    const team = await insertAssignment({ recordId, relation: 'assignee', teamId, createdAt: newer })
    const otherAssignee = await insertAssignment({ recordId, relation: 'assignee', userId: randomUUID() })
    const otherRecord = await insertAssignment({ recordId: randomUUID(), relation: 'owner', userId })

    await run(Migration20261212100000_access_scopes, 'up')
    await run(Migration20261230200000_access_scopes, 'up')

    expect(await liveAssignmentIds()).toEqual([owner, assignee, team, otherAssignee, otherRecord].sort())
    const duplicates = [
      { relation: 'owner' as const, userId: randomUUID() },
      { relation: 'assignee' as const, userId },
      { relation: 'assignee' as const, teamId },
    ]
    for (const duplicate of duplicates) {
      await expect(insertAssignment({ recordId, ...duplicate })).rejects.toMatchObject({ code: '23505' })
    }
    await client.query('update "access_scope_record_assignments" set "deleted_at" = now() where "id" = $1', [owner])
    await expect(insertAssignment({ recordId, relation: 'owner', userId })).resolves.toEqual(expect.any(String))
  })
})
