import { sql, type RawBuilder } from 'kysely'
import { DATE_GRANULARITIES, type DatasetFieldKind, type DateGranularity } from '@open-mercato/shared/modules/reports/dsl'
import type { FilterOp as EngineFilterOp } from '@open-mercato/shared/lib/query/types'
import { UnsupportedFilterError } from '../query-translator'

/**
 * Pure SQL builder for the reports aggregation engine. Produces one Kysely
 * `RawBuilder` from a fully resolved plan: no I/O, no registry lookups, so
 * every option is unit-testable by compiling the statement.
 *
 * Shape (see the spec, "SQL shape"):
 *
 *   WITH src AS (SELECT <dims> d_i, <measure inputs> v_j, <currency> c_j
 *                FROM base b [LEFT JOIN entity_indexes ei] [LEFT JOIN joins]
 *                WHERE <scope> AND <filters> [LIMIT sample]),
 *        grouped AS (SELECT d_i, agg(v_j) m_j, GROUPING(d_i) g_i FROM src GROUP BY [ROLLUP] (d_i)),
 *        filtered AS (SELECT * FROM grouped WHERE <having>),
 *        ranked AS (SELECT *, row_number() OVER (ORDER BY <sort>) rn FROM filtered)
 *   SELECT ... FROM ranked WHERE rn <= limit + 1
 *   [UNION ALL SELECT <other row> FROM ranked WHERE rn > limit]
 *   ORDER BY rn
 *
 * Identifiers only come from ORM metadata / dataset declarations (validated
 * against a safe pattern and quoted by Kysely); every value is a bound
 * parameter.
 */

export type { DateGranularity }
export type AggregateFunction = 'count' | 'count_distinct' | 'sum' | 'avg' | 'min' | 'max'

export const ADDITIVE_FUNCTIONS: ReadonlySet<AggregateFunction> = new Set(['count', 'sum'])

const SAFE_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const NUMERIC_TEXT_PATTERN = '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$'
const DATE_TEXT_PATTERN = '^\\d{4}-\\d{2}-\\d{2}'

export function isSafeIdentifier(value: string): boolean {
  return SAFE_IDENTIFIER.test(value)
}

export function isDateGranularity(value: unknown): value is DateGranularity {
  return typeof value === 'string' && (DATE_GRANULARITIES as readonly string[]).includes(value)
}

export type ResolvedField =
  | { ref: string; kind: DatasetFieldKind; source: 'base'; column: string }
  | { ref: string; kind: DatasetFieldKind; source: 'join'; joinId: string; column: string }
  | { ref: string; kind: DatasetFieldKind; source: 'cf'; cfKey: string; valueKind?: string }
  /** Computed column (bucket / row formula) compiled from the AST; already typed. */
  | { ref: string; kind: DatasetFieldKind; source: 'expr'; expr: RawBuilder<unknown> }
  /** Column of a cross-filter subquery's related table (`r<index>`). */
  | { ref: string; kind: DatasetFieldKind; source: 'rel'; relIndex: number; column: string }

export type PlanJoin = {
  id: string
  table: string
  localColumn: string
  remoteColumn: string
  hasTenant: boolean
  hasOrganization: boolean
  hasDeletedAt: boolean
}

export type PlanFilter = {
  field: ResolvedField
  op: EngineFilterOp
  value?: unknown
  orGroup?: string
}

/** Boolean condition tree (custom filter logic). Leaves are engine-format filters. */
export type PlanCondition =
  | { kind: 'filter'; filter: PlanFilter }
  | { kind: 'and' | 'or'; children: PlanCondition[] }

/** `[NOT] EXISTS` over a one-to-many relation (cross filter). */
export type PlanCrossFilter = {
  index: number
  negate: boolean
  table: string
  localColumn: string
  remoteColumn: string
  hasOrganization: boolean
  hasDeletedAt: boolean
  through?: { table: string; local: string; remote: string; hasTenant: boolean; hasOrganization: boolean; hasDeletedAt: boolean }
  filters: PlanFilter[]
}

/**
 * Defined order of an enum group key (`orderSource`): `value` ranks the group
 * value by its position in `values`; `foreignKey` ranks each group by the
 * earliest position of its rows' fk (`field`) in `ids`. Lists are bound
 * parameters; unknown values rank last.
 */
export type PlanDimensionOrder =
  | { kind: 'value'; values: string[] }
  | { kind: 'foreignKey'; field: ResolvedField; ids: string[] }
export type PlanDimension = { field: ResolvedField; granularity?: DateGranularity; alias: string; order?: PlanDimensionOrder }
export type PlanMeasure = { fn: AggregateFunction; field?: ResolvedField; alias: string }
/**
 * `perRow`: the currency field is a group key, so detail rows are
 * single-currency by construction; only ROLLUP rows (subtotals, grand total)
 * that add several currencies flag the measure as mixed.
 */
export type PlanCurrencyCheck = { measureAlias: string; currency: ResolvedField; perRow?: boolean }
export type PlanHaving = { alias: string; op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'nin' | 'is_null' | 'is_not_null' | 'between'; value?: unknown }
export type PlanSort = { alias: string; dir: 'asc' | 'desc' | 'defined' }

export type AggregatePlan = {
  baseTable: string
  entityType: string
  scope: {
    tenantId: string
    organizationId: string
    hasOrganization: boolean
    hasDeletedAt: boolean
  }
  joins: PlanJoin[]
  usesCustomFields: boolean
  filters: PlanFilter[]
  /** ANDed with `filters`: OR trees from custom filter logic. */
  conditions?: PlanCondition[]
  crossFilters?: PlanCrossFilter[]
  dimensions: PlanDimension[]
  measures: PlanMeasure[]
  currencyChecks: PlanCurrencyCheck[]
  rollup: boolean
  having: PlanHaving[]
  sort: PlanSort[]
  /** Maximum groups returned; the statement fetches `limit + 1` rows. */
  limit: number
  otherBucket: boolean
  timezone: string
  sampleRows?: number
}

/** Column names used in the generated statement. */
export const columnNames = {
  dimension: (index: number) => `d${index}`,
  measureInput: (index: number) => `v${index}`,
  measure: (index: number) => `m${index}`,
  currency: (index: number) => `c${index}`,
  currencyMin: (index: number) => `_ccy${index}`,
  currencyCount: (index: number) => `_ccyn${index}`,
  grouping: (index: number) => `_g${index}`,
  orderInput: (index: number) => `o${index}`,
  orderRank: (index: number) => `_o${index}`,
  rowNumber: '_rn',
  detailRowNumber: '_drn',
  other: '_other',
} as const

/** Sentinel `_rn` of the "Other" row; above any real row number. */
export const OTHER_ROW_NUMBER = 2_147_483_647

function assertIdentifier(value: string, what: string): string {
  if (!isSafeIdentifier(value)) throw new Error(`[internal] unsafe ${what} identifier '${value}'`)
  return value
}

function joinAlias(joinId: string): string {
  return `j_${assertIdentifier(joinId, 'join')}`
}

/** Raw (untyped) SQL expression for a field inside the `src` CTE. */
export function fieldExpression(field: ResolvedField): RawBuilder<unknown> {
  switch (field.source) {
    case 'base':
      return sql.ref(`b.${assertIdentifier(field.column, 'column')}`)
    case 'join':
      return sql.ref(`${joinAlias(field.joinId)}.${assertIdentifier(field.column, 'column')}`)
    case 'cf':
      return sql`coalesce(${sql.ref('ei.doc')} ->> ${`cf:${field.cfKey}`}, ${sql.ref('ei.doc')} ->> ${field.cfKey})`
    case 'expr':
      return sql`(${field.expr})`
    case 'rel':
      return sql.ref(`${relAlias(field.relIndex)}.${assertIdentifier(field.column, 'column')}`)
  }
}

function relAlias(index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new Error(`[internal] invalid cross filter index '${index}'`)
  return `r${index}`
}

/** Numeric view of a field: custom-field text is cast only when it looks numeric (bad data counts as null). */
export function numericExpression(field: ResolvedField): RawBuilder<unknown> {
  const expr = fieldExpression(field)
  if (field.source !== 'cf') return expr
  return sql`(case when ${expr} ~ ${NUMERIC_TEXT_PATTERN} then (${expr})::numeric end)`
}

/** Timestamp view of a field: custom-field text is cast only when it looks like a date. */
export function temporalExpression(field: ResolvedField): RawBuilder<unknown> {
  const expr = fieldExpression(field)
  if (field.source !== 'cf') return expr
  return sql`(case when ${expr} ~ ${DATE_TEXT_PATTERN} then (${expr})::timestamptz end)`
}

/** Boolean view of a field: custom-field text `true` / `t` / `1` / `yes`. */
export function booleanExpression(field: ResolvedField): RawBuilder<unknown> {
  const expr = fieldExpression(field)
  if (field.source !== 'cf') return expr
  return sql`(case when ${expr} is null then null else lower(${expr}) in ('true', 't', '1', 'yes') end)`
}

function isTemporal(field: ResolvedField): boolean {
  if (field.kind === 'date' || field.kind === 'datetime') return true
  return field.source === 'cf' && (field.valueKind === 'date' || field.valueKind === 'datetime')
}

function dimensionExpression(dimension: PlanDimension, timezone: string): RawBuilder<unknown> {
  const expr = fieldExpression(dimension.field)
  if (!dimension.granularity) return expr
  if (!isDateGranularity(dimension.granularity)) throw new Error(`[internal] invalid granularity '${String(dimension.granularity)}'`)
  const unit = dimension.granularity
  let local: RawBuilder<unknown>
  if (dimension.field.source === 'cf') {
    local = sql`(case when ${expr} ~ ${DATE_TEXT_PATTERN} then ((${expr})::timestamptz at time zone ${timezone}) end)`
  } else if (dimension.field.source === 'expr') {
    local = sql`(${expr})::timestamp`
  } else if (dimension.field.kind === 'date') {
    local = sql`(${expr})::timestamp`
  } else {
    local = sql`(${expr} at time zone ${timezone})`
  }
  return sql`to_char(date_trunc(${unit}, ${local}), 'YYYY-MM-DD')`
}

function measureInputExpression(measure: PlanMeasure): RawBuilder<unknown> | null {
  if (!measure.field) return null
  if (measure.fn === 'count') return null
  if (measure.fn === 'count_distinct') return fieldExpression(measure.field)
  if ((measure.fn === 'min' || measure.fn === 'max') && isTemporal(measure.field)) return fieldExpression(measure.field)
  return numericExpression(measure.field)
}

function aggregateExpression(measure: PlanMeasure, input: RawBuilder<unknown> | null): RawBuilder<unknown> {
  switch (measure.fn) {
    case 'count':
      return sql`count(*)`
    case 'count_distinct':
      return input ? sql`count(distinct ${input})` : sql`count(*)`
    case 'sum':
      return input ? sql`coalesce(sum(${input}), 0)` : sql`0`
    case 'avg':
      return input ? sql`avg(${input})` : sql`null`
    case 'min':
      return input ? sql`min(${input})` : sql`null`
    case 'max':
      return input ? sql`max(${input})` : sql`null`
  }
}

function inList(expr: RawBuilder<unknown>, values: unknown[], negate: boolean): RawBuilder<boolean> {
  if (values.length === 0) return negate ? sql<boolean>`true` : sql<boolean>`false`
  const list = sql.join(values.map((value) => sql`${value}`), sql`, `)
  return negate ? sql<boolean>`${expr} not in (${list})` : sql<boolean>`${expr} in (${list})`
}

function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (value === undefined) return []
  return [value]
}

function comparisonOperator(op: 'gt' | 'gte' | 'lt' | 'lte'): RawBuilder<unknown> {
  return sql.raw(op === 'gt' ? '>' : op === 'gte' ? '>=' : op === 'lt' ? '<' : '<=')
}

/** WHERE predicate for one engine-format filter (`Filter` after `*.querying` subscribers). */
export function filterPredicate(filter: PlanFilter): RawBuilder<boolean> {
  const expr = fieldExpression(filter.field)
  const value = filter.value
  switch (filter.op) {
    case 'eq':
      return value === null ? sql<boolean>`${expr} is null` : sql<boolean>`${expr} = ${value}`
    case 'ne':
      // `<>` drops NULL rows, like the QueryEngine's `!=`: an aggregate and its
      // "Show records" list (QueryEngine) must count the same rows.
      return value === null ? sql<boolean>`${expr} is not null` : sql<boolean>`${expr} <> ${value}`
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return sql<boolean>`${expr} ${comparisonOperator(filter.op)} ${value}`
    case 'in':
      return inList(expr, toArray(value), false)
    case 'nin':
      return inList(expr, toArray(value), true)
    case 'like':
      return sql<boolean>`${expr}::text like ${value}`
    case 'ilike':
      return sql<boolean>`${expr}::text ilike ${value}`
    case 'exists':
      return value ? sql<boolean>`${expr} is not null` : sql<boolean>`${expr} is null`
    default:
      throw new UnsupportedFilterError(`Filter op '${filter.op}' is not supported by SQL aggregation`)
  }
}

function andAll(parts: RawBuilder<boolean>[]): RawBuilder<boolean> {
  if (parts.length === 0) return sql<boolean>`true`
  if (parts.length === 1) return parts[0]
  return sql<boolean>`(${sql.join(parts, sql` and `)})`
}

function filtersPredicate(filters: PlanFilter[]): RawBuilder<boolean>[] {
  const out: RawBuilder<boolean>[] = []
  const groups = new Map<string, PlanFilter[]>()
  for (const filter of filters) {
    if (filter.orGroup) {
      const list = groups.get(filter.orGroup) ?? []
      list.push(filter)
      groups.set(filter.orGroup, list)
    } else {
      out.push(filterPredicate(filter))
    }
  }
  if (groups.size > 0) {
    const disjuncts = Array.from(groups.values()).map((group) => andAll(group.map(filterPredicate)))
    out.push(sql<boolean>`(${sql.join(disjuncts, sql` or `)})`)
  }
  return out
}

export function conditionPredicate(condition: PlanCondition): RawBuilder<boolean> {
  if (condition.kind === 'filter') return filterPredicate(condition.filter)
  if (condition.children.length === 0) return condition.kind === 'and' ? sql<boolean>`true` : sql<boolean>`false`
  if (condition.children.length === 1) return conditionPredicate(condition.children[0])
  const glue = condition.kind === 'and' ? sql` and ` : sql` or `
  return sql<boolean>`(${sql.join(condition.children.map(conditionPredicate), glue)})`
}

function crossFilterPredicate(plan: SourcePlan, cross: PlanCrossFilter): RawBuilder<boolean> {
  const alias = relAlias(cross.index)
  const related = sql.table(assertIdentifier(cross.table, 'table'))
  const remote = sql.ref(`${alias}.${assertIdentifier(cross.remoteColumn, 'column')}`)
  const local = sql.ref(`b.${assertIdentifier(cross.localColumn, 'column')}`)
  const where: RawBuilder<boolean>[] = [sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${plan.scope.tenantId}`]
  if (cross.hasOrganization) where.push(sql<boolean>`${sql.ref(`${alias}.organization_id`)} = ${plan.scope.organizationId}`)
  if (cross.hasDeletedAt) where.push(sql<boolean>`${sql.ref(`${alias}.deleted_at`)} is null`)
  let from: RawBuilder<unknown>
  if (cross.through) {
    const linkAlias = `l${cross.index}`
    const link = cross.through
    from = sql`${sql.table(assertIdentifier(link.table, 'table'))} as ${sql.id(linkAlias)} join ${related} as ${sql.id(alias)} on ${remote} = ${sql.ref(`${linkAlias}.${assertIdentifier(link.remote, 'column')}`)}`
    where.unshift(sql<boolean>`${sql.ref(`${linkAlias}.${assertIdentifier(link.local, 'column')}`)} = ${local}`)
    if (link.hasTenant) where.push(sql<boolean>`${sql.ref(`${linkAlias}.tenant_id`)} = ${plan.scope.tenantId}`)
    if (link.hasOrganization) where.push(sql<boolean>`${sql.ref(`${linkAlias}.organization_id`)} = ${plan.scope.organizationId}`)
    if (link.hasDeletedAt) where.push(sql<boolean>`${sql.ref(`${linkAlias}.deleted_at`)} is null`)
  } else {
    from = sql`${related} as ${sql.id(alias)}`
    where.unshift(sql<boolean>`${remote} = ${local}`)
  }
  for (const filter of cross.filters) where.push(filterPredicate(filter))
  const exists = sql<boolean>`exists (select 1 from ${from} where ${sql.join(where, sql` and `)})`
  return cross.negate ? sql<boolean>`not ${exists}` : exists
}

/** Everything the FROM / WHERE of a statement needs (aggregate and detail share it). */
export type SourcePlan = Pick<AggregatePlan, 'baseTable' | 'entityType' | 'scope' | 'joins' | 'usesCustomFields' | 'filters' | 'conditions' | 'crossFilters'>

function whereClause(plan: SourcePlan): RawBuilder<boolean> {
  return andAll([
    ...scopePredicates(plan),
    ...filtersPredicate(plan.filters),
    ...(plan.conditions ?? []).map(conditionPredicate),
    ...(plan.crossFilters ?? []).map((cross) => crossFilterPredicate(plan, cross)),
  ])
}

function fromClause(plan: SourcePlan): RawBuilder<unknown> {
  const joins: RawBuilder<unknown>[] = []
  if (plan.usesCustomFields) joins.push(indexDocJoin(plan))
  for (const join of plan.joins) joins.push(joinClause(plan, join))
  const joinSql = joins.length ? sql` ${sql.join(joins, sql` `)}` : sql``
  return sql`${sql.table(assertIdentifier(plan.baseTable, 'table'))} as ${sql.id('b')}${joinSql}`
}

function scopePredicates(plan: SourcePlan): RawBuilder<boolean>[] {
  const out: RawBuilder<boolean>[] = [sql<boolean>`${sql.ref('b.tenant_id')} = ${plan.scope.tenantId}`]
  if (plan.scope.hasOrganization) out.push(sql<boolean>`${sql.ref('b.organization_id')} = ${plan.scope.organizationId}`)
  if (plan.scope.hasDeletedAt) out.push(sql<boolean>`${sql.ref('b.deleted_at')} is null`)
  return out
}

function joinClause(plan: SourcePlan, join: PlanJoin): RawBuilder<unknown> {
  const alias = joinAlias(join.id)
  const conditions: RawBuilder<boolean>[] = [
    sql<boolean>`${sql.ref(`${alias}.${assertIdentifier(join.remoteColumn, 'column')}`)} = ${sql.ref(`b.${assertIdentifier(join.localColumn, 'column')}`)}`,
  ]
  if (!join.hasTenant) throw new Error(`[internal] joined table '${join.table}' has no tenant_id column`)
  conditions.push(sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${plan.scope.tenantId}`)
  if (join.hasOrganization) conditions.push(sql<boolean>`${sql.ref(`${alias}.organization_id`)} = ${plan.scope.organizationId}`)
  if (join.hasDeletedAt) conditions.push(sql<boolean>`${sql.ref(`${alias}.deleted_at`)} is null`)
  return sql`left join ${sql.table(assertIdentifier(join.table, 'table'))} as ${sql.id(alias)} on ${sql.join(conditions, sql` and `)}`
}

function indexDocJoin(plan: SourcePlan): RawBuilder<unknown> {
  const conditions: RawBuilder<boolean>[] = [
    sql<boolean>`${sql.ref('ei.entity_type')} = ${plan.entityType}`,
    sql<boolean>`${sql.ref('ei.entity_id')} = (${sql.ref('b.id')})::text`,
    sql<boolean>`${sql.ref('ei.tenant_id')} = ${plan.scope.tenantId}`,
    sql<boolean>`${sql.ref('ei.deleted_at')} is null`,
  ]
  if (plan.scope.hasOrganization) {
    conditions.push(sql<boolean>`${sql.ref('ei.organization_id')} = ${sql.ref('b.organization_id')}`)
  }
  return sql`left join ${sql.table('entity_indexes')} as ${sql.id('ei')} on ${sql.join(conditions, sql` and `)}`
}

function sourceCte(plan: AggregatePlan): RawBuilder<unknown> {
  const projection: RawBuilder<unknown>[] = []
  plan.dimensions.forEach((dimension, index) => {
    projection.push(sql`${dimensionExpression(dimension, plan.timezone)} as ${sql.id(columnNames.dimension(index))}`)
  })
  plan.measures.forEach((measure, index) => {
    const input = measureInputExpression(measure)
    if (input) projection.push(sql`${input} as ${sql.id(columnNames.measureInput(index))}`)
  })
  plan.currencyChecks.forEach((check, index) => {
    projection.push(sql`${fieldExpression(check.currency)} as ${sql.id(columnNames.currency(index))}`)
  })
  plan.dimensions.forEach((dimension, index) => {
    if (dimension.order?.kind === 'foreignKey') {
      projection.push(sql`${fieldExpression(dimension.order.field)} as ${sql.id(columnNames.orderInput(index))}`)
    }
  })
  if (projection.length === 0) projection.push(sql`1 as ${sql.id('_one')}`)
  const sample = typeof plan.sampleRows === 'number' && plan.sampleRows > 0 ? sql` limit ${Math.floor(plan.sampleRows)}` : sql``
  return sql`select ${sql.join(projection, sql`, `)} from ${fromClause(plan)} where ${whereClause(plan)}${sample}`
}

function groupedCte(plan: AggregatePlan): RawBuilder<unknown> {
  const select: RawBuilder<unknown>[] = []
  const dimRefs = plan.dimensions.map((_, index) => sql.ref(columnNames.dimension(index)))
  dimRefs.forEach((ref, index) => select.push(sql`${ref} as ${sql.id(columnNames.dimension(index))}`))
  plan.measures.forEach((measure, index) => {
    const input = measureInputExpression(measure) ? sql.ref(columnNames.measureInput(index)) : null
    select.push(sql`${aggregateExpression(measure, input)} as ${sql.id(columnNames.measure(index))}`)
  })
  plan.currencyChecks.forEach((_, index) => {
    const ref = sql.ref(columnNames.currency(index))
    select.push(sql`min(${ref}) as ${sql.id(columnNames.currencyMin(index))}`)
    // 0 / 1 / 2 (no currency, one, several): only "more than one" is read. min/max
    // instead of count(distinct): a DISTINCT aggregate forces a sort of every source
    // row and rules out hash and parallel aggregation (5M lines: 2.3 s vs < 1 s).
    select.push(sql`(case when min(${ref}) is null then 0 when min(${ref}) <> max(${ref}) then 2 else 1 end) as ${sql.id(columnNames.currencyCount(index))}`)
  })
  dimRefs.forEach((ref, index) => {
    const grouping = plan.rollup ? sql`grouping(${ref})` : sql`0`
    select.push(sql`${grouping} as ${sql.id(columnNames.grouping(index))}`)
  })
  plan.dimensions.forEach((dimension, index) => {
    const rank = orderRankExpression(dimension, index)
    if (rank) select.push(sql`${rank} as ${sql.id(columnNames.orderRank(index))}`)
  })
  let groupBy: RawBuilder<unknown> = sql``
  if (dimRefs.length > 0) {
    const list = sql.join(dimRefs, sql`, `)
    groupBy = plan.rollup ? sql` group by rollup (${list})` : sql` group by ${list}`
  }
  return sql`select ${sql.join(select, sql`, `)} from ${sql.ref('src')}${groupBy}`
}

/** Map an output alias (dimension or measure) to its generated column. */
export function aliasColumn(plan: AggregatePlan, alias: string): string | null {
  const dim = plan.dimensions.findIndex((d) => d.alias === alias)
  if (dim >= 0) return columnNames.dimension(dim)
  const measure = plan.measures.findIndex((m) => m.alias === alias)
  if (measure >= 0) return columnNames.measure(measure)
  return null
}

function havingPredicate(plan: AggregatePlan, having: PlanHaving): RawBuilder<boolean> {
  const column = aliasColumn(plan, having.alias)
  if (!column) throw new UnsupportedFilterError(`HAVING references unknown alias '${having.alias}'`)
  const ref = sql.ref(column)
  switch (having.op) {
    case 'eq':
      return having.value === null ? sql<boolean>`${ref} is null` : sql<boolean>`${ref} = ${having.value}`
    case 'ne':
      return having.value === null ? sql<boolean>`${ref} is not null` : sql<boolean>`${ref} <> ${having.value}`
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return sql<boolean>`${ref} ${comparisonOperator(having.op)} ${having.value}`
    case 'in':
      return inList(ref, toArray(having.value), false)
    case 'nin':
      return inList(ref, toArray(having.value), true)
    case 'is_null':
      return sql<boolean>`${ref} is null`
    case 'is_not_null':
      return sql<boolean>`${ref} is not null`
    case 'between': {
      const range = having.value as { from?: unknown; to?: unknown } | null
      if (!range || range.from === undefined || range.to === undefined) {
        throw new UnsupportedFilterError(`'between' requires { from, to }`)
      }
      return sql<boolean>`${ref} between ${range.from} and ${range.to}`
    }
  }
}

function direction(dir: 'asc' | 'desc' | 'defined'): RawBuilder<unknown> {
  return sql.raw(dir === 'desc' ? 'desc nulls last' : 'asc nulls last')
}

/** Defined order of a group key: its rank (values outside the order last), then the value. */
function definedOrderTerms(index: number): RawBuilder<unknown>[] {
  return [
    sql`${sql.ref(columnNames.orderRank(index))} asc nulls last`,
    sql`${sql.ref(columnNames.dimension(index))} asc nulls last`,
  ]
}

/**
 * ORDER BY of the ranked groups. Explicit sorts come first (`defined` sorts
 * an ordered group key by its rank); the remaining group keys follow in
 * their defined order when they have one, else ascending.
 */
function orderTerms(plan: AggregatePlan): RawBuilder<unknown>[] {
  const terms: RawBuilder<unknown>[] = []
  if (plan.rollup) {
    plan.dimensions.forEach((dimension, index) => {
      const userSort = plan.sort.find((s) => s.alias === dimension.alias)
      terms.push(sql`${sql.ref(columnNames.grouping(index))} asc`)
      if (dimension.order && (!userSort || userSort.dir === 'defined')) terms.push(...definedOrderTerms(index))
      else terms.push(sql`${sql.ref(columnNames.dimension(index))} ${direction(userSort?.dir ?? 'asc')}`)
    })
    return terms
  }
  const used = new Set<string>()
  for (const entry of plan.sort) {
    const column = aliasColumn(plan, entry.alias)
    if (!column || used.has(column)) continue
    used.add(column)
    const dimensionIndex = plan.dimensions.findIndex((dimension) => dimension.alias === entry.alias)
    if (entry.dir === 'defined' && dimensionIndex >= 0 && plan.dimensions[dimensionIndex].order) {
      terms.push(...definedOrderTerms(dimensionIndex))
      continue
    }
    terms.push(sql`${sql.ref(column)} ${direction(entry.dir)}`)
  }
  plan.dimensions.forEach((dimension, index) => {
    const column = columnNames.dimension(index)
    if (used.has(column)) return
    if (dimension.order) terms.push(...definedOrderTerms(index))
    else terms.push(sql`${sql.ref(column)} asc nulls last`)
  })
  if (terms.length === 0) terms.push(sql`1`)
  return terms
}

/** `_o<i>` rank of an ordered group key inside the `grouped` CTE. */
function orderRankExpression(dimension: PlanDimension, index: number): RawBuilder<unknown> | null {
  const order = dimension.order
  if (!order) return null
  if (order.kind === 'value') {
    return sql`array_position(${order.values}::text[], (${sql.ref(columnNames.dimension(index))})::text)`
  }
  return sql`min(array_position(${order.ids}::text[], (${sql.ref(columnNames.orderInput(index))})::text))`
}

function outputColumns(plan: AggregatePlan): string[] {
  const columns: string[] = []
  plan.dimensions.forEach((_, index) => columns.push(columnNames.dimension(index)))
  plan.measures.forEach((_, index) => columns.push(columnNames.measure(index)))
  plan.currencyChecks.forEach((_, index) => {
    columns.push(columnNames.currencyMin(index))
    columns.push(columnNames.currencyCount(index))
  })
  plan.dimensions.forEach((_, index) => columns.push(columnNames.grouping(index)))
  plan.dimensions.forEach((dimension, index) => {
    if (dimension.order) columns.push(columnNames.orderRank(index))
  })
  return columns
}

/** "Other" is computed for top-N without ROLLUP only; additive measures sum, the rest stay null. */
export function planHasOtherRow(plan: AggregatePlan): boolean {
  return plan.otherBucket && !plan.rollup && plan.dimensions.length > 0
}

function otherSelect(plan: AggregatePlan): RawBuilder<unknown> {
  const select: RawBuilder<unknown>[] = []
  plan.dimensions.forEach((_, index) => select.push(sql`null as ${sql.id(columnNames.dimension(index))}`))
  plan.measures.forEach((measure, index) => {
    const column = sql.ref(columnNames.measure(index))
    const value = ADDITIVE_FUNCTIONS.has(measure.fn) ? sql`sum(${column})` : sql`null`
    select.push(sql`${value} as ${sql.id(columnNames.measure(index))}`)
  })
  plan.currencyChecks.forEach((_, index) => {
    select.push(sql`min(${sql.ref(columnNames.currencyMin(index))}) as ${sql.id(columnNames.currencyMin(index))}`)
    select.push(sql`max(${sql.ref(columnNames.currencyCount(index))}) as ${sql.id(columnNames.currencyCount(index))}`)
  })
  plan.dimensions.forEach((_, index) => select.push(sql`0 as ${sql.id(columnNames.grouping(index))}`))
  plan.dimensions.forEach((dimension, index) => {
    if (dimension.order) select.push(sql`null::int as ${sql.id(columnNames.orderRank(index))}`)
  })
  select.push(sql`${OTHER_ROW_NUMBER}::bigint as ${sql.id(columnNames.rowNumber)}`)
  select.push(sql`true as ${sql.id(columnNames.other)}`)
  return sql`select ${sql.join(select, sql`, `)} from ${sql.ref('ranked')} where ${sql.ref(columnNames.rowNumber)} > ${plan.limit} having count(*) > 0`
}

function groupingSum(plan: AggregatePlan, alias?: string): RawBuilder<unknown> {
  const refs = plan.dimensions.map((_, index) => sql.ref(alias ? `${alias}.${columnNames.grouping(index)}` : columnNames.grouping(index)))
  return sql`(${sql.join(refs, sql` + `)})`
}

/**
 * Row filter of the main select. Without ROLLUP: the first `limit + 1` rows
 * (the extra row flags truncation). With ROLLUP the limit counts detail
 * groups only (`_drn`): subtotals of the kept groups and the grand total are
 * always returned.
 */
function keptRowsPredicate(plan: AggregatePlan): RawBuilder<boolean> {
  if (!plan.rollup || plan.dimensions.length === 0) {
    return sql<boolean>`${sql.ref(columnNames.rowNumber)} <= ${plan.limit + 1}`
  }
  const rowGrouping = groupingSum(plan, 'r')
  const keptDetailSamePrefix = plan.dimensions.map((_, index) => {
    const dimension = columnNames.dimension(index)
    return sql<boolean>`(${sql.ref(`r.${columnNames.grouping(index)}`)} = 1 or ${sql.ref(`k.${dimension}`)} is not distinct from ${sql.ref(`r.${dimension}`)})`
  })
  const keptDetail = sql<boolean>`exists (select 1 from ${sql.ref('ranked')} as ${sql.id('k')} where ${groupingSum(plan, 'k')} = 0 and ${sql.ref(`k.${columnNames.detailRowNumber}`)} <= ${plan.limit} and ${sql.join(keptDetailSamePrefix, sql` and `)})`
  return sql<boolean>`((${rowGrouping} = 0 and ${sql.ref(`r.${columnNames.detailRowNumber}`)} <= ${plan.limit + 1}) or ${rowGrouping} = ${plan.dimensions.length} or (${rowGrouping} > 0 and ${keptDetail}))`
}

/** Build the aggregate statement for a resolved plan. */
export function buildAggregateStatement(plan: AggregatePlan): RawBuilder<Record<string, unknown>> {
  if (!plan.scope.tenantId) throw new Error('[internal] aggregate plan without tenant scope')
  if (plan.scope.hasOrganization && !plan.scope.organizationId) throw new Error('[internal] aggregate plan without organization scope')
  if (!Number.isInteger(plan.limit) || plan.limit < 1) throw new Error('[internal] aggregate plan limit must be a positive integer')
  const havingSql = plan.having.length
    ? sql` where ${andAll(plan.having.map((h) => havingPredicate(plan, h)))}`
    : sql``
  const rollupLimit = plan.rollup && plan.dimensions.length > 0
  const columns = outputColumns(plan).map((column) => sql.ref(rollupLimit ? `r.${column}` : column))
  const rowNumber = sql.ref(rollupLimit ? `r.${columnNames.rowNumber}` : columnNames.rowNumber)
  const from = rollupLimit ? sql`${sql.ref('ranked')} as ${sql.id('r')}` : sql.ref('ranked')
  const mainSelect = sql`select ${sql.join([...columns, rowNumber], sql`, `)}, false as ${sql.id(columnNames.other)} from ${from} where ${keptRowsPredicate(plan)}`
  const body = planHasOtherRow(plan)
    ? sql`${mainSelect} union all ${otherSelect(plan)}`
    : mainSelect
  const terms = sql.join(orderTerms(plan), sql`, `)
  const detailRank = rollupLimit
    ? sql`, row_number() over (partition by ${groupingSum(plan)} = 0 order by ${terms}) as ${sql.id(columnNames.detailRowNumber)}`
    : sql``
  return sql<Record<string, unknown>>`with ${sql.id('src')} as (${sourceCte(plan)}), ${sql.id('grouped')} as (${groupedCte(plan)}), ${sql.id('filtered')} as (select * from ${sql.ref('grouped')}${havingSql}), ${sql.id('ranked')} as (select *, row_number() over (order by ${terms}) as ${sql.id(columnNames.rowNumber)}${detailRank} from ${sql.ref('filtered')}) ${body} order by ${sql.ref(columnNames.rowNumber)}`
}

/** `EXPLAIN (FORMAT JSON)` wrapper over the same statement (cost guard, spec 3). */
export function buildExplainStatement(plan: AggregatePlan): RawBuilder<Record<string, unknown>> {
  return sql<Record<string, unknown>>`explain (format json) ${buildAggregateStatement(plan)}`
}

// ---------------------------------------------------------------------------
// Detail (flat list) statement
// ---------------------------------------------------------------------------

/**
 * Flat lists that use authoring features (filter logic with OR, joins,
 * cross filters, buckets, formulas) page through SQL: the statement returns
 * row ids in report order plus the computed / joined columns; base fields
 * are read afterwards through the QueryEngine (decryption, enrichers).
 */
export type DetailPlan = SourcePlan & {
  /** Computed / joined output columns (`c<i>`), keyed back by `alias`. */
  columns: { alias: string; field: ResolvedField }[]
  sort: { field: ResolvedField; dir: 'asc' | 'desc' }[]
  limit: number
  offset: number
  /** Grouped Details: only rows of these group-key tuples, ordered by tuple position. */
  groups?: DetailGroupRestriction
}

/**
 * The group-key tuples a grouped aggregate returned. `dimensions` are the
 * aggregate's group keys (same bucket SQL); `tuples[i][k]` is the value of
 * key `k` in group `i`, as the aggregate returned it (NULL for a blank group).
 */
export type DetailGroupRestriction = {
  dimensions: PlanDimension[]
  tuples: unknown[][]
  timezone: string
}

export const detailColumnName = (index: number) => `c${index}`
export const DETAIL_ID_COLUMN = '_id'
/** 1-based position of a detail row's group in `groups.tuples`. */
export const DETAIL_GROUP_COLUMN = '_gi'

type GroupKeyCompare = 'text' | 'date' | 'timestamptz'

/** How a group key is compared: bucket labels and plain values as text, raw dates and datetimes as such. */
function groupKeyCompare(dimension: PlanDimension): GroupKeyCompare {
  if (dimension.granularity || dimension.field.source === 'cf') return 'text'
  if (dimension.field.kind === 'date') return 'date'
  if (dimension.field.kind === 'datetime') return 'timestamptz'
  return 'text'
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * A group-key value as the bound parameter it is compared with. Values come
 * back from the aggregate as the driver read them: `date` columns are local
 * midnight `Date`s, timestamps are instants, numerics are numbers or exact
 * decimal strings, booleans are booleans.
 */
export function groupKeyParameter(value: unknown, compare: GroupKeyCompare): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    if (compare === 'date') return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`
    return value.toISOString()
  }
  if (compare === 'date' && typeof value === 'string') return value.slice(0, 10)
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function groupKeyExpression(dimension: PlanDimension, timezone: string, compare: GroupKeyCompare): RawBuilder<unknown> {
  const expr = dimensionExpression(dimension, timezone)
  if (compare === 'date') return sql`(${expr})::date`
  if (compare === 'timestamptz') return sql`date_trunc('milliseconds', (${expr})::timestamptz)`
  return sql`(${expr})::text`
}

function groupKeyArrayType(compare: GroupKeyCompare): RawBuilder<unknown> {
  return sql.raw(compare === 'date' ? 'date[]' : compare === 'timestamptz' ? 'timestamptz[]' : 'text[]')
}

/**
 * `inner join unnest($1::text[], …) with ordinality as g(k0, …, _gi)`: one
 * bound array per group key (never one parameter per value, so the group cap
 * cannot reach the parameter limit), matched with `IS NOT DISTINCT FROM` so
 * blank (NULL) groups get their rows too.
 */
function groupJoinClause(groups: DetailGroupRestriction): RawBuilder<unknown> {
  if (!groups.dimensions.length) throw new Error('[internal] detail group restriction without group keys')
  const compares = groups.dimensions.map(groupKeyCompare)
  const arrays = groups.dimensions.map((_, index) => {
    const values = groups.tuples.map((tuple) => groupKeyParameter(tuple[index], compares[index]))
    return sql`${values}::${groupKeyArrayType(compares[index])}`
  })
  const keyNames = groups.dimensions.map((_, index) => sql.id(`k${index}`))
  const matches = groups.dimensions.map((dimension, index) =>
    sql<boolean>`${groupKeyExpression(dimension, groups.timezone, compares[index])} is not distinct from ${sql.ref(`g.k${index}`)}`,
  )
  return sql`inner join unnest(${sql.join(arrays, sql`, `)}) with ordinality as ${sql.id('g')}(${sql.join([...keyNames, sql.id(DETAIL_GROUP_COLUMN)], sql`, `)}) on ${sql.join(matches, sql` and `)}`
}

export function buildDetailStatement(plan: DetailPlan): RawBuilder<Record<string, unknown>> {
  if (!plan.scope.tenantId) throw new Error('[internal] detail plan without tenant scope')
  if (plan.scope.hasOrganization && !plan.scope.organizationId) throw new Error('[internal] detail plan without organization scope')
  if (!Number.isInteger(plan.limit) || plan.limit < 1) throw new Error('[internal] detail plan limit must be a positive integer')
  const projection: RawBuilder<unknown>[] = [sql`${sql.ref('b.id')} as ${sql.id(DETAIL_ID_COLUMN)}`]
  plan.columns.forEach((column, index) => projection.push(sql`${fieldExpression(column.field)} as ${sql.id(detailColumnName(index))}`))
  const order: RawBuilder<unknown>[] = []
  let groupJoin: RawBuilder<unknown> = sql``
  if (plan.groups) {
    projection.push(sql`${sql.ref(`g.${DETAIL_GROUP_COLUMN}`)} as ${sql.id(DETAIL_GROUP_COLUMN)}`)
    order.push(sql`${sql.ref(`g.${DETAIL_GROUP_COLUMN}`)} asc`)
    groupJoin = sql` ${groupJoinClause(plan.groups)}`
  }
  order.push(...plan.sort.map((entry) => sql`${fieldExpression(entry.field)} ${direction(entry.dir)}`))
  order.push(sql`${sql.ref('b.id')} asc`)
  const offset = Math.max(0, Math.floor(plan.offset))
  return sql<Record<string, unknown>>`select ${sql.join(projection, sql`, `)} from ${fromClause(plan)}${groupJoin} where ${whereClause(plan)} order by ${sql.join(order, sql`, `)} limit ${plan.limit} offset ${offset}`
}

export function buildDetailCountStatement(plan: SourcePlan): RawBuilder<Record<string, unknown>> {
  if (!plan.scope.tenantId) throw new Error('[internal] detail plan without tenant scope')
  return sql<Record<string, unknown>>`select count(*) as ${sql.id('n')} from ${fromClause(plan)} where ${whereClause(plan)}`
}
