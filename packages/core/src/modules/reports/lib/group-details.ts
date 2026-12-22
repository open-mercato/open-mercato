import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { Dataset, FilterExpr, ReportColumnDescriptor, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { computedFieldsOf, describeRef, findFormula, isComputedRef } from './authoring'
import { readDeferredJoinColumns } from './deferred-join-columns'
import { loadDataset } from './datasets-registry'
import { hiddenDetailFields, isFieldVisible, withoutDetailFields } from './field-redact'
import { rowFormulaCurrency } from './formula-currency'
import { KEYSET_TIEBREAKER } from './keyset'
import { runGroupDetail, type AggregateDeps, type AggregateDimension, type ResolvedCrossFilter } from './sql/aggregate'

/**
 * Grouped Details (spec 2026-12-11 #8): the record rows behind each group a
 * grouped report returned, shown under the group ("Show details") and
 * exported with it. One SQL statement reads the row ids (plus computed and
 * joined columns) of the returned group-key tuples; base and encrypted
 * fields are read through the QueryEngine by id, which decrypts and applies
 * row-level RBAC like a flat list.
 */

/** Row key carrying the index (in the result `rows`) of a detail row's group. */
export const DETAIL_GROUP_KEY = '_group'

export type GroupDetails = {
  /** Detail field values, `id` (record id, for record links) and `_group` (index into the result rows). */
  rows: Record<string, unknown>[]
  /** More detail rows exist than `cap`. */
  truncated: boolean
  cap: number
  /** Details columns shown, in order (hidden fields left out). */
  fields: string[]
  columns: ReportColumnDescriptor[]
  /** Details fields left out because the running user may not see them. */
  hiddenFields?: string[]
}

const DEFAULT_DETAIL_ROWS_MAX = 2_000
const HYDRATE_CHUNK = 500

/** Interactive cap on detail rows (`OM_REPORTS_DETAIL_ROWS_MAX`, default 2 000). */
export function readDetailRowsMax(): number {
  const raw = process.env.OM_REPORTS_DETAIL_ROWS_MAX
  const value = raw ? Number(raw) : NaN
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_DETAIL_ROWS_MAX
}

/** Details fields of a definition (grouped reports only). */
export function detailFieldsOf(definition: Pick<ReportDefinition, 'type'> & { fields?: unknown }): string[] {
  if (definition.type !== 'grouped' || !Array.isArray(definition.fields)) return []
  return definition.fields.filter((field): field is string => typeof field === 'string' && field.length > 0)
}

/** Groups that get detail rows: innermost groups only (no ROLLUP subtotal / total rows, no "Other"). */
export function isDetailGroupRow(row: Record<string, unknown>): boolean {
  if (row._other === true) return false
  return typeof row._level !== 'number' || row._level === 0
}

/**
 * The definition with the Details fields the running user may not see left
 * out, including those reading a joined dataset the user may not see or a
 * restricted field of it.
 */
export async function redactDetailFieldsForRun(
  definition: ReportDefinition,
  dataset: Dataset,
  userFeatures: ReadonlySet<string>,
): Promise<{ definition: ReportDefinition; hidden: string[] }> {
  if (definition.type !== 'grouped' || !definition.fields.length) return { definition, hidden: [] }
  const joins = new Map((dataset.joins ?? []).map((join) => [join.id, join]))
  const joinPaths = new Set<string>()
  const targets = new Map<string, Dataset | null>()
  const probe = hiddenDetailFields(definition, dataset, userFeatures, (path) => {
    joinPaths.add(path)
    return undefined
  })
  for (const path of joinPaths) {
    const join = joins.get(path.slice(0, Math.max(0, path.indexOf('.'))))
    if (join && !targets.has(join.dataset)) targets.set(join.dataset, (await loadDataset(join.dataset, userFeatures)) ?? null)
  }
  const hidden = targets.size
    ? hiddenDetailFields(definition, dataset, userFeatures, (path) => {
      const dot = path.indexOf('.')
      const join = dot > 0 ? joins.get(path.slice(0, dot)) : undefined
      if (!join) return undefined
      const target = targets.get(join.dataset)
      return target ? isFieldVisible(path.slice(dot + 1), target.fieldAcl, userFeatures).allowed : false
    })
    : probe
  return { definition: withoutDetailFields(definition, hidden), hidden }
}

export type GroupDetailsArgs = {
  dataset: Dataset
  definition: Extract<ReportDefinition, { type: 'grouped' }>
  joinedDatasets: Readonly<Record<string, Dataset>>
  filters: FilterExpr[]
  crossFilters: ResolvedCrossFilter[]
  dimensions: Pick<AggregateDimension, 'field' | 'granularity' | 'alias'>[]
  /** The rows the report returns (after subtotal visibility, Top N and "Other"). */
  groupRows: readonly Record<string, unknown>[]
  maxRows: number
  hiddenFields: readonly string[]
  tenantId: string
  organizationId: string
  userId?: string
  userFeatures: ReadonlySet<string>
  timezone: string
  timeoutMs: number
  signal?: AbortSignal
  deps: AggregateDeps
}

function currencyCompanions(dataset: Dataset, definition: GroupDetailsArgs['definition'], joinedDatasets: GroupDetailsArgs['joinedDatasets'], userFeatures: ReadonlySet<string>, fields: readonly string[]): string[] {
  const declared = new Map(dataset.fields.map((field) => [field.key, field]))
  const chosen = new Set(fields)
  const out = new Set<string>()
  for (const key of fields) {
    const field = declared.get(key)
    const formula = field ? undefined : findFormula(definition, key)
    const money = formula ? rowFormulaCurrency(formula, dataset, joinedDatasets) : null
    const currencyField = field?.kind === 'money'
      ? field.currencyField
      : money?.status === 'single' ? money.currency.currencyField : undefined
    if (!currencyField || chosen.has(currencyField) || !declared.has(currencyField)) continue
    if (!isFieldVisible(currencyField, dataset.fieldAcl, userFeatures).allowed) continue
    out.add(currencyField)
  }
  return [...out]
}

/** Within-group order: the dataset's default sort on plain, unencrypted fields the user may see. */
function detailSort(dataset: Dataset, userFeatures: ReadonlySet<string>): { field: string; dir: 'asc' | 'desc' }[] {
  const declared = new Map(dataset.fields.map((field) => [field.key, field]))
  return (dataset.defaultSort ?? [])
    .filter((entry) => {
      const field = declared.get(entry.field)
      return field && field.kind !== 'custom_field' && field.encrypted !== true && isFieldVisible(entry.field, dataset.fieldAcl, userFeatures).allowed
    })
    .map((entry) => ({ field: entry.field, dir: entry.dir === 'desc' ? 'desc' as const : 'asc' as const }))
}

export async function runGroupDetails(queryEngine: QueryEngine, args: GroupDetailsArgs): Promise<GroupDetails> {
  const { dataset, definition, joinedDatasets } = args
  const fields = detailFieldsOf(definition)
  const cap = Math.max(1, Math.floor(args.maxRows))
  const columns = fields.map((key) => {
    const descriptor = describeRef(dataset, key, definition, joinedDatasets)
    const override = definition.columnFormats?.[key]
    return override ? { ...descriptor, format: { ...(descriptor.format ?? {}), ...override } } : descriptor
  })
  const base: GroupDetails = {
    rows: [],
    truncated: false,
    cap,
    fields,
    columns,
    ...(args.hiddenFields.length ? { hiddenFields: [...args.hiddenFields] } : {}),
  }
  const groupIndexes: number[] = []
  const tuples: unknown[][] = []
  args.groupRows.forEach((row, index) => {
    if (!isDetailGroupRow(row)) return
    groupIndexes.push(index)
    tuples.push(args.dimensions.map((dimension) => row[dimension.alias] ?? null))
  })
  if (!fields.length || !tuples.length || !args.dimensions.length) return base

  const baseKeys = new Set(dataset.fields.map((field) => field.key))
  const isBase = (field: string) => baseKeys.has(field) && !isComputedRef(definition, field)
  const sqlColumns = fields.filter((field) => !isBase(field))
  const baseFields = fields.filter(isBase)
  const currencyKeys = currencyCompanions(dataset, definition, joinedDatasets, args.userFeatures, fields)
  const hydratedKeys = Array.from(new Set([...baseFields, ...currencyKeys]))
  const rbac = { userId: args.userId, userFeatures: [...args.userFeatures] }

  const page = await runGroupDetail(args.deps, {
    dataset,
    joinedDatasets,
    computed: computedFieldsOf(definition),
    crossFilters: args.crossFilters,
    tenantId: args.tenantId,
    organizationId: args.organizationId,
    userId: args.userId,
    userFeatures: [...args.userFeatures],
    filters: args.filters,
    dimensions: args.dimensions,
    tuples,
    columns: sqlColumns,
    sort: detailSort(dataset, args.userFeatures),
    maxRows: cap,
    timezone: args.timezone,
    timeoutMs: args.timeoutMs,
    signal: args.signal,
  })
  if (page.deferredJoinColumns?.length) {
    await readDeferredJoinColumns(queryEngine, page.rows, page.deferredJoinColumns, {
      tenantId: args.tenantId,
      organizationId: args.organizationId,
      extensions: rbac,
    })
  }

  const hydrated = new Map<string, Record<string, unknown>>()
  if (hydratedKeys.length) {
    const customFields = hydratedKeys.filter((field) => field.startsWith('cf:')).map((field) => field.slice(3))
    const ids = Array.from(new Set(page.rows.map((row) => row.id)))
    for (let start = 0; start < ids.length; start += HYDRATE_CHUNK) {
      const chunk = ids.slice(start, start + HYDRATE_CHUNK)
      const result = await queryEngine.query(dataset.entityType, {
        fields: Array.from(new Set([...hydratedKeys, KEYSET_TIEBREAKER])),
        filters: [{ field: KEYSET_TIEBREAKER, op: 'in', value: chunk }],
        tenantId: args.tenantId,
        organizationId: args.organizationId,
        page: { page: 1, pageSize: chunk.length },
        includeCustomFields: customFields.length ? customFields : false,
        extensions: rbac,
      })
      for (const item of result.items as Record<string, unknown>[]) hydrated.set(String(item[KEYSET_TIEBREAKER]), item)
    }
  }

  const rows: Record<string, unknown>[] = []
  for (const entry of page.rows) {
    const source = hydratedKeys.length ? hydrated.get(entry.id) : {}
    // Row-level RBAC hid the record from the QueryEngine read: it is not shown.
    if (!source) continue
    const groupIndex = groupIndexes[entry.group]
    if (groupIndex === undefined) continue
    const row: Record<string, unknown> = { [DETAIL_GROUP_KEY]: groupIndex, id: entry.id }
    for (const field of fields) row[field] = field in entry.values ? entry.values[field] : readHydrated(source, field)
    for (const field of currencyKeys) row[field] = readHydrated(source, field)
    rows.push(row)
  }
  return { ...base, rows, truncated: page.truncated }
}

/** A QueryEngine row field; custom fields come back as `cf_<key>`. */
function readHydrated(source: Record<string, unknown>, field: string): unknown {
  if (field in source) return source[field] ?? null
  const flattened = field.replace(/[^a-zA-Z0-9_]/g, '_')
  return source[flattened] ?? null
}

/**
 * Detail rows after the result rows were filtered (preview row cap): `_group`
 * is re-pointed at the kept rows by identity; rows of dropped groups go.
 */
export function remapDetailGroups(details: GroupDetails, before: readonly Record<string, unknown>[], after: readonly Record<string, unknown>[]): GroupDetails {
  if (before === after) return details
  const position = new Map(after.map((row, index) => [row, index]))
  const rows: Record<string, unknown>[] = []
  for (const row of details.rows) {
    const group = before[Number(row[DETAIL_GROUP_KEY])]
    const next = group ? position.get(group) : undefined
    if (next !== undefined) rows.push({ ...row, [DETAIL_GROUP_KEY]: next })
  }
  return { ...details, rows }
}

// ---------------------------------------------------------------------------
// Exports with details
// ---------------------------------------------------------------------------

/** `group` / `detail` marker of an exported row (a column in JSON and XML). */
export const ROW_TYPE_KEY = 'rowType'
const DETAIL_CURRENCY_PREFIX = '__detail_currency:'

type ResultWithDetails = {
  rows: Record<string, unknown>[]
  meta: { fields?: string[]; columns?: ReportColumnDescriptor[] }
  details?: GroupDetails
}

/** True for the rows `expandResultWithDetails` inserted under a group. */
export function isDetailExportRow(row: Record<string, unknown>): boolean {
  return row[ROW_TYPE_KEY] === 'detail'
}

/**
 * The result as exported with details: column layout group keys | Details
 * fields | measures, each group row followed by its detail rows. Detail rows
 * leave the group-key and measure cells empty, group rows the Details cells;
 * every row carries `rowType` (`group` / `detail`). A Details field named like
 * a group key or measure gets its own `<field>__detail` column. Without
 * details the result is returned as is.
 */
export function expandResultWithDetails<T extends ResultWithDetails>(definition: ReportDefinition, result: T): T {
  const details = result.details
  if (definition.type !== 'grouped' || !details) return result
  const baseFields = result.meta.fields?.length
    ? result.meta.fields
    : [...definition.groupBy, ...Object.keys(result.rows[0] ?? {}).filter((key) => !definition.groupBy.includes(key) && !key.startsWith('_'))]
  const groupKeys = baseFields.filter((key) => definition.groupBy.includes(key))
  const rest = baseFields.filter((key) => !definition.groupBy.includes(key))
  const taken = new Set(baseFields)
  const keyFor = new Map<string, string>()
  for (const field of details.fields) {
    let key = field
    while (taken.has(key)) key = `${key}__detail`
    taken.add(key)
    keyFor.set(field, key)
  }
  const detailColumns: ReportColumnDescriptor[] = details.columns.map((column) => {
    const key = keyFor.get(column.key) ?? column.key
    return { ...column, key, ...(column.currencyField ? { currencyField: `${DETAIL_CURRENCY_PREFIX}${key}` } : {}) }
  })
  const byGroup = new Map<number, Record<string, unknown>[]>()
  for (const row of details.rows) {
    const group = Number(row[DETAIL_GROUP_KEY])
    const list = byGroup.get(group)
    if (list) list.push(row)
    else byGroup.set(group, [row])
  }
  const rows: Record<string, unknown>[] = []
  result.rows.forEach((row, index) => {
    rows.push({ ...row, [ROW_TYPE_KEY]: 'group' })
    for (const detail of byGroup.get(index) ?? []) {
      const out: Record<string, unknown> = { [ROW_TYPE_KEY]: 'detail' }
      for (const column of details.columns) {
        const key = keyFor.get(column.key) ?? column.key
        out[key] = detail[column.key] ?? null
        if (column.currencyField) out[`${DETAIL_CURRENCY_PREFIX}${key}`] = detail[column.currencyField] ?? null
      }
      rows.push(out)
    }
  })
  return {
    ...result,
    rows,
    meta: {
      ...result.meta,
      fields: [...groupKeys, ...details.fields.map((field) => keyFor.get(field) ?? field), ...rest],
      columns: [...(result.meta.columns ?? []), ...detailColumns],
    },
  }
}

/** Whether a result was expanded with details (its rows carry `rowType`). */
export function hasDetailRows(result: { rows: readonly Record<string, unknown>[] }): boolean {
  return result.rows.some((row) => row[ROW_TYPE_KEY] !== undefined)
}

/** XLSX: group-key cells merge down across their detail rows. */
export function detailMergeDown(definition: ReportDefinition, result: { rows: readonly Record<string, unknown>[] }): { keys: string[]; continues: (row: Record<string, unknown>) => boolean } | undefined {
  if (definition.type !== 'grouped' || !hasDetailRows(result)) return undefined
  return { keys: [...definition.groupBy], continues: isDetailExportRow }
}
