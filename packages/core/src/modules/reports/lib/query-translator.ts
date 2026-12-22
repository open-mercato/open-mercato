import type {
  Dataset,
  FilterExpr,
  ReportDefinition,
  Sort as DslSort,
} from '@open-mercato/shared/modules/reports/dsl'
import { SortDir, type Filter, type QueryOptions, type Sort } from '@open-mercato/shared/lib/query/types'
import { buildIlikeTerm } from '@open-mercato/shared/lib/db/buildIlikeTerm'

export type TranslateContext = {
  tenantId: string
  organizationId: string
  /** Resolved + bound filters (parameters already substituted). */
  filters?: FilterExpr[]
  /** Optional max rows to read. Falls back to definition.limit, then 100. */
  pageSize?: number
  /** Optional starting page. Default 1. */
  page?: number
  /**
   * Running user identity forwarded to the QueryEngine as UMES `extensions`
   * so row-level RBAC (sync `*.querying` subscribers + query enrichers)
   * applies to report reads.
   */
  rbac?: {
    userId?: string
    userFeatures?: readonly string[]
    /** DI resolver handed to `*.querying` subscribers (e.g. a row scope that reads memberships). */
    resolve?: <T = unknown>(name: string) => T
  }
}

const SUPPORTED_OPS: Record<string, Filter['op']> = {
  eq: 'eq',
  ne: 'ne',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  in: 'in',
  nin: 'nin',
  contains: 'ilike',
  starts_with: 'ilike',
  ends_with: 'ilike',
  is_null: 'exists',
  is_not_null: 'exists',
  between: 'gte',
}

export class UnsupportedFilterError extends Error {
  code = 'REPORT_FILTER_UNSUPPORTED' as const
  constructor(message: string) {
    super(message)
  }
}

function flattenFilters(filters: FilterExpr[] | undefined): FilterExpr[] {
  if (!filters?.length) return []
  const out: FilterExpr[] = []
  for (const f of filters) {
    if (f.kind === 'group') {
      if (f.op === 'and') out.push(...flattenFilters(f.children))
      else out.push(f)
    } else {
      out.push(f)
    }
  }
  return out
}

function translateFilter(filter: FilterExpr): Filter[] {
  if (filter.kind === 'group') {
    throw new UnsupportedFilterError(
      'OR filter groups are not supported by the flat_list translator yet — split into separate reports or use Phase 2 aggregator',
    )
  }
  if (filter.kind === 'parameter') {
    throw new UnsupportedFilterError(
      `Unresolved parameter '${filter.parameter}' for field '${filter.field}' — bindFiltersToParameters must run before translation`,
    )
  }
  if (filter.kind === 'date_range' || filter.kind === 'relative_date') {
    throw new UnsupportedFilterError(
      `Unresolved ${filter.kind} filter on '${filter.field}' — bindFiltersToParameters must run before translation`,
    )
  }
  const op = SUPPORTED_OPS[filter.op]
  if (!op) throw new UnsupportedFilterError(`Unsupported filter op '${filter.op}'`)
  switch (filter.op) {
    case 'contains':
      // `%` and `_` typed by the user match themselves, not any text.
      return [{ field: filter.field, op: 'ilike', value: buildIlikeTerm(String(filter.value ?? ''), 'contains') }]
    case 'starts_with':
      return [{ field: filter.field, op: 'ilike', value: buildIlikeTerm(String(filter.value ?? ''), 'startsWith') }]
    case 'ends_with':
      return [{ field: filter.field, op: 'ilike', value: buildIlikeTerm(String(filter.value ?? ''), 'endsWith') }]
    case 'is_null':
      return [{ field: filter.field, op: 'exists', value: false }]
    case 'is_not_null':
      return [{ field: filter.field, op: 'exists', value: true }]
    case 'between': {
      const value = filter.value as { from?: unknown; to?: unknown }
      if (!value || value.from === undefined || value.to === undefined) {
        throw new UnsupportedFilterError(`'between' requires { from, to }`)
      }
      return [
        { field: filter.field, op: 'gte', value: value.from },
        { field: filter.field, op: 'lte', value: value.to },
      ]
    }
    default:
      return [{ field: filter.field, op, value: filter.value }]
  }
}

/**
 * Translate bound DSL filters into engine `Filter[]` (AND semantics; OR
 * groups are rejected). Shared by the flat-list translator and the SQL
 * aggregation builder.
 */
export function translateFilterExprs(filters: FilterExpr[] | undefined): Filter[] {
  const out: Filter[] = []
  for (const f of flattenFilters(filters)) out.push(...translateFilter(f))
  return out
}

/** Engine-format condition tree (custom filter logic). */
export type FilterCondition =
  | { kind: 'filter'; filter: Filter }
  | { kind: 'and' | 'or'; children: FilterCondition[] }

/**
 * Split bound filters into AND-able leaves (engine `Filter[]`, which pass
 * through `*.querying` subscribers like any list read) and OR trees (custom
 * filter logic), which the SQL builder compiles as condition trees.
 */
export function splitFilterExprs(filters: FilterExpr[] | undefined): { flat: FilterExpr[]; trees: FilterExpr[] } {
  const flat: FilterExpr[] = []
  const trees: FilterExpr[] = []
  for (const filter of flattenFilters(filters)) {
    if (filter.kind === 'group') trees.push(filter)
    else flat.push(filter)
  }
  return { flat, trees }
}

export function translateFilterTree(filter: FilterExpr): FilterCondition {
  if (filter.kind === 'group') {
    return { kind: filter.op, children: filter.children.map(translateFilterTree) }
  }
  const leaves = translateFilter(filter)
  if (leaves.length === 1) return { kind: 'filter', filter: leaves[0] }
  return { kind: 'and', children: leaves.map((leaf) => ({ kind: 'filter' as const, filter: leaf })) }
}

function translateSort(sort: DslSort[] | undefined): Sort[] | undefined {
  if (!sort?.length) return undefined
  return sort.map((s) => ({
    field: s.field,
    dir: s.dir === 'desc' ? SortDir.Desc : SortDir.Asc,
  }))
}

/**
 * Translate a `flat_list` report definition into a QueryOptions payload the
 * platform's QueryEngine understands.
 *
 * Tenant + organization scopes are mandatory; this function refuses to emit a
 * QueryOptions without them so we cannot accidentally bypass tenant isolation.
 *
 * Filters must be **bound** beforehand via `bindFiltersToParameters` — any
 * `parameter` or `date_range` node still present is an authoring error and
 * raises `UnsupportedFilterError`.
 */
export function translateFlatList(
  definition: ReportDefinition,
  dataset: Dataset,
  ctx: TranslateContext,
): QueryOptions {
  if (definition.type !== 'flat_list') {
    throw new Error(`translateFlatList only supports flat_list definitions (got '${definition.type}')`)
  }
  if (!ctx.tenantId) throw new Error('translateFlatList: tenantId is required')
  if (!ctx.organizationId) throw new Error('translateFlatList: organizationId is required')

  const datasetFieldKeys = new Set(dataset.fields.map((f) => f.key))
  for (const field of definition.fields) {
    if (!datasetFieldKeys.has(field)) {
      throw new Error(`translateFlatList: field '${field}' is not declared in dataset '${dataset.id}'`)
    }
  }
  const filters = translateFilterExprs(ctx.filters ?? definition.filters)

  const sort = translateSort(definition.sort) ?? translateSort(dataset.defaultSort)
  const pageSize = Math.min(
    Math.max(1, ctx.pageSize ?? definition.limit ?? dataset.defaultPageSize ?? 100),
    100,
  )

  return {
    fields: definition.fields,
    filters,
    sort,
    page: { page: ctx.page ?? 1, pageSize },
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    includeCustomFields: hasCustomFieldFields(definition.fields),
    ...(ctx.rbac && (ctx.rbac.userId || ctx.rbac.userFeatures)
      ? {
          extensions: {
            ...(ctx.rbac.userId ? { userId: ctx.rbac.userId } : {}),
            ...(ctx.rbac.userFeatures ? { userFeatures: [...ctx.rbac.userFeatures] } : {}),
            ...(ctx.rbac.resolve ? { resolve: ctx.rbac.resolve } : {}),
          },
        }
      : {}),
  }
}

function hasCustomFieldFields(fields: string[]): boolean | string[] {
  const cfKeys = fields.filter((f) => f.startsWith('cf:'))
  if (cfKeys.length === fields.length) return true
  if (cfKeys.length === 0) return false
  return cfKeys.map((k) => k.replace(/^cf:/, ''))
}
