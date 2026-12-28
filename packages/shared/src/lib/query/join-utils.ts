import type { Kysely } from 'kysely'
import { sql, type RawBuilder } from 'kysely'
import type { QueryOptions, QueryJoinEdge } from './types'
import type { FilterOp } from './types'
import { validateAccentSearchPredicate } from './accent-search'

type AnyBuilder = any

export type NormalizedFilter = { field: string; op: FilterOp; value?: unknown; orGroup?: string; qualified?: string | null }

const VALID_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'nin', 'like', 'ilike', 'not_ilike', 'exists', 'overlap', 'noverlap', 'accent_search'] as const

const normalizeField = (key: string) => (key.startsWith('cf_') ? `cf:${key.slice(3)}` : key)

function validateFilterOp(op: string): FilterOp {
  if (!VALID_OPS.some((supportedOp) => supportedOp === op)) {
    throw new TypeError(`[internal] QueryEngine: unsupported filter operator ${op}`)
  }
  return op as FilterOp
}

type LeafClause = { field: string; op: FilterOp; value?: unknown }

/**
 * Cap on DNF disjunct count to prevent adversarial / pathological filters from
 * exploding the in-memory normalization. `validateTreeLimits` already caps
 * editor input at 50 rules / 15 children per group / 3 levels of nesting, but
 * a hand-crafted URL or buggy preset could still bypass that. The cap mirrors
 * the editor's posture: fail loud, refuse to compile.
 */
export const MAX_DNF_DISJUNCTS = 1000

export class AdvancedFilterComplexityError extends Error {
  readonly code = 'ADVANCED_FILTER_TOO_COMPLEX'
  readonly disjunctCount: number
  constructor(disjunctCount: number) {
    super(
      `Advanced filter expanded to ${disjunctCount} disjuncts, exceeding the limit of ${MAX_DNF_DISJUNCTS}. ` +
      `Reduce the number of OR branches or simplify nested groups.`,
    )
    this.name = 'AdvancedFilterComplexityError'
    this.disjunctCount = disjunctCount
  }
}

/**
 * Expand a Mongo-style filter object (with arbitrary nesting of `$and`/`$or` and
 * implicit AND between sibling keys) into Disjunctive Normal Form: `Clause[][]`,
 * where the outer array is OR'd alternatives and each inner array is the AND'd
 * leaves of one alternative.
 *
 * Empty filter -> `[[]]` (one empty disjunct, treated as "no constraint").
 * Throws `AdvancedFilterComplexityError` if any intermediate cartesian product
 * exceeds `MAX_DNF_DISJUNCTS`.
 */
function compileToDnf(filter: unknown): LeafClause[][] {
  if (filter === null || filter === undefined) return [[]]
  if (Array.isArray(filter) || typeof filter !== 'object') return [[]]
  const obj = filter as Record<string, unknown>
  const partialDnfs: LeafClause[][][] = []

  for (const [rawKey, rawVal] of Object.entries(obj)) {
    if (rawKey === '$not') throw new TypeError('[internal] QueryEngine: top-level filter negation is unsupported')
    if (rawKey === '$accentSearch') {
      const validated = validateAccentSearchPredicate(rawVal)
      partialDnfs.push([[{ field: '$accentSearch', op: 'accent_search', value: validated }]])
      continue
    }
    if (rawKey === '$and' && Array.isArray(rawVal)) {
      partialDnfs.push(cartesianAnd((rawVal as unknown[]).map(compileToDnf)))
      continue
    }
    if (rawKey === '$or' && Array.isArray(rawVal)) {
      if (rawVal.length === 0) {
        throw new TypeError('[internal] QueryEngine: $or requires at least one alternative')
      }
      const expanded = (rawVal as unknown[]).flatMap(compileToDnf)
      if (expanded.length > MAX_DNF_DISJUNCTS) {
        throw new AdvancedFilterComplexityError(expanded.length)
      }
      partialDnfs.push(expanded)
      continue
    }
    const field = normalizeField(rawKey)
    if (rawVal !== null && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
      const clauses: LeafClause[] = []
      for (const [opKey, opVal] of Object.entries(rawVal as Record<string, unknown>)) {
        if (opKey === '$not') {
          if (opVal === null || typeof opVal !== 'object' || Array.isArray(opVal)) {
            throw new TypeError('[internal] QueryEngine: unsupported filter negation')
          }
          const negated = opVal as Record<string, unknown>
          if (Object.keys(negated).length !== 1 || typeof negated.$ilike !== 'string') {
            throw new TypeError('[internal] QueryEngine: only string $ilike filter negation is supported')
          }
          clauses.push({ field, op: 'not_ilike', value: negated.$ilike })
          continue
        }
        if ((opKey === '$not_ilike' || opKey === 'not_ilike') && typeof opVal !== 'string') {
          throw new TypeError('[internal] QueryEngine: text negation requires a string pattern')
        }
        const op = validateFilterOp(opKey.startsWith('$') ? opKey.slice(1) : opKey)
        if (op === 'accent_search') {
          throw new TypeError('[internal] QueryEngine: use top-level $accentSearch instead of a field-scoped accent_search operator')
        }
        clauses.push({ field, op, value: opVal })
      }
      if (clauses.length > 0) partialDnfs.push([clauses])
    } else {
      partialDnfs.push([[{ field, op: 'eq' as FilterOp, value: rawVal }]])
    }
  }

  return cartesianAnd(partialDnfs)
}

function cartesianAnd(dnfs: LeafClause[][][]): LeafClause[][] {
  if (dnfs.length === 0) return [[]]
  let result: LeafClause[][] = [[]]
  for (const dnf of dnfs) {
    if (dnf.length === 0) {
      // An empty DNF means an unsatisfiable subexpression; the AND becomes unsatisfiable
      // too. Represent that as an empty outer array (no disjuncts).
      return []
    }
    // Predict the next size to fail loud before allocating millions of arrays.
    const projected = result.length * dnf.length
    if (projected > MAX_DNF_DISJUNCTS) {
      throw new AdvancedFilterComplexityError(projected)
    }
    const next: LeafClause[][] = []
    for (const left of result) {
      for (const right of dnf) {
        next.push([...left, ...right])
      }
    }
    result = next
  }
  return result
}

function clauseKey(c: LeafClause): string {
  return JSON.stringify([c.field, c.op, c.value])
}

/**
 * Lift clauses that appear in every disjunct into a "common" set so the engine
 * can treat them as regular ANDed base filters (preserving the search-tokens
 * optimization for like/ilike clauses) instead of duplicating them across OR
 * groups.
 */
function liftCommonClauses(dnf: LeafClause[][]): { common: LeafClause[]; remaining: LeafClause[][] } {
  if (dnf.length <= 1) return { common: [], remaining: dnf }
  const counts = new Map<string, { clause: LeafClause; count: number }>()
  for (const disjunct of dnf) {
    const seen = new Set<string>()
    for (const c of disjunct) {
      const key = clauseKey(c)
      if (seen.has(key)) continue // count once per disjunct even if duplicated
      seen.add(key)
      const entry = counts.get(key)
      if (entry) entry.count += 1
      else counts.set(key, { clause: c, count: 1 })
    }
  }
  const total = dnf.length
  const commonKeys = new Set<string>()
  const common: LeafClause[] = []
  for (const [key, { clause, count }] of counts) {
    if (count === total) {
      commonKeys.add(key)
      common.push(clause)
    }
  }
  if (common.length === 0) return { common: [], remaining: dnf }
  const remaining = dnf.map((d) => d.filter((c) => !commonKeys.has(clauseKey(c))))
  return { common, remaining }
}

export function normalizeFilters(filters?: QueryOptions['filters']): NormalizedFilter[] {
  if (!filters) return []
  if (Array.isArray(filters)) {
    return filters.map((filter) => {
      if (filter.op === 'not_ilike' && typeof filter.value !== 'string') {
        throw new TypeError('[internal] QueryEngine: text negation requires a string pattern')
      }
      if (filter.op === 'accent_search') {
        return {
          ...filter,
          field: '$accentSearch',
          op: 'accent_search',
          value: validateAccentSearchPredicate(filter.value),
        }
      }
      return { ...filter, field: normalizeField(String(filter.field)), op: validateFilterOp(filter.op) }
    })
  }
  const dnf = compileToDnf(filters)
  if (dnf.length === 0) return []
  if (dnf.length === 1) {
    return dnf[0].map((c) => ({ field: c.field, op: c.op, value: c.value }))
  }
  const { common, remaining } = liftCommonClauses(dnf)
  const out: NormalizedFilter[] = []
  for (const c of common) out.push({ field: c.field, op: c.op, value: c.value })
  // If any residual alternative is empty after lifting `common`, that branch is
  // wholly satisfied whenever `common` holds (evaluating to TRUE), so
  // `common AND (TRUE OR ...)` simplifies to `common` alone (Boolean absorption).
  if (remaining.some((d) => d.length === 0)) return out
  if (remaining.length === 1) {
    for (const c of remaining[0]) out.push({ field: c.field, op: c.op, value: c.value })
    return out
  }
  for (let i = 0; i < remaining.length; i++) {
    for (const c of remaining[i]) {
      out.push({ field: c.field, op: c.op, value: c.value, orGroup: `or_${i}` })
    }
  }
  return out
}

export type ResolvedJoin = {
  alias: string
  table: string
  entityId?: string | null
  fromAlias: string
  fromField: string
  toField: string
  organizationScoped?: false
  type: 'left' | 'inner'
  cardinality?: 'one'
}

export type BaseFilter = NormalizedFilter & { qualified?: string | null }
export type JoinFilter = { alias: string; column: string; op: FilterOp; value?: unknown }

export function resolveJoins(
  baseTable: string,
  joins: QueryJoinEdge[] | null | undefined,
  resolveTable: (entityId: string) => string | null,
): ResolvedJoin[] {
  if (!joins || joins.length === 0) return []
  const resolved: ResolvedJoin[] = []
  const seen = new Set<string>()
  for (const entry of joins) {
    if (!entry || typeof entry !== 'object') continue
    const alias = typeof entry.alias === 'string' ? entry.alias.trim() : ''
    if (!alias) continue
    if (seen.has(alias)) continue
    const table =
      entry.table ??
      (entry.entityId ? resolveTable(String(entry.entityId)) : null)
    if (!table) continue
    const fromField = entry.from?.field?.trim()
    const toField = entry.to?.field?.trim()
    if (!fromField || !toField) continue
    const fromAliasRaw = entry.from?.alias?.trim()
    const fromAlias = fromAliasRaw && fromAliasRaw.length > 0 ? fromAliasRaw : 'base'
    const type: 'left' | 'inner' = entry.type === 'inner' ? 'inner' : 'left'
    resolved.push({
      alias,
      table,
      entityId: entry.entityId ? String(entry.entityId) : null,
      fromAlias,
      fromField,
      toField,
      ...(entry.organizationScoped === false ? { organizationScoped: false } : {}),
      type,
      ...(entry.cardinality === 'one' ? { cardinality: 'one' as const } : {}),
    })
    seen.add(alias)
  }
  return resolved
}

export function buildJoinChain(
  alias: string,
  joinMap: Map<string, ResolvedJoin>,
  baseTable: string,
  visited: Set<string> = new Set(),
): ResolvedJoin[] {
  if (visited.has(alias)) {
    throw new Error(`QueryEngine: circular join reference detected for alias ${alias}`)
  }
  const cfg = joinMap.get(alias)
  if (!cfg) return []
  visited.add(alias)
  if (!cfg.fromAlias || cfg.fromAlias === 'base' || cfg.fromAlias === baseTable) {
    return [cfg]
  }
  const parentChain = buildJoinChain(cfg.fromAlias, joinMap, baseTable, visited)
  if (parentChain.length === 0) return []
  return [...parentChain, cfg]
}

export function partitionFilters(
  baseTable: string,
  filters: NormalizedFilter[],
  joinMap: Map<string, ResolvedJoin>,
): { baseFilters: BaseFilter[]; joinFilters: Map<string, JoinFilter[]>; groupedJoinFilters: Map<string, Map<string, JoinFilter[]>> } {
  const baseFilters: BaseFilter[] = []
  const joinFilters = new Map<string, JoinFilter[]>()
  const groupedJoinFilters = new Map<string, Map<string, JoinFilter[]>>()
  for (const filter of filters) {
    if (filter.op === 'accent_search') {
      baseFilters.push({ ...filter })
      continue
    }
    const field = String(filter.field)
    if (field.startsWith('cf:')) continue
    const parts = field.split('.')
    if (parts.length === 2) {
      const [aliasNameRaw, column] = parts
      const aliasName = aliasNameRaw || ''
      if (joinMap.has(aliasName)) {
        if (filter.orGroup) {
          const group = groupedJoinFilters.get(filter.orGroup) ?? new Map<string, JoinFilter[]>()
          const list = group.get(aliasName) ?? []
          list.push({ alias: aliasName, column, op: filter.op, value: filter.value })
          group.set(aliasName, list)
          groupedJoinFilters.set(filter.orGroup, group)
          continue
        }
        const list = joinFilters.get(aliasName) ?? []
        list.push({ alias: aliasName, column, op: filter.op, value: filter.value })
        joinFilters.set(aliasName, list)
        continue
      }
      if (aliasName === baseTable || aliasName === 'base') {
        baseFilters.push({
          ...filter,
          field: column,
          op: filter.op,
          value: filter.value,
          qualified: `${baseTable}.${column}`,
        })
        continue
      }
    }
    baseFilters.push({ ...filter })
  }
  return { baseFilters, joinFilters, groupedJoinFilters }
}

type ApplyJoinFiltersOptions = {
  db: Kysely<any>
  baseTable: string
  builder: AnyBuilder
  joinMap: Map<string, ResolvedJoin>
  joinFilters: Map<string, JoinFilter[]>
  aliasTables: Map<string, string>
  qualifyBase: (column: string) => string
  applyAliasScope: (builder: AnyBuilder, alias: string, table: string) => Promise<AnyBuilder> | AnyBuilder
  applyFilterOp: (builder: AnyBuilder, column: string, op: FilterOp, value?: unknown) => AnyBuilder
  applyJoinFilterOp?: (builder: AnyBuilder, filter: JoinFilter, qualified: string, join: ResolvedJoin, table: string) => Promise<{ applied: boolean; builder: AnyBuilder }> | { applied: boolean; builder: AnyBuilder }
  columnExists?: (table: string, column: string) => Promise<boolean> | boolean
}

export type JoinChainOptions = Pick<ApplyJoinFiltersOptions, 'db' | 'baseTable' | 'qualifyBase' | 'applyAliasScope'>

function resolveJoinParentRef(cfg: ResolvedJoin, { baseTable, qualifyBase }: Pick<JoinChainOptions, 'baseTable' | 'qualifyBase'>): string {
  return isJoinedToBase(cfg, baseTable) ? qualifyBase(cfg.fromField) : `${cfg.fromAlias}.${cfg.fromField}`
}

function isJoinedToBase(cfg: ResolvedJoin, baseTable: string): boolean {
  return !cfg.fromAlias || cfg.fromAlias === 'base' || cfg.fromAlias === baseTable
}

/**
 * Scoped `FROM` over a join chain. The caller adds the selection. Unless `correlated`
 * is false, the first edge is tied to the current base row.
 */
export async function buildScopedJoinChain(
  chain: ResolvedJoin[],
  options: JoinChainOptions,
  correlated = true,
): Promise<AnyBuilder> {
  const { db, applyAliasScope } = options
  const [first, ...rest] = chain
  let sub: AnyBuilder = db.selectFrom(`${first.table} as ${first.alias}` as any)
  sub = await applyAliasScope(sub, first.alias, first.table)
  if (correlated) {
    sub = sub.whereRef(`${first.alias}.${first.toField}`, '=', resolveJoinParentRef(first, options))
  }
  for (const cfg of rest) {
    const joinFn = cfg.type === 'inner' ? 'innerJoin' : 'leftJoin'
    sub = (sub as any)[joinFn](`${cfg.table} as ${cfg.alias}`, (jb: any) =>
      jb.onRef(`${cfg.alias}.${cfg.toField}`, '=', resolveJoinParentRef(cfg, options)))
    sub = await applyAliasScope(sub, cfg.alias, cfg.table)
  }
  return sub
}

type JoinFilterBuildOptions = Omit<ApplyJoinFiltersOptions, 'builder' | 'joinFilters'>

type BuiltJoinAliasFilter = {
  sub: AnyBuilder
  existsDirective: boolean | null
  parentRef: string
  decorrelated: boolean
}

async function buildJoinAliasSubquery(
  options: JoinFilterBuildOptions,
  alias: string,
  filtersForAlias: JoinFilter[],
  mode: 'correlated' | 'decorrelate-positive',
): Promise<BuiltJoinAliasFilter | null> {
  const {
    baseTable,
    joinMap,
    aliasTables,
    applyFilterOp,
    applyJoinFilterOp,
    columnExists,
  } = options

  const chain = buildJoinChain(alias, joinMap, baseTable)
  if (!chain.length) return null

  let existsDirective: boolean | null = null
  for (const filter of filtersForAlias) {
    if (filter.op === 'exists') {
      if (filter.value === false) existsDirective = false
      else if (existsDirective === null) existsDirective = true
    }
  }

  const first = chain[0]
  const decorrelated = mode === 'decorrelate-positive' && existsDirective !== false && isJoinedToBase(first, baseTable)
  const chainQuery = await buildScopedJoinChain(chain, options, !decorrelated)
  let sub: AnyBuilder = decorrelated
    ? chainQuery.select(`${first.alias}.${first.toField}`)
    : chainQuery.select(sql`1`.as('one'))

  for (const filter of filtersForAlias) {
    if (filter.op === 'exists') continue
    const join = joinMap.get(filter.alias)
    if (!join) continue
    const targetTable = aliasTables.get(filter.alias)
    if (!targetTable) continue
    if (columnExists) {
      const exists = await columnExists(targetTable, filter.column)
      if (!exists) continue
    }
    const qualified = `${filter.alias}.${filter.column}`
    if (applyJoinFilterOp) {
      const result = await applyJoinFilterOp(sub, filter, qualified, join, targetTable)
      if (result && result.applied) {
        sub = result.builder
        continue
      }
      if (result && result.builder) {
        sub = result.builder
      }
    }
    sub = applyFilterOp(sub, qualified, filter.op, filter.value)
  }

  return { sub, existsDirective, parentRef: resolveJoinParentRef(first, options), decorrelated }
}

export async function applyJoinFilters({
  builder,
  joinFilters,
  ...joinOptions
}: ApplyJoinFiltersOptions): Promise<AnyBuilder> {
  let nextBuilder = builder
  for (const [alias, filtersForAlias] of joinFilters.entries()) {
    const built = await buildJoinAliasSubquery(joinOptions, alias, filtersForAlias, 'correlated')
    if (!built) continue
    const capturedSub = built.sub
    if (built.existsDirective === false) {
      nextBuilder = nextBuilder.where((eb: any) => eb.not(eb.exists(capturedSub)))
    } else {
      nextBuilder = nextBuilder.where((eb: any) => eb.exists(capturedSub))
    }
  }
  return nextBuilder
}

export async function buildGroupedJoinFilterPredicates(
  options: Omit<ApplyJoinFiltersOptions, 'builder' | 'joinFilters'> & { groupedJoinFilters: Map<string, Map<string, JoinFilter[]>> },
): Promise<Map<string, RawBuilder<boolean>>> {
  const { groupedJoinFilters, ...joinOptions } = options
  const predicates = new Map<string, RawBuilder<boolean>>()
  for (const [groupId, joinFilters] of groupedJoinFilters) {
    for (const [alias, filters] of joinFilters) {
      if (!buildJoinChain(alias, options.joinMap, options.baseTable).length) {
        throw new TypeError('[internal] QueryEngine: grouped join requires a resolved join chain')
      }
      const table = options.aliasTables.get(alias)
      for (const filter of filters) {
        if (!table || (options.columnExists && !await options.columnExists(table, filter.column))) {
          throw new TypeError('[internal] QueryEngine: grouped join requires a resolved column')
        }
      }
    }
    const aliasPredicates: RawBuilder<boolean>[] = []
    for (const [alias, filtersForAlias] of joinFilters.entries()) {
      const built = await buildJoinAliasSubquery(joinOptions, alias, filtersForAlias, 'decorrelate-positive')
      if (!built) continue
      if (built.existsDirective === false) {
        aliasPredicates.push(sql<boolean>`not exists ${built.sub}`)
      } else if (built.decorrelated) {
        aliasPredicates.push(sql<boolean>`${sql.ref(built.parentRef)} in ${built.sub}`)
      } else {
        aliasPredicates.push(sql<boolean>`exists ${built.sub}`)
      }
    }
    if (aliasPredicates.length === 1) {
      predicates.set(groupId, aliasPredicates[0])
    } else if (aliasPredicates.length > 1) {
      predicates.set(groupId, sql<boolean>`(${sql.join(aliasPredicates, sql` and `)})`)
    }
  }
  return predicates
}
