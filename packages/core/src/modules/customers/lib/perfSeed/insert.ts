import { sql } from 'kysely'
import {
  chunkSizeFor,
  collectColumns,
  countByColumnValues,
  countScopedRows as countSharedScopedRows,
  insertRows as insertSharedRows,
  inspectTableSchemas,
  selectRowsByIds,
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
  selectRowsByIds,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type TableSchemaInfo,
}

const LINK_TABLES_VIA_DEAL = new Set(['customer_deal_people', 'customer_deal_companies'])

export async function insertRows(
  db: PerfSeedDb,
  table: string,
  rows: readonly SqlRow[],
): Promise<number> {
  return insertSharedRows(db, table, rows, { onConflict: { columns: ['id'] } })
}

export async function withPerfSeedLock<T>(
  db: PerfSeedDb,
  scope: SeedScope,
  outDir: string,
  run: () => Promise<T>,
): Promise<T | null> {
  return withSharedPerfSeedLock(db, { moduleName: 'customers', scope, outDir }, run)
}

export async function countScopedRows(
  db: PerfSeedDb,
  table: string,
  scope: SeedScope,
): Promise<number> {
  if (LINK_TABLES_VIA_DEAL.has(table)) {
    return countSharedScopedRows(db, table, scope, {
      predicate: {
        from: sql`${sql.table(table)} as link join customer_deals as deal on deal.id = link.deal_id`,
        where: sql`deal.tenant_id = ${scope.tenantId} and deal.organization_id = ${scope.organizationId}`,
      },
    })
  }
  return countSharedScopedRows(db, table, scope)
}

export async function countTagsBySlug(
  db: PerfSeedDb,
  scope: SeedScope,
  slugs: readonly string[],
): Promise<number> {
  return countByColumnValues(db, 'customer_tags', 'slug', scope, slugs)
}

export async function selectCustomFieldRows(
  db: PerfSeedDb,
  scope: SeedScope,
  recordIds: readonly string[],
): Promise<Array<Record<string, unknown>>> {
  return selectRowsByIds(db, 'custom_field_values', scope, recordIds, {
    idColumn: 'record_id',
    hasDeletedAt: true,
  })
}
