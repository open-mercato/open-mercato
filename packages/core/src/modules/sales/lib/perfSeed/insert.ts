import { sql, type Kysely } from 'kysely'
import type { SeedScope, SqlRow, SqlValue } from './types'

export type PerfSeedDatabase = Record<string, Record<string, SqlValue>>
export type PerfSeedDb = Kysely<PerfSeedDatabase>

export type TableSchemaInfo = {
  columns: Map<string, Set<string>>
  jsonbColumns: Map<string, Set<string>>
}

const MAX_PARAMETERS_PER_STATEMENT = 30_000

const TABLES_WITH_SOFT_DELETE = new Set<string>([
  'sales_channels',
  'sales_shipping_methods',
  'sales_delivery_windows',
  'sales_payment_methods',
  'sales_tax_rates',
  'sales_orders',
  'sales_order_lines',
  'sales_order_adjustments',
  'sales_quotes',
  'sales_quote_lines',
  'sales_quote_adjustments',
  'sales_shipments',
  'sales_invoices',
  'sales_returns',
  'sales_return_lines',
  'sales_credit_memos',
  'sales_payments',
  'sales_notes',
  'sales_document_addresses',
])

export function collectColumns(rows: readonly SqlRow[]): string[] {
  const columns = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) columns.add(key)
  }
  return Array.from(columns)
}

export function chunkSizeFor(columnCount: number): number {
  return Math.max(1, Math.floor(MAX_PARAMETERS_PER_STATEMENT / Math.max(1, columnCount)))
}

export async function insertRows(db: PerfSeedDb, table: string, rows: readonly SqlRow[]): Promise<number> {
  if (!rows.length) return 0
  const columns = collectColumns(rows)
  const chunkSize = chunkSizeFor(columns.length)
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize)
    const values = chunk.map((row) => sql`(${sql.join(columns.map((column) => row[column] ?? null))})`)
    await sql`insert into ${sql.table(table)} (${sql.join(columns.map((column) => sql.ref(column)))}) values ${sql.join(values)} on conflict (id) do nothing`.execute(db)
  }
  return rows.length
}

export async function withPerfSeedLock<T>(
  db: PerfSeedDb,
  scope: SeedScope,
  outDir: string,
  run: () => Promise<T>,
): Promise<T | null> {
  const keys = [
    `sales.seed-perf:scope:${scope.tenantId}:${scope.organizationId}`,
    `sales.seed-perf:output:${outDir}`,
  ]
  return db.connection().execute(async (connection) => {
    const held: string[] = []
    const setting = await sql<{ timeout: string }>`select current_setting('idle_session_timeout') as timeout`.execute(connection)
    const timeout = setting.rows[0]?.timeout ?? '0'
    try {
      for (const key of keys) {
        const result = await sql<{ locked: boolean }>`select pg_try_advisory_lock(hashtextextended(${key}, 0)) as locked`.execute(connection)
        if (!result.rows[0]?.locked) return null
        held.push(key)
      }
      await sql`select set_config('idle_session_timeout', '0', false)`.execute(connection)
      return await run()
    } finally {
      if (held.length) {
        await sql`select pg_advisory_unlock(hashtextextended(key, 0)) from unnest(${held}::text[]) as keys(key)`.execute(connection)
      }
      await sql`select set_config('idle_session_timeout', ${timeout}, false)`.execute(connection)
    }
  })
}

export async function countScopedRows(db: PerfSeedDb, table: string, scope: SeedScope): Promise<number> {
  const result = TABLES_WITH_SOFT_DELETE.has(table)
    ? await sql<{ total: string | number }>`select count(*) as total from ${sql.table(table)} where tenant_id = ${scope.tenantId} and organization_id = ${scope.organizationId} and deleted_at is null`.execute(db)
    : await sql<{ total: string | number }>`select count(*) as total from ${sql.table(table)} where tenant_id = ${scope.tenantId} and organization_id = ${scope.organizationId}`.execute(db)
  return Number(result.rows[0]?.total ?? 0)
}

export async function countByColumnValues(
  db: PerfSeedDb,
  table: string,
  column: 'code' | 'slug' | 'order_number' | 'quote_number',
  scope: SeedScope,
  values: readonly string[],
): Promise<number> {
  if (!values.length) return 0
  const result = TABLES_WITH_SOFT_DELETE.has(table)
    ? await sql<{ total: string | number }>`select count(*) as total from ${sql.table(table)} where tenant_id = ${scope.tenantId} and organization_id = ${scope.organizationId} and deleted_at is null and ${sql.ref(column)} in (${sql.join([...values])})`.execute(db)
    : await sql<{ total: string | number }>`select count(*) as total from ${sql.table(table)} where tenant_id = ${scope.tenantId} and organization_id = ${scope.organizationId} and ${sql.ref(column)} in (${sql.join([...values])})`.execute(db)
  return Number(result.rows[0]?.total ?? 0)
}

export async function loadTableSchema(db: PerfSeedDb, tables: readonly string[]): Promise<TableSchemaInfo> {
  const columns = new Map<string, Set<string>>()
  const jsonbColumns = new Map<string, Set<string>>()
  if (!tables.length) return { columns, jsonbColumns }
  const result = await sql<{ table_name: string; column_name: string; data_type: string }>`
    select table_name, column_name, data_type
    from information_schema.columns
    where table_schema = current_schema()
      and table_name in (${sql.join([...tables])})
  `.execute(db)
  for (const row of result.rows) {
    const columnSet = columns.get(row.table_name) ?? new Set<string>()
    columnSet.add(row.column_name)
    columns.set(row.table_name, columnSet)
    if (row.data_type === 'jsonb' || row.data_type === 'json') {
      const jsonSet = jsonbColumns.get(row.table_name) ?? new Set<string>()
      jsonSet.add(row.column_name)
      jsonbColumns.set(row.table_name, jsonSet)
    }
  }
  return { columns, jsonbColumns }
}

export async function selectRowsByIds(
  db: PerfSeedDb,
  table: string,
  scope: SeedScope,
  ids: readonly string[],
): Promise<Array<Record<string, unknown>>> {
  if (!ids.length) return []
  const result = await sql<Record<string, unknown>>`select * from ${sql.table(table)} where tenant_id = ${scope.tenantId} and organization_id = ${scope.organizationId} and id in (${sql.join([...ids])})`.execute(db)
  return result.rows
}
