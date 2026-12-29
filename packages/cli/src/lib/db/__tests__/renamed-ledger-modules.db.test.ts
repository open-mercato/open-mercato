import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { Client } from 'pg'
import { RENAMED_MODULES } from '@open-mercato/shared/lib/modules/renamed-modules'
import { Migration20261123144618_sales_invoices_gl_posting } from '../../../../../ledger/src/modules/ledger_invoices/migrations/Migration20261123144618_sales_invoices_gl_posting'
import { Migration20260929130000 } from '../../../../../ledger/src/modules/ledger_dimensions/migrations/Migration20260929130000'
import { migrationTableName, reconcileRenamedModules, type ReconcileClient } from '../renamed-modules-reconcile'

const databaseUrl = process.env.OM_MODULE_RENAME_TEST_DATABASE_URL
const describeWithDatabase = databaseUrl ? describe : describe.skip

const LEDGER_MODULES_ROOT = path.resolve(__dirname, '../../../../../ledger/src/modules')
const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002'
const RENAMES = [
  { from: 'sales_invoices_gl_posting', to: 'ledger_invoices', migration: Migration20261123144618_sales_invoices_gl_posting },
  { from: 'journal_entry_line_dimensions', to: 'ledger_dimensions', migration: Migration20260929130000 },
] as const

type MigrationClass = { prototype: object; name: string }

function migrationStatements(migrationClass: MigrationClass): string[] {
  const statements: string[] = []
  const migration = Object.create(migrationClass.prototype) as { up(): void | Promise<void> }
  Object.defineProperty(migration, 'addSql', { value: (statement: string) => statements.push(statement) })
  void migration.up()
  return statements
}

function migrationNamesOnDisk(moduleId: string): string[] {
  return readdirSync(path.join(LEDGER_MODULES_ROOT, moduleId, 'migrations'))
    .filter((file) => /^Migration.*\.ts$/.test(file))
    .map((file) => file.replace(/\.ts$/, ''))
    .sort()
}

describeWithDatabase('ledger module renames against PostgreSQL', () => {
  const schema = `ledger_rename_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let client: Client

  const reconcileClient: ReconcileClient = {
    query: (sql, params) => client.query(sql, params),
  }

  async function seedLegacyInstallation(): Promise<void> {
    for (const rename of RENAMES) {
      for (const statement of migrationStatements(rename.migration)) await client.query(statement)
      const table = migrationTableName(rename.from)
      await client.query(`create table "${table}" (id serial primary key, name varchar(255), executed_at timestamptz default current_timestamp)`)
      await client.query(`insert into "${table}" (name) values ($1)`, [rename.migration.name])
    }
    await client.query(
      'create table "module_configs" (id uuid primary key default gen_random_uuid(), module_id text not null, name text not null, value_json jsonb, tenant_id uuid)',
    )
    await client.query(
      `insert into "module_configs" (module_id, name, value_json, tenant_id) values
        ('sales_invoices_gl_posting', $2, '{"value":true}', $1),
        ('auth', 'default_role_features_applied', '{"sales_invoices_gl_posting":{"admin":["sales_invoices_gl_posting.invoices.post","sales_invoices_gl_posting.settings.manage"]}}', $1)`,
      [TENANT_ID, `postingEnabled:${ORGANIZATION_ID}`],
    )
    await client.query('create table "role_acls" (id uuid primary key default gen_random_uuid(), tenant_id uuid, features_json jsonb)')
    await client.query(
      `insert into "role_acls" (tenant_id, features_json) values
        ($1, '["ledger.accounts.view","sales_invoices_gl_posting.settings.manage"]'),
        ($1, '["sales_invoices_gl_posting.*"]')`,
      [TENANT_ID],
    )
    await client.query('create table "data_exit_runs" (id uuid primary key default gen_random_uuid(), module_ids jsonb)')
    await client.query(
      `insert into "data_exit_runs" (module_ids) values
        ('["sales_invoices_gl_posting","ledger","journal_entry_line_dimensions"]'),
        (null)`,
    )
    await client.query(
      `insert into "journal_entry_line_dimensions" (journal_entry_line_id, dimension_type, dimension_id, writer, organization_id, tenant_id, created_at)
       values (gen_random_uuid(), 'CostCenter', 'cc-100', 'posting_rules', $2, $1, now())`,
      [TENANT_ID, ORGANIZATION_ID],
    )
    await client.query(
      `insert into "sales_invoice_gl_postings" (organization_id, tenant_id, sales_invoice_id, journal_entry_id, posted_at, created_at)
       values ($2, $1, gen_random_uuid(), gen_random_uuid(), now(), now())`,
      [TENANT_ID, ORGANIZATION_ID],
    )
  }

  async function snapshot(): Promise<Record<string, unknown>> {
    const tables = await client.query(
      `select table_name from information_schema.tables where table_schema = $1 order by table_name`,
      [schema],
    )
    const bookkeeping: Record<string, unknown> = {}
    for (const row of tables.rows as Array<{ table_name: string }>) {
      if (!row.table_name.startsWith('mikro_orm_migrations_')) continue
      bookkeeping[row.table_name] = (await client.query(`select name from "${row.table_name}" order by name`)).rows
    }
    const configs = await client.query('select module_id, name, value_json::text as value from "module_configs" order by module_id, name')
    const acls = await client.query('select features_json::text as features from "role_acls" order by features_json::text')
    const exitRuns = await client.query('select module_ids::text as modules from "data_exit_runs" order by module_ids::text nulls last')
    const dimensions = await client.query('select dimension_type, dimension_id, writer from "journal_entry_line_dimensions"')
    const postings = await client.query('select sales_invoice_id, journal_entry_id from "sales_invoice_gl_postings"')
    return {
      tables: tables.rows.map((row: { table_name: string }) => row.table_name),
      bookkeeping,
      configs: configs.rows,
      acls: acls.rows,
      exitRuns: exitRuns.rows,
      dimensions: dimensions.rows,
      postings: postings.rows,
    }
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

  it('moves an installation migrated under the legacy ids to the new ids without re-running migrations', async () => {
    await seedLegacyInstallation()
    const before = await snapshot()

    const reports = await reconcileRenamedModules(reconcileClient, {
      enabledModuleIds: ['ledger', 'ledger_invoices', 'ledger_dimensions'],
      manifest: RENAMED_MODULES,
    })
    expect(reports.map((report) => [report.from, report.migrationTable])).toEqual([
      ['sales_invoices_gl_posting', 'renamed'],
      ['journal_entry_line_dimensions', 'renamed'],
    ])

    const after = await snapshot()
    for (const rename of RENAMES) {
      expect(after.tables).not.toContain(migrationTableName(rename.from))
      const executed = (after.bookkeeping as Record<string, Array<{ name: string }>>)[migrationTableName(rename.to)]
      const pending = migrationNamesOnDisk(rename.to).filter((name) => !executed.some((row) => row.name === name))
      expect(pending).toEqual([])
    }
    expect(after.configs).toEqual([
      {
        module_id: 'auth',
        name: 'default_role_features_applied',
        value: '{"ledger_invoices": {"admin": ["ledger_invoices.invoices.post", "ledger_invoices.settings.manage"]}}',
      },
      { module_id: 'ledger_invoices', name: `postingEnabled:${ORGANIZATION_ID}`, value: '{"value": true}' },
    ])
    expect(after.acls).toEqual([
      { features: '["ledger.accounts.view", "ledger_invoices.settings.manage"]' },
      { features: '["ledger_invoices.*"]' },
    ])
    expect(after.exitRuns).toEqual([
      { modules: '["ledger_invoices", "ledger", "ledger_dimensions"]' },
      { modules: null },
    ])
    expect(after.dimensions).toEqual(before.dimensions)
    expect(after.postings).toEqual(before.postings)

    const secondReports = await reconcileRenamedModules(reconcileClient, {
      enabledModuleIds: ['ledger', 'ledger_invoices', 'ledger_dimensions'],
      manifest: RENAMED_MODULES,
    })
    expect(secondReports.map((report) => report.migrationTable)).toEqual(['current', 'current'])
    expect(await snapshot()).toEqual(after)
  })
})
