import {
  measureAlias,
  type Aggregation,
  type BucketDef,
  type Dataset,
  type DatasetField,
  type DatasetFieldKind,
  type FilterExpr,
  type FormulaDef,
  type FormulaKind,
  type MeasureExpr,
  type ReportColumnDescriptor,
  type ReportDefinition,
  type Sort,
} from '@open-mercato/shared/modules/reports/dsl'
import { describeField, resolveFieldKind } from './columns'
import { subtotalsOnlyOf } from './definition-migrate'
import { rowFormulaCurrency } from './formula-currency'
import { hasOrGroup, logicalFilters } from './filter-logic'
import {
  datasetIdentifierResolver,
  evaluateFormula,
  FormulaError,
  formulaIdentifiers,
  parseFormula,
  validateFormula,
  type FormulaNode,
} from './formula'

/**
 * Authoring-parity helpers (spec 7): computed fields (buckets, row formulas),
 * summary formulas, subtotal visibility, "Show records" and save-time
 * checks of a definition against its dataset. Pure; the SQL side lives in
 * `sql/aggregate.ts` and `sql/formula-sql.ts`.
 */

export class AuthoringError extends Error {
  code = 'REPORT_DEFINITION_INVALID' as const
  constructor(
    readonly reason: string,
    message: string,
    readonly path?: string,
  ) {
    super(message)
  }
}

type WithAuthoring = Pick<ReportDefinition, 'buckets' | 'formulas'>

export function computedFieldsOf(definition: WithAuthoring): { buckets?: BucketDef[]; formulas?: FormulaDef[] } {
  return {
    ...(definition.buckets?.length ? { buckets: definition.buckets } : {}),
    ...(definition.formulas?.length ? { formulas: definition.formulas } : {}),
  }
}

export function findBucket(definition: WithAuthoring, alias: string): BucketDef | undefined {
  return definition.buckets?.find((bucket) => bucket.alias === alias)
}

export function findFormula(definition: WithAuthoring, alias: string): FormulaDef | undefined {
  return definition.formulas?.find((formula) => formula.alias === alias)
}

export function isComputedRef(definition: WithAuthoring, ref: string): boolean {
  return Boolean(findBucket(definition, ref) || findFormula(definition, ref))
}

function safeIdentifiers(expr: string): string[] {
  try {
    return Array.from(formulaIdentifiers(parseFormula(expr)))
  } catch {
    return []
  }
}

/**
 * Dataset field paths behind a reference: a bucket's input field, a
 * formula's identifiers, or the reference itself. Used by the field ACL so a
 * computed column never exposes a field the user may not see.
 */
export function expandFieldRef(definition: WithAuthoring, ref: string, seen: Set<string> = new Set()): string[] {
  if (seen.has(ref)) return []
  seen.add(ref)
  const bucket = findBucket(definition, ref)
  if (bucket) return expandFieldRef(definition, bucket.field, seen)
  const formula = findFormula(definition, ref)
  if (formula) return safeIdentifiers(formula.expr).flatMap((name) => expandFieldRef(definition, name, seen))
  return [ref]
}

/** Every dataset field path the computed fields of a definition read. */
export function computedFieldPaths(definition: WithAuthoring): string[] {
  const out = new Set<string>()
  for (const bucket of definition.buckets ?? []) expandFieldRef(definition, bucket.alias).forEach((path) => out.add(path))
  for (const formula of definition.formulas ?? []) expandFieldRef(definition, formula.alias).forEach((path) => out.add(path))
  return Array.from(out)
}

function isJoinRef(dataset: Dataset, ref: string): boolean {
  if (dataset.fields.some((field) => field.key === ref)) return false
  const dot = ref.indexOf('.')
  return dot > 0 && Boolean(dataset.joins?.some((join) => join.id === ref.slice(0, dot)))
}

function filterRefs(filters: readonly FilterExpr[], into: Set<string>): void {
  for (const filter of filters) {
    if (filter.kind === 'group') filterRefs(filter.children, into)
    else into.add(filter.field)
  }
}

/**
 * Whether a flat list must page through SQL (`runDetail`) instead of the
 * QueryEngine: OR logic, cross filters, joined fields or computed columns.
 */
export function flatListNeedsSql(definition: Extract<ReportDefinition, { type: 'flat_list' }>, dataset: Dataset): boolean {
  if (definition.crossFilters?.length) return true
  if (definition.filterLogic?.trim() || hasOrGroup(definition.filters ?? [])) return true
  const refs = new Set<string>([...definition.fields, ...(definition.sort ?? []).map((entry) => entry.field)])
  filterRefs(definition.filters ?? [], refs)
  for (const ref of refs) {
    if (isComputedRef(definition, ref) || isJoinRef(dataset, ref)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Column descriptors
// ---------------------------------------------------------------------------

function formulaColumnKind(kind: FormulaKind): DatasetFieldKind {
  switch (kind) {
    case 'money':
      return 'money'
    case 'date':
      return 'date'
    case 'text':
      return 'text'
    case 'number':
    case 'percent':
      return 'float'
  }
}

/**
 * Descriptor of any output reference: dataset field, `<joinId>.<field>`,
 * bucket or formula alias.
 */
export function describeRef(
  dataset: Dataset,
  key: string,
  definition: WithAuthoring = {},
  joinedDatasets: Readonly<Record<string, Dataset>> = {},
): ReportColumnDescriptor {
  const bucket = findBucket(definition, key)
  if (bucket) return { key, kind: 'text', ...(bucket.label ? { label: bucket.label } : {}) }
  const formula = findFormula(definition, key)
  if (formula) {
    const descriptor: ReportColumnDescriptor = { key, kind: formulaColumnKind(formula.kind), ...(formula.label ? { label: formula.label } : {}) }
    if (formula.kind === 'percent') descriptor.format = { percent: true }
    const money = rowFormulaCurrency(formula, dataset, joinedDatasets)
    if (money.status === 'single') {
      if (money.currency.currency) descriptor.currency = money.currency.currency
      if (money.currency.currencyField) descriptor.currencyField = money.currency.currencyField
    }
    return descriptor
  }
  if (isJoinRef(dataset, key)) {
    const dot = key.indexOf('.')
    const join = dataset.joins?.find((entry) => entry.id === key.slice(0, dot))
    const target = join ? joinedDatasets[join.dataset] : undefined
    if (target) return { ...describeField(target, key.slice(dot + 1)), key }
    return { key, kind: 'text' }
  }
  return describeField(dataset, key)
}

/** Descriptor of a summary formula column. */
export function describeSummaryFormula(formula: FormulaDef): ReportColumnDescriptor {
  const descriptor: ReportColumnDescriptor = { key: formula.alias, kind: formulaColumnKind(formula.kind), ...(formula.label ? { label: formula.label } : {}) }
  if (formula.kind === 'percent') descriptor.format = { percent: true }
  return descriptor
}

/** Kind of a filter field (for relative-date binding: `date` compares as local dates). */
export function refFieldKind(dataset: Dataset, definition: WithAuthoring, ref: string): DatasetFieldKind | undefined {
  const formula = findFormula(definition, ref)
  if (formula) return formula.kind === 'date' ? 'datetime' : formulaColumnKind(formula.kind)
  const field = dataset.fields.find((entry) => entry.key === ref)
  return field ? resolveFieldKind(field) : undefined
}

// ---------------------------------------------------------------------------
// Summary formulas, subtotals
// ---------------------------------------------------------------------------

export type SummaryFormulaDefinition = { summaryFormulas?: FormulaDef[] }

export function summaryFormulasOf(definition: ReportDefinition): FormulaDef[] {
  if (definition.type === 'grouped' || definition.type === 'chart' || definition.type === 'summary') return definition.summaryFormulas ?? []
  return []
}

/**
 * Evaluate summary formulas over aggregated rows (≤ `limit` groups, plus
 * subtotal / total / Other rows). Each formula sees the measure aliases and
 * the summary formulas declared before it; division by zero gives `null`.
 */
export function applySummaryFormulas(
  rows: Record<string, unknown>[],
  formulas: readonly FormulaDef[],
  now: Date = new Date(),
): Record<string, unknown>[] {
  if (!formulas.length) return rows
  const compiled: { alias: string; ast: FormulaNode }[] = formulas.map((formula) => ({ alias: formula.alias, ast: parseFormula(formula.expr) }))
  return rows.map((row) => {
    const out = { ...row }
    for (const entry of compiled) {
      const value = evaluateFormula(entry.ast, out, now)
      out[entry.alias] = typeof value === 'number' && !Number.isFinite(value) ? null : value
    }
    return out
  })
}

type GroupedDefinition = Extract<ReportDefinition, { type: 'grouped' }>

/** ROLLUP is computed when any subtotal or grand total is shown. */
export function effectiveRollup(definition: GroupedDefinition): boolean {
  if (definition.showSubtotals !== undefined || definition.showGrandTotal !== undefined) {
    return definition.showSubtotals === true || definition.showGrandTotal === true
  }
  return definition.rollup === true
}

/**
 * Which ROLLUP rows a grouped report returns: subtotals (`_level > 0`), the
 * grand total (`_level = -1`) and, unless `subtotalsOnly` with 2+ group keys,
 * the innermost groups (`_level = 0`). Without the explicit flags, `rollup`
 * keeps every row (legacy behaviour).
 */
export function applyRollupVisibility(rows: Record<string, unknown>[], definition: GroupedDefinition): Record<string, unknown>[] {
  if (!effectiveRollup(definition)) return rows
  const explicit = definition.showSubtotals !== undefined || definition.showGrandTotal !== undefined
  const showSubtotals = explicit ? definition.showSubtotals === true : true
  const showGrandTotal = explicit ? definition.showGrandTotal === true : true
  const subtotalsOnly = subtotalsOnlyOf(definition) && definition.groupBy.length >= 2
  return rows.filter((row) => {
    const level = typeof row._level === 'number' ? row._level : 0
    if (level === -1) return showGrandTotal
    if (level > 0) return showSubtotals
    return !subtotalsOnly
  })
}

// ---------------------------------------------------------------------------
// "Show records"
// ---------------------------------------------------------------------------

const RECORD_FIELD_LIMIT = 12

/**
 * The flat list behind an aggregated report (drill-down "Show records"):
 * same dataset, filters, filter logic, cross filters and computed fields;
 * the columns are the group keys, the measured fields and the report's own
 * column list (grouped), topped up with dataset fields.
 */
export function recordsDefinition(definition: ReportDefinition, dataset: Dataset): Extract<ReportDefinition, { type: 'flat_list' }> {
  const fields: string[] = []
  const add = (ref: string | undefined) => {
    if (!ref || ref === '*' || fields.includes(ref) || fields.length >= RECORD_FIELD_LIMIT) return
    fields.push(ref)
  }
  const measures: MeasureExpr[] = []
  switch (definition.type) {
    case 'flat_list':
      return definition
    case 'grouped':
      definition.groupBy.forEach(add)
      measures.push(...definition.measures)
      definition.fields.forEach(add)
      break
    case 'chart':
      ;(definition.groupBy?.length ? definition.groupBy : [definition.chart.xField]).forEach(add)
      measures.push(...(definition.measures ?? []))
      break
    case 'pivot':
      ;[...definition.rows, ...definition.cols].forEach(add)
      measures.push(definition.value)
      break
    case 'summary':
      measures.push(...definition.measures)
      break
  }
  measures.forEach((measure) => add(measure.field))
  // Rows of a dataset with a record page carry their id so the list can link each record.
  if (dataset.recordHref && dataset.fields.some((field) => field.key === 'id')) add('id')
  for (const field of dataset.fields) {
    if (fields.length >= Math.min(6, RECORD_FIELD_LIMIT)) break
    if (field.kind === 'json') continue
    add(field.key)
  }
  const sort: Sort[] = dataset.defaultSort?.length ? dataset.defaultSort : []
  return {
    type: 'flat_list',
    fields,
    filters: definition.filters ?? [],
    sort,
    ...(definition.filterLogic ? { filterLogic: definition.filterLogic } : {}),
    ...(definition.crossFilters?.length ? { crossFilters: definition.crossFilters } : {}),
    ...(definition.buckets?.length ? { buckets: definition.buckets } : {}),
    ...(definition.formulas?.length ? { formulas: definition.formulas } : {}),
    ...(definition.columnFormats ? { columnFormats: definition.columnFormats } : {}),
  }
}

// ---------------------------------------------------------------------------
// Save-time checks against the dataset
// ---------------------------------------------------------------------------

function measuresOf(definition: ReportDefinition): MeasureExpr[] {
  switch (definition.type) {
    case 'grouped':
    case 'summary':
      return definition.measures
    case 'chart':
      return definition.measures ?? []
    case 'pivot':
      return [definition.value]
    default:
      return []
  }
}

/**
 * Validate computed fields, summary formulas and cross filters against the
 * dataset (types, references, aliases). Throws `AuthoringError`.
 */
export function assertAuthoringValid(
  definition: ReportDefinition,
  dataset: Dataset,
  joinedDatasets: Readonly<Record<string, Dataset>> = {},
): void {
  const fieldKeys = new Set(dataset.fields.map((field) => field.key))
  const resolver = datasetIdentifierResolver(dataset, joinedDatasets)
  const aliasClash = (alias: string, path: string) => {
    if (fieldKeys.has(alias)) throw new AuthoringError('alias_conflict', `Alias '${alias}' is already a dataset field`, path)
  }
  definition.buckets?.forEach((bucket, index) => {
    aliasClash(bucket.alias, `buckets.${index}.alias`)
    if (isComputedRef({ formulas: definition.formulas }, bucket.field)) return
    const known = fieldKeys.has(bucket.field) || isJoinRef(dataset, bucket.field)
    if (!known) throw new AuthoringError('unknown_field', `Bucket field '${bucket.field}' does not exist`, `buckets.${index}.field`)
    const field = dataset.fields.find((entry) => entry.key === bucket.field)
    if (field?.encrypted === true) throw new AuthoringError('encrypted_field', `Encrypted field '${bucket.field}' cannot be bucketed`, `buckets.${index}.field`)
    if (bucket.kind === 'ranges' && field) {
      const kind = resolveFieldKind(field)
      if (kind !== 'integer' && kind !== 'float' && kind !== 'money') {
        throw new AuthoringError('type_mismatch', `Range buckets need a numeric field ('${bucket.field}' is ${kind})`, `buckets.${index}.field`)
      }
    }
  })
  definition.formulas?.forEach((formula, index) => {
    aliasClash(formula.alias, `formulas.${index}.alias`)
    try {
      validateFormula(formula.expr, formula.kind, resolver, { scope: 'row' })
    } catch (err) {
      if (err instanceof FormulaError) throw new AuthoringError(err.reason, err.message, `formulas.${index}.expr`)
      throw err
    }
  })
  const summary = summaryFormulasOf(definition)
  if (summary.length) {
    const known = new Set(measuresOf(definition).map((measure) => measureAlias(measure)))
    summary.forEach((formula, index) => {
      try {
        validateFormula(formula.expr, formula.kind, (name) => (known.has(name) ? 'number' : null), { scope: 'summary' })
      } catch (err) {
        if (err instanceof FormulaError) throw new AuthoringError(err.reason, err.message, `summaryFormulas.${index}.expr`)
        throw err
      }
      known.add(formula.alias)
    })
  }
  definition.crossFilters?.forEach((cross, index) => {
    if (!dataset.relations?.some((relation) => relation.id === cross.relation)) {
      throw new AuthoringError('unknown_relation', `Relation '${cross.relation}' is not declared by the dataset`, `crossFilters.${index}.relation`)
    }
  })
  assertMeasuresValid(definition, dataset, joinedDatasets)
  assertFilterValuesValid(definition.filters ?? [], 'filters', (ref) => refKind(dataset, definition, joinedDatasets, ref))
}

// ---------------------------------------------------------------------------
// Measure and filter value types
// ---------------------------------------------------------------------------

const NUMERIC_KINDS = new Set<DatasetFieldKind>(['integer', 'float', 'money'])
const TEMPORAL_KINDS = new Set<DatasetFieldKind>(['date', 'datetime'])
const ORDERED_KINDS = new Set<DatasetFieldKind>(['integer', 'float', 'money', 'date', 'datetime', 'text', 'enum'])

type RefInfo = { kind: DatasetFieldKind; declared?: DatasetField }

/** Kind of a reference (dataset field, joined field, bucket or formula alias); undefined when unknown. */
function refKind(
  dataset: Dataset,
  definition: WithAuthoring,
  joinedDatasets: Readonly<Record<string, Dataset>>,
  ref: string,
): RefInfo | undefined {
  if (findBucket(definition, ref)) return { kind: 'text' }
  const formula = findFormula(definition, ref)
  if (formula) return { kind: formula.kind === 'date' ? 'datetime' : formulaColumnKind(formula.kind) }
  const declared = dataset.fields.find((entry) => entry.key === ref)
  if (declared) return { kind: resolveFieldKind(declared), declared }
  if (isJoinRef(dataset, ref)) {
    const dot = ref.indexOf('.')
    const join = dataset.joins?.find((entry) => entry.id === ref.slice(0, dot))
    const target = join ? joinedDatasets[join.dataset] : undefined
    const field = target?.fields.find((entry) => entry.key === ref.slice(dot + 1))
    if (field) return { kind: resolveFieldKind(field), declared: field }
  }
  return undefined
}

/**
 * Aggregations a field accepts: its declared `aggregations`, else every
 * aggregation for numeric fields, `count` / `count_distinct` / `min` / `max`
 * for ordered fields and `count` / `count_distinct` for the rest. `count`
 * counts rows and fits any field.
 */
function allowedAggregations(info: RefInfo): ReadonlySet<Aggregation> {
  return aggregationsAllowedFor(info.kind, info.declared?.aggregations)
}

const AGGREGATION_ORDER: readonly Aggregation[] = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max']

/** The save-time rule behind `allowedAggregations`, by field kind and declared aggregations. */
export function aggregationsAllowedFor(kind: string, declared?: readonly Aggregation[]): ReadonlySet<Aggregation> {
  if (declared?.length) return new Set<Aggregation>(['count', ...declared])
  if (NUMERIC_KINDS.has(kind as DatasetFieldKind)) return new Set<Aggregation>(AGGREGATION_ORDER)
  if (ORDERED_KINDS.has(kind as DatasetFieldKind)) return new Set<Aggregation>(['count', 'count_distinct', 'min', 'max'])
  return new Set<Aggregation>(['count', 'count_distinct'])
}

/**
 * Measure picker groups (spec 2026-12-11 #1): numbers (numeric and money
 * fields, numeric formulas) take every aggregation, dates take count / count
 * distinct / min / max, every other field is counted only.
 */
export type MeasureFieldGroup = 'numbers' | 'dates' | 'count_only'

const GROUP_AGGREGATIONS: Record<MeasureFieldGroup, ReadonlySet<Aggregation>> = {
  numbers: new Set<Aggregation>(AGGREGATION_ORDER),
  dates: new Set<Aggregation>(['count', 'count_distinct', 'min', 'max']),
  count_only: new Set<Aggregation>(['count', 'count_distinct']),
}

export function measureFieldGroup(kind: string, declared?: readonly Aggregation[]): MeasureFieldGroup {
  if (declared?.length) {
    if (declared.some((aggregation) => aggregation === 'sum' || aggregation === 'avg')) return 'numbers'
    if (TEMPORAL_KINDS.has(kind as DatasetFieldKind)) return 'dates'
    return 'count_only'
  }
  if (NUMERIC_KINDS.has(kind as DatasetFieldKind)) return 'numbers'
  if (TEMPORAL_KINDS.has(kind as DatasetFieldKind)) return 'dates'
  return 'count_only'
}

/** Aggregations the measure picker offers for a field: what it allows, within its group. */
export function measureAggregationOptions(kind: string, declared?: readonly Aggregation[]): Aggregation[] {
  const allowed = aggregationsAllowedFor(kind, declared)
  const group = GROUP_AGGREGATIONS[measureFieldGroup(kind, declared)]
  return AGGREGATION_ORDER.filter((aggregation) => allowed.has(aggregation) && group.has(aggregation))
}

/** Aggregation of a measure picked from a group: sum for numbers, max ("latest") for dates, count distinct for the rest. */
export function defaultMeasureAggregation(kind: string, declared?: readonly Aggregation[], key?: string): Aggregation {
  const options = measureAggregationOptions(kind, declared)
  const group = measureFieldGroup(kind, declared)
  const preferred: Aggregation[] = group === 'numbers'
    ? ['sum', 'avg', 'max', 'min']
    : group === 'dates'
      ? ['max', 'min']
      : kind === 'id' || key === 'id' ? ['count'] : ['count_distinct']
  return preferred.find((aggregation) => options.includes(aggregation)) ?? options.find((aggregation) => aggregation !== 'count') ?? 'count'
}

function assertMeasuresValid(definition: ReportDefinition, dataset: Dataset, joinedDatasets: Readonly<Record<string, Dataset>>): void {
  const prefix = definition.type === 'pivot' ? () => 'value' : (index: number) => `measures.${index}`
  measuresOf(definition).forEach((measure, index) => {
    if (measure.aggregation === 'count' || !measure.field || measure.field === '*') return
    const info = refKind(dataset, definition, joinedDatasets, measure.field)
    if (!info) return
    const numeric = NUMERIC_KINDS.has(info.kind)
    if ((measure.aggregation === 'sum' || measure.aggregation === 'avg') && !numeric) {
      throw new AuthoringError('field_not_aggregatable', `'${measure.aggregation}' needs a numeric field ('${measure.field}' is ${info.kind})`, `${prefix(index)}.aggregation`)
    }
    if (!allowedAggregations(info).has(measure.aggregation)) {
      throw new AuthoringError('field_not_aggregatable', `'${measure.aggregation}' is not allowed on '${measure.field}'`, `${prefix(index)}.aggregation`)
    }
  })
  if (definition.type !== 'grouped' && definition.type !== 'chart') return
  const measureKinds = new Map<string, RefInfo>()
  for (const measure of measuresOf(definition)) {
    const counted = measure.aggregation === 'count' || measure.aggregation === 'count_distinct'
    const source = counted ? undefined : refKind(dataset, definition, joinedDatasets, measure.field)
    const kind: DatasetFieldKind | undefined = counted || measure.aggregation === 'sum' || measure.aggregation === 'avg' ? 'float' : source?.kind
    if (kind) measureKinds.set(measureAlias(measure), { kind })
  }
  assertFilterValuesValid(definition.having ?? [], 'having', (alias) => measureKinds.get(alias))
}

const BOOLEAN_STRINGS = new Set(['true', 'false', 't', 'f', 'yes', 'no', '1', '0', 'on', 'off'])

function isNumericValue(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
}

function isDateValue(value: unknown): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime())
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value.trim()) && !Number.isNaN(Date.parse(value.trim()))
}

function isBooleanValue(value: unknown): boolean {
  if (typeof value === 'boolean') return true
  if (typeof value === 'number') return value === 0 || value === 1
  return typeof value === 'string' && BOOLEAN_STRINGS.has(value.trim().toLowerCase())
}

/** Whether a scalar can be compared with a column of `kind` (null always can). */
function valueFitsKind(value: unknown, kind: DatasetFieldKind): boolean {
  if (value === null || value === undefined) return true
  if (NUMERIC_KINDS.has(kind)) return isNumericValue(value)
  if (TEMPORAL_KINDS.has(kind)) return isDateValue(value)
  if (kind === 'boolean') return isBooleanValue(value)
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

const VALUE_KIND_LABEL: Partial<Record<DatasetFieldKind, string>> = { integer: 'a number', float: 'a number', money: 'a number', date: 'a date', datetime: 'a date', boolean: 'true or false' }

/**
 * Literal filter values must fit the field type (a number for numeric
 * fields, an ISO date for dates), and custom date ranges need valid dates:
 * otherwise the statement fails in Postgres and the run would answer 500.
 */
function assertFilterValuesValid(filters: readonly FilterExpr[], basePath: string, kindOf: (ref: string) => RefInfo | undefined): void {
  filters.forEach((filter, index) => {
    const path = `${basePath}.${index}`
    if (filter.kind === 'group') {
      assertFilterValuesValid(filter.children, `${path}.children`, kindOf)
      return
    }
    if (filter.kind === 'date_range') {
      if (filter.token !== 'custom') return
      if (!isDateValue(filter.from) || !isDateValue(filter.to)) {
        throw new AuthoringError('invalid_filter_value', `A custom date range on '${filter.field}' needs valid from and to dates`, path)
      }
      return
    }
    if (filter.kind !== 'literal') return
    const kind = kindOf(filter.field)?.kind
    if (!kind) return
    const fail = () => {
      throw new AuthoringError('invalid_filter_value', `Filter on '${filter.field}' needs ${VALUE_KIND_LABEL[kind] ?? 'a scalar value'}`, `${path}.value`)
    }
    const value = filter.value
    switch (filter.op) {
      case 'eq':
      case 'ne':
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        if (!valueFitsKind(value, kind)) fail()
        return
      case 'in':
      case 'nin':
        if (!(Array.isArray(value) ? value : [value]).every((entry) => valueFitsKind(entry, kind))) fail()
        return
      case 'between': {
        const range = value as { from?: unknown; to?: unknown } | null
        if (!range || typeof range !== 'object' || Array.isArray(range) || range.from === undefined || range.to === undefined) {
          throw new AuthoringError('invalid_filter_value', `'between' on '${filter.field}' needs { from, to }`, `${path}.value`)
        }
        if (!valueFitsKind(range.from, kind) || !valueFitsKind(range.to, kind)) fail()
        return
      }
      default:
        return
    }
  })
}

/** Definition filters, logic applied, for callers that bind them themselves. */
export { logicalFilters }
