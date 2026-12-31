import {
  chunkSizeFor,
  collectColumns,
  countByColumnValues as countSharedByColumnValues,
  countScopedRows as countSharedScopedRows,
  insertRows as insertSharedRows,
  inspectTableSchemas,
  selectRowsByIds as selectSharedRowsByIds,
  withPerfSeedLock as withSharedPerfSeedLock,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type SeedScope,
  type SqlRow,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'

export {
  chunkSizeFor,
  collectColumns,
  inspectTableSchemas,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type TableSchemaInfo,
}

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

/**
 * Always pass an explicit `onConflict: { columns: ['id'] }` target so PK replay
 * during `--resume` stays idempotent while any secondary unique-index violation
 * fails loudly instead of silently dropping rows.
 */
export async function insertRows(db: PerfSeedDb, table: string, rows: readonly SqlRow[]): Promise<number> {
  return insertSharedRows(db, table, rows, { onConflict: { columns: ['id'] } })
}

export async function withPerfSeedLock<T>(
  db: PerfSeedDb,
  scope: SeedScope,
  outDir: string,
  run: () => Promise<T>,
): Promise<T | null> {
  return withSharedPerfSeedLock(db, { moduleName: 'sales', scope, outDir }, run)
}

export async function countScopedRows(db: PerfSeedDb, table: string, scope: SeedScope): Promise<number> {
  return countSharedScopedRows(db, table, scope, { hasDeletedAt: TABLES_WITH_SOFT_DELETE.has(table) })
}

export async function countByColumnValues(
  db: PerfSeedDb,
  table: string,
  column: 'code' | 'slug' | 'order_number' | 'quote_number',
  scope: SeedScope,
  values: readonly string[],
): Promise<number> {
  return countSharedByColumnValues(db, table, column, scope, values, {
    hasDeletedAt: TABLES_WITH_SOFT_DELETE.has(table),
  })
}

export async function loadTableSchema(db: PerfSeedDb, tables: readonly string[]): Promise<TableSchemaInfo> {
  return inspectTableSchemas(db, tables)
}

export async function selectRowsByIds(
  db: PerfSeedDb,
  table: string,
  scope: SeedScope,
  ids: readonly string[],
): Promise<Array<Record<string, unknown>>> {
  return selectSharedRowsByIds(db, table, scope, ids)
}
