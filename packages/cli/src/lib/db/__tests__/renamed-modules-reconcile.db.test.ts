import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { RenamedModuleManifest } from '@open-mercato/shared/lib/modules/renamed-modules'
import { reconcileRenamedModules, type ReconcileClient } from '../renamed-modules-reconcile'

const databaseUrl = process.env.OM_MODULE_RENAME_TEST_DATABASE_URL
const describeWithDatabase = databaseUrl ? describe : describe.skip

const fixture: RenamedModuleManifest = [
  { from: 'rename_fixture_legacy', to: 'rename_fixture_items', package: '@open-mercato/rename-fixture', since: '0.11.0', earliestRemoval: '0.13.0' },
]

const LEGACY_TABLE = 'mikro_orm_migrations_rename_fixture_legacy'
const CURRENT_TABLE = 'mikro_orm_migrations_rename_fixture_items'
const TENANT_ID = '00000000-0000-4000-8000-000000000001'

describeWithDatabase('module rename reconcile against PostgreSQL', () => {
  const schema = `module_rename_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let client: Client

  const reconcileClient = (failOn?: RegExp): ReconcileClient => ({
    query: async (sql, params) => {
      if (failOn?.test(sql)) throw new Error('injected failure')
      return client.query(sql, params)
    },
  })

  async function seedLegacyState(): Promise<void> {
    await client.query(`drop table if exists "${LEGACY_TABLE}", "${CURRENT_TABLE}", "module_configs", "role_acls" cascade`)
    await client.query(`create table "${LEGACY_TABLE}" (id serial primary key, name varchar(255), executed_at timestamptz default current_timestamp)`)
    await client.query(`insert into "${LEGACY_TABLE}" (name) values ('Migration20261123144618_rename_fixture_legacy')`)
    await client.query(
      'create table "module_configs" (id uuid primary key default gen_random_uuid(), module_id text not null, name text not null, value_json jsonb, organization_id uuid, tenant_id uuid)',
    )
    await client.query(
      `insert into "module_configs" (module_id, name, value_json, tenant_id) values
        ('rename_fixture_legacy', 'settings', '{"account":"700"}', $1),
        ('auth', 'default_role_features_applied', '{"rename_fixture_legacy":{"admin":["rename_fixture_legacy.*"]}}', $1)`,
      [TENANT_ID],
    )
    await client.query('create table "role_acls" (id uuid primary key default gen_random_uuid(), features_json jsonb)')
    await client.query(`insert into "role_acls" (features_json) values ('["customers.view","rename_fixture_legacy.settings.manage"]')`)
  }

  async function snapshot(): Promise<Record<string, unknown>> {
    const tables = await client.query(
      `select table_name from information_schema.tables where table_schema = $1 and table_name like 'mikro_orm_migrations_%' order by table_name`,
      [schema],
    )
    const configs = await client.query('select module_id, name, value_json::text as value from "module_configs" order by module_id, name')
    const acls = await client.query('select features_json::text as features from "role_acls"')
    return { tables: tables.rows, configs: configs.rows, acls: acls.rows }
  }

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl })
    await client.connect()
    await client.query(`create schema "${schema}"`)
    await client.query(`set search_path to "${schema}"`)
  })

  afterAll(async () => {
    await client.query(`drop schema if exists "${schema}" cascade`)
    await client.end()
  })

  it('moves legacy state once and is idempotent on the second run', async () => {
    await seedLegacyState()
    const options = { enabledModuleIds: ['rename_fixture_items'], manifest: fixture }

    const [first] = await reconcileRenamedModules(reconcileClient(), options)
    expect(first.migrationTable).toBe('renamed')
    const afterFirst = await snapshot()
    expect(afterFirst.tables).toEqual([{ table_name: CURRENT_TABLE }])
    const executed = await client.query(`select name from "${CURRENT_TABLE}"`)
    expect(executed.rows).toEqual([{ name: 'Migration20261123144618_rename_fixture_legacy' }])
    expect(afterFirst.configs).toEqual([
      { module_id: 'auth', name: 'default_role_features_applied', value: '{"rename_fixture_items": {"admin": ["rename_fixture_items.*"]}}' },
      { module_id: 'rename_fixture_items', name: 'settings', value: '{"account": "700"}' },
    ])
    expect(afterFirst.acls).toEqual([{ features: '["customers.view", "rename_fixture_items.settings.manage"]' }])

    const [second] = await reconcileRenamedModules(reconcileClient(), options)
    expect(second.migrationTable).toBe('current')
    expect(await snapshot()).toEqual(afterFirst)
  })

  it('merges migration records when both tables exist without dropping either', async () => {
    await seedLegacyState()
    await client.query(`create table "${CURRENT_TABLE}" (id serial primary key, name varchar(255), executed_at timestamptz default current_timestamp)`)
    await client.query(`insert into "${CURRENT_TABLE}" (name) values ('Migration20270101000000_rename_fixture_items')`)

    const [report] = await reconcileRenamedModules(reconcileClient(), {
      enabledModuleIds: ['rename_fixture_items'],
      manifest: fixture,
      warn: () => {},
    })

    expect(report.migrationTable).toBe('merged')
    const names = await client.query(`select name from "${CURRENT_TABLE}" order by name`)
    expect(names.rows.map((row) => row.name)).toEqual([
      'Migration20261123144618_rename_fixture_legacy',
      'Migration20270101000000_rename_fixture_items',
    ])
    const legacy = await client.query(`select count(*)::int as count from "${LEGACY_TABLE}"`)
    expect(legacy.rows[0].count).toBe(1)
  })

  it('leaves the database untouched when a step fails half-way', async () => {
    await seedLegacyState()
    const before = await snapshot()

    await expect(
      reconcileRenamedModules(reconcileClient(/^update "role_acls"/), {
        enabledModuleIds: ['rename_fixture_items'],
        manifest: fixture,
      }),
    ).rejects.toThrow('injected failure')

    expect(await snapshot()).toEqual(before)
  })
})
