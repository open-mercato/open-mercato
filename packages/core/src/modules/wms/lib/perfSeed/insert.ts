import {
  countByColumnValues,
  countScopedRows,
  insertRows,
  inspectTableSchemas,
  selectRowsByIds,
  withPerfSeedLock,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type SeedScope,
  type SqlRow,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { WMS_SEED_TABLES, type WmsSeedTable } from './types'

export {
  countByColumnValues,
  countScopedRows,
  inspectTableSchemas,
  selectRowsByIds,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type TableSchemaInfo,
}

/**
 * Always pass an explicit `onConflict: { columns: ['id'] }` target so PK replay
 * during `--resume` stays idempotent while any secondary unique-index violation
 * fails loudly instead of silently dropping rows.
 */
export async function insertWmsRows(
  db: PerfSeedDb,
  table: WmsSeedTable,
  rows: readonly SqlRow[],
): Promise<number> {
  return insertRows(db, table, rows, { onConflict: { columns: ['id'] } })
}

export async function withWmsPerfSeedLock<T>(
  db: PerfSeedDb,
  scope: SeedScope,
  outDir: string,
  run: () => Promise<T>,
): Promise<T | null> {
  return withPerfSeedLock(db, { moduleName: 'wms', scope, outDir }, run)
}

export async function inspectWmsTableSchemas(db: PerfSeedDb): Promise<TableSchemaInfo> {
  return inspectTableSchemas(db, WMS_SEED_TABLES)
}
