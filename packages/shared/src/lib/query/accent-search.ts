import { sql, type RawBuilder } from 'kysely'
import {
  buildAccentInsensitiveContainsPatternSql,
  buildAccentInsensitiveSearchExpression,
} from '../db/accentInsensitiveSearch'
import type { AccentSearchPredicate, SearchRelevanceOrder } from './types'

const SAFE_SQL_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/

const [CONTAINS_PATTERN_PREFIX, CONTAINS_PATTERN_SUFFIX] = (() => {
  const parts = buildAccentInsensitiveContainsPatternSql().split('?')
  if (parts.length !== 2) {
    throw new Error('[internal] buildAccentInsensitiveContainsPatternSql must contain exactly one ? placeholder')
  }
  return parts as [string, string]
})()

export function assertSafeSqlIdentifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_SQL_IDENTIFIER_PATTERN.test(value)) {
    throw new TypeError(`[internal] QueryEngine: invalid ${label} "${String(value)}"`)
  }
  return value
}

export function validateAccentSearchPredicate(raw: unknown): AccentSearchPredicate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('[internal] QueryEngine: $accentSearch requires { columns, term }')
  }
  const candidate = raw as { columns?: unknown; term?: unknown }
  if (!Array.isArray(candidate.columns) || candidate.columns.length === 0) {
    throw new TypeError('[internal] QueryEngine: $accentSearch requires a non-empty columns array')
  }
  if (typeof candidate.term !== 'string') {
    throw new TypeError('[internal] QueryEngine: $accentSearch requires a string term')
  }
  const columns = candidate.columns.map((col) => assertSafeSqlIdentifier(col, '$accentSearch column'))
  return { columns, term: candidate.term }
}

export function validateSearchRelevanceOrder(order: SearchRelevanceOrder): SearchRelevanceOrder {
  if (!order || typeof order !== 'object' || !Array.isArray(order.columns) || order.columns.length === 0) {
    throw new TypeError('[internal] QueryEngine: preferredSearchOrder requires a non-empty columns array')
  }
  if (typeof order.term !== 'string') {
    throw new TypeError('[internal] QueryEngine: preferredSearchOrder requires a string term')
  }
  const columns = order.columns.map((col) => assertSafeSqlIdentifier(col, 'preferredSearchOrder column'))
  const tiebreakColumn = order.tiebreakColumn !== undefined
    ? assertSafeSqlIdentifier(order.tiebreakColumn, 'preferredSearchOrder tiebreakColumn')
    : undefined
  return {
    columns,
    term: order.term,
    ...(tiebreakColumn ? { tiebreakColumn } : {}),
  }
}

export async function assertAccentSearchColumnsExist(
  columns: readonly string[],
  columnExists: (column: string) => Promise<boolean> | boolean,
): Promise<void> {
  for (const column of columns) {
    assertSafeSqlIdentifier(column, '$accentSearch column')
    const exists = await columnExists(column)
    if (!exists) {
      throw new TypeError(`[internal] QueryEngine: $accentSearch references unknown column "${column}"`)
    }
  }
}

export async function assertSearchRelevanceColumnsExist(
  order: SearchRelevanceOrder,
  columnExists: (column: string) => Promise<boolean> | boolean,
): Promise<SearchRelevanceOrder> {
  const validated = validateSearchRelevanceOrder(order)
  const uniqueCols = new Set<string>(validated.columns)
  if (validated.tiebreakColumn) uniqueCols.add(validated.tiebreakColumn)
  for (const column of uniqueCols) {
    const exists = await columnExists(column)
    if (!exists) {
      throw new TypeError(`[internal] QueryEngine: preferredSearchOrder references unknown column "${column}"`)
    }
  }
  return validated
}

/**
 * Compile an accent-insensitive trigram containment predicate backed by
 * `public.om_immutable_unaccent(...) ILIKE <escaped unaccented pattern>`.
 *
 * `columns` and `tableAlias` are validated as safe SQL identifiers; `term` is
 * always bound as a Kysely query parameter, never interpolated into SQL text.
 */
export function buildAccentSearchPredicate(
  columns: readonly string[],
  term: string,
  tableAlias?: string,
): RawBuilder<boolean> {
  const expression = buildAccentInsensitiveSearchExpression(columns, tableAlias)
  return sql<boolean>`${sql.raw(expression)} ilike ${sql.raw(CONTAINS_PATTERN_PREFIX)}${term}${sql.raw(CONTAINS_PATTERN_SUFFIX)}`
}

/**
 * Compile SQL `ORDER BY` expressions matching `scoreProductSearchRelevance`
 * (`exact > prefix > contains` across `columns` in declaration order, followed by
 * `tiebreakColumn` ascending) so relevance ranking happens inside PostgreSQL
 * before `LIMIT`/`OFFSET` without fetching all matching rows into Node.js.
 */
export function buildSearchRelevanceOrderExpressions(
  order: SearchRelevanceOrder,
  qualify: (column: string) => string,
  options?: { wrapAggregate?: boolean },
): { rankExpr: RawBuilder<number>; tiebreakExpr: RawBuilder<string> } {
  const validated = validateSearchRelevanceOrder(order)
  const needle = validated.term.toLowerCase()
  const count = validated.columns.length
  const whenClauses: RawBuilder<unknown>[] = []

  // Exact matches: scores 0 .. count - 1
  for (let i = 0; i < count; i += 1) {
    const colRef = sql.ref(qualify(validated.columns[i]!))
    whenClauses.push(sql`when lower(coalesce(${colRef}, '')) = ${needle} then ${i}`)
  }
  // Prefix matches: scores count .. 2*count - 1 (strpos = 1 avoids LIKE metacharacter escaping)
  for (let i = 0; i < count; i += 1) {
    const colRef = sql.ref(qualify(validated.columns[i]!))
    whenClauses.push(sql`when strpos(lower(coalesce(${colRef}, '')), ${needle}) = 1 then ${count + i}`)
  }
  // Substring matches: scores 2*count .. 3*count - 1
  for (let i = 0; i < count; i += 1) {
    const colRef = sql.ref(qualify(validated.columns[i]!))
    whenClauses.push(sql`when strpos(lower(coalesce(${colRef}, '')), ${needle}) > 0 then ${2 * count + i}`)
  }

  const baseRankExpr = sql<number>`case ${sql.join(whenClauses, sql` `)} else ${3 * count} end`
  const tiebreakCol = validated.tiebreakColumn ?? validated.columns[0]!
  const baseTiebreakExpr = sql<string>`coalesce(${sql.ref(qualify(tiebreakCol))}, '')`

  if (options?.wrapAggregate) {
    return {
      rankExpr: sql<number>`min(${baseRankExpr})`,
      tiebreakExpr: sql<string>`min(${baseTiebreakExpr})`,
    }
  }
  return {
    rankExpr: baseRankExpr,
    tiebreakExpr: baseTiebreakExpr,
  }
}
