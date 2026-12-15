import { sql, type RawBuilder } from 'kysely'
import type { Sort } from './types'
import {
  buildCorrelatedJoinChain,
  buildJoinChain,
  type CorrelatedJoinChainOptions,
  type ResolvedJoin,
} from './join-utils'

export const JOINED_SORT_SKIPPED_LOG_MESSAGE = '[query] Sort on a joined column skipped'

export type JoinedSortSkipReason =
  | 'to_many_join'
  | 'invalid_column'
  | 'unknown_column'
  | 'encrypted_column'
  | 'fallback_fields'

export type JoinedSort = { field: string; alias: string; column: string; chain: ResolvedJoin[] }

export type ResolveJoinedSortsOptions = {
  joinMap: Map<string, ResolvedJoin>
  baseTable: string
  columnExists: (table: string, column: string) => Promise<boolean>
  /** Called only for edges that declare an `entityId`; a table-only edge has no encryption map to check. */
  isEncryptedColumn: (entityId: string, column: string) => Promise<boolean>
  onSkip: (field: string, reason: JoinedSortSkipReason) => void
}

const SORT_COLUMN_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

async function checkJoinedSort(
  sort: Sort,
  alias: string,
  column: string,
  options: ResolveJoinedSortsOptions,
): Promise<JoinedSort | JoinedSortSkipReason> {
  if (sort.fallbackFields?.length) return 'fallback_fields'
  if (!SORT_COLUMN_PATTERN.test(column)) return 'invalid_column'
  const chain = buildJoinChain(alias, options.joinMap, options.baseTable)
  if (!chain.length || chain.some((edge) => edge.cardinality !== 'one')) return 'to_many_join'
  const join = chain[chain.length - 1]
  if (!await options.columnExists(join.table, column)) return 'unknown_column'
  if (join.entityId && await options.isEncryptedColumn(join.entityId, column)) return 'encrypted_column'
  return { field: sort.field, alias, column, chain }
}

/**
 * Picks the sorts whose field names a declared join alias (`<alias>.<column>`).
 * A sort qualifies only when every edge from the base table to the alias is
 * declared `cardinality: 'one'`, the column exists and is not encrypted. Every
 * other one is reported to `onSkip` and left out, so the engine drops it the same
 * way it drops an unknown base column. Fields that name no join alias are ignored.
 */
export async function resolveJoinedSorts(
  sorts: readonly Sort[],
  options: ResolveJoinedSortsOptions,
): Promise<Map<string, JoinedSort>> {
  const resolved = new Map<string, JoinedSort>()
  for (const sort of sorts) {
    const field = String(sort.field)
    const separator = field.indexOf('.')
    if (separator <= 0) continue
    const alias = field.slice(0, separator)
    if (!options.joinMap.has(alias) || resolved.has(field)) continue
    const result = await checkJoinedSort(sort, alias, field.slice(separator + 1), options)
    if (typeof result === 'string') options.onSkip(field, result)
    else resolved.set(field, result)
  }
  return resolved
}

/**
 * Correlated scalar subquery that reads the joined column for the current base row,
 * under the same tenant, organization and row-access scope as a joined filter.
 * It never joins into the outer query, so it cannot multiply rows or change the count.
 */
export async function buildJoinedSortExpressions(
  joinedSorts: ReadonlyMap<string, JoinedSort>,
  options: CorrelatedJoinChainOptions,
): Promise<Map<string, RawBuilder<unknown>>> {
  const expressions = new Map<string, RawBuilder<unknown>>()
  for (const [field, joined] of joinedSorts) {
    const sub = (await buildCorrelatedJoinChain(joined.chain, options))
      .select(sql.ref(`${joined.alias}.${joined.column}`).as('sort_value'))
      .limit(1)
    // Kysely parenthesizes a subquery embedded in raw SQL.
    expressions.set(field, sql`${sub}`)
  }
  return expressions
}
