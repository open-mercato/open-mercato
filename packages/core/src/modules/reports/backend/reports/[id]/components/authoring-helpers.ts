import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type {
  BucketDef,
  ConditionalFormat,
  ConditionalFormatRule,
  CrossFilter,
  FilterExpr,
  FormulaDef,
  FormulaKind,
  MeasureExpr,
  RelativeDateFilter,
  ReportAuthoring,
} from '@open-mercato/shared/modules/reports/dsl'
import type { BuilderDefinition, BuilderFilter } from '../../../../lib/definition-migrate'
import { FilterLogicError, parseFilterLogic } from '../../../../lib/filter-logic'
import { CONDITIONAL_FORMAT_MAX_RULES, CONDITIONAL_FORMAT_TONES } from '../../../../lib/conditional-format'
import type { DrillFilter } from '../../../../lib/drill'
import {
  RELATIVE_DATE_ANCHORS,
  RELATIVE_DATE_MAX_OFFSET,
  RELATIVE_DATE_OPS,
  RELATIVE_DATE_UNITS,
} from '../../../../lib/relative-dates'
import { browserTimeZone } from '../../../../lib/report-timezone'

/** Builder filters plus the spec-7 relative-date filter. */
export type AuthoringFilter = BuilderFilter | RelativeDateFilter

/** Authoring extras the builder edits on top of the base definition slots. */
export type AuthoringExtras = ReportAuthoring & {
  showSubtotals?: boolean
  showGrandTotal?: boolean
  subtotalsOnly?: boolean
  summaryFormulas?: FormulaDef[]
}

type WithAuthoring<D> = D extends unknown ? Omit<D, 'filters'> & { filters: AuthoringFilter[] } & AuthoringExtras : never

/** Builder definition with relative-date filters and the authoring extras. */
export type AuthoringDefinition = WithAuthoring<BuilderDefinition>

/** Bridge to helpers typed on the base builder definition (they never read the extras). */
export function asBuilderDefinition(definition: AuthoringDefinition): BuilderDefinition {
  return definition as unknown as BuilderDefinition
}

export const SUMMARY_FORMULA_TYPES: ReadonlySet<string> = new Set(['grouped', 'chart', 'summary'])
export const FORMULA_KINDS: readonly FormulaKind[] = ['number', 'money', 'percent', 'date', 'text']
export const COMPUTED_ALIAS_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readFormulaList(raw: unknown): FormulaDef[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw.filter((entry): entry is FormulaDef =>
    isRecord(entry)
    && typeof entry.alias === 'string'
    && typeof entry.expr === 'string'
    && FORMULA_KINDS.includes(entry.kind as FormulaKind))
  return out.length ? out : undefined
}

/** Authoring extras of a stored definition; malformed entries are dropped. */
export function parseAuthoringExtras(raw: Record<string, unknown>, type: string): AuthoringExtras {
  const out: AuthoringExtras = {}
  if (typeof raw.filterLogic === 'string' && raw.filterLogic.trim()) out.filterLogic = raw.filterLogic
  if (Array.isArray(raw.crossFilters)) {
    const list = raw.crossFilters.filter((entry): entry is CrossFilter =>
      isRecord(entry) && typeof entry.relation === 'string' && typeof entry.with === 'boolean')
    if (list.length) out.crossFilters = list
  }
  if (Array.isArray(raw.buckets)) {
    const list = raw.buckets.filter((entry): entry is BucketDef =>
      isRecord(entry) && typeof entry.alias === 'string' && typeof entry.field === 'string' && (entry.kind === 'ranges' || entry.kind === 'values'))
    if (list.length) out.buckets = list
  }
  const formulas = readFormulaList(raw.formulas)
  if (formulas) out.formulas = formulas
  if (Array.isArray(raw.conditionalFormats)) {
    const list = raw.conditionalFormats.filter((entry): entry is ConditionalFormat =>
      isRecord(entry) && typeof entry.column === 'string' && Array.isArray(entry.rules))
    if (list.length) out.conditionalFormats = list
  }
  if (SUMMARY_FORMULA_TYPES.has(type)) {
    const summary = readFormulaList(raw.summaryFormulas)
    if (summary) out.summaryFormulas = summary
  }
  if (type === 'grouped') {
    if (typeof raw.showSubtotals === 'boolean') out.showSubtotals = raw.showSubtotals
    if (typeof raw.showGrandTotal === 'boolean') out.showGrandTotal = raw.showGrandTotal
    const subtotalsOnly = typeof raw.subtotalsOnly === 'boolean' ? raw.subtotalsOnly : raw.hideDetails
    if (typeof subtotalsOnly === 'boolean') out.subtotalsOnly = subtotalsOnly
  }
  return out
}

/** Stored filters including relative-date ones; unknown kinds pass through for the server to judge. */
export function parseAuthoringFilters(raw: unknown): AuthoringFilter[] {
  return Array.isArray(raw) ? raw.filter((entry): entry is AuthoringFilter => isRecord(entry) && typeof entry.kind === 'string') : []
}

const GROUPED_ONLY_KEYS = ['showSubtotals', 'showGrandTotal', 'subtotalsOnly'] as const

/**
 * After a type switch the slot migration rebuilds the definition; carry the
 * authoring extras across (type-specific ones only where the new type has them).
 */
export function carryAuthoringExtras(prev: AuthoringDefinition, next: AuthoringDefinition): AuthoringDefinition {
  const carried = parseAuthoringExtras(prev as unknown as Record<string, unknown>, next.type)
  const base: Record<string, unknown> = { ...next }
  for (const key of GROUPED_ONLY_KEYS) delete base[key]
  delete base.summaryFormulas
  return { ...base, ...carried } as AuthoringDefinition
}

/** Set (or clear when empty / undefined) one extra on a definition. */
export function withExtra<K extends keyof AuthoringExtras>(
  definition: AuthoringDefinition,
  key: K,
  value: AuthoringExtras[K] | undefined,
): AuthoringDefinition {
  const next = { ...definition } as Record<string, unknown>
  const empty = value === undefined
    || value === null
    || (Array.isArray(value) && value.length === 0)
    || (typeof value === 'string' && value.trim() === '')
  if (empty) delete next[key]
  else next[key] = value
  return next as AuthoringDefinition
}

// ---------- Filter logic ----------

export type FilterLogicCheck = { ok: true } | { ok: false; message: string; position?: number }

/** Live validation of the filter logic input (empty logic = plain AND, always valid). */
export function checkFilterLogic(logic: string | undefined, filterCount: number, t: TranslateFn): FilterLogicCheck {
  if (!logic || !logic.trim()) return { ok: true }
  if (filterCount === 0) {
    return { ok: false, message: t('reports.authoring.filterLogic.noFilters', 'Add at least one filter before writing filter logic.') }
  }
  try {
    parseFilterLogic(logic, filterCount, { requireAll: true })
    return { ok: true }
  } catch (err) {
    if (!(err instanceof FilterLogicError)) throw err
    const message = t(`reports.authoring.filterLogic.error.${err.reason}`, err.message, {
      position: err.position !== undefined ? err.position + 1 : '',
      filter: err.filterNumber ?? '',
      count: filterCount,
    })
    return { ok: false, message, position: err.position }
  }
}

// ---------- Relative dates ----------

export type RelativeDateOp = (typeof RELATIVE_DATE_OPS)[number]

export function defaultRelativeDateFilter(field: string): RelativeDateFilter {
  return { kind: 'relative_date', field, op: 'within', anchor: 'today', offset: -30, unit: 'day' }
}

/** Normalised relative-date filter from picker values (offset clamped, integer). */
export function buildRelativeDateFilter(
  field: string,
  values: { op: string; anchor: string; offset: number | string; unit: string },
): RelativeDateFilter {
  const op = (RELATIVE_DATE_OPS as readonly string[]).includes(values.op) ? (values.op as RelativeDateFilter['op']) : 'within'
  const anchor = RELATIVE_DATE_ANCHORS.find((entry) => entry === values.anchor) ?? 'today'
  const unit = RELATIVE_DATE_UNITS.find((entry) => entry === values.unit) ?? 'day'
  const rawOffset = typeof values.offset === 'number' ? values.offset : Number(values.offset)
  const offset = Number.isFinite(rawOffset)
    ? Math.max(-RELATIVE_DATE_MAX_OFFSET, Math.min(RELATIVE_DATE_MAX_OFFSET, Math.trunc(rawOffset)))
    : 0
  return { kind: 'relative_date', field, op, anchor, offset, unit }
}

/** "within today −30 days" style summary for chips and notices. */
export function describeRelativeDate(filter: RelativeDateFilter, t: TranslateFn): string {
  const op = t(`reports.relativeDate.op.${filter.op}`, filter.op)
  const anchor = t(`reports.relativeDate.anchor.${filter.anchor}`, filter.anchor)
  const offset = filter.offset ?? 0
  if (!offset) return `${op} ${anchor}`
  const unit = t(`reports.relativeDate.unit.${filter.unit ?? 'day'}`, filter.unit ?? 'day')
  return `${op} ${anchor} ${offset > 0 ? '+' : '−'}${Math.abs(offset)} ${unit}`
}

// ---------- Computed fields ----------

export type ComputedFieldRow = {
  key: string
  labelKey: string
  label: string
  kind: string
  group: 'computed'
  filterable: false
  sortable: true
}

const FORMULA_FIELD_KIND: Record<FormulaKind, string> = {
  number: 'float',
  money: 'float',
  percent: 'float',
  date: 'date',
  text: 'text',
}

/** Buckets and row formulas as selectable builder fields (by alias). */
export function computedFieldRows(definition: Pick<AuthoringExtras, 'buckets' | 'formulas'>): ComputedFieldRow[] {
  const out: ComputedFieldRow[] = []
  for (const bucket of definition.buckets ?? []) {
    out.push({ key: bucket.alias, labelKey: bucket.alias, label: bucket.label?.trim() || bucket.alias, kind: 'text', group: 'computed', filterable: false, sortable: true })
  }
  for (const formula of definition.formulas ?? []) {
    out.push({ key: formula.alias, labelKey: formula.alias, label: formula.label?.trim() || formula.alias, kind: FORMULA_FIELD_KIND[formula.kind] ?? 'float', group: 'computed', filterable: false, sortable: true })
  }
  return out
}

/** Aliases already claimed (measures excluded) — used to keep new aliases unique. */
export function claimedAliases(definition: AuthoringExtras, except?: string): Set<string> {
  const out = new Set<string>()
  for (const bucket of definition.buckets ?? []) out.add(bucket.alias)
  for (const formula of definition.formulas ?? []) out.add(formula.alias)
  for (const formula of definition.summaryFormulas ?? []) out.add(formula.alias)
  if (except) out.delete(except)
  return out
}

/**
 * Follow a computed alias that was renamed (`replacement` string) or removed
 * (`null`) through columns, group keys, sorts and conditional formats.
 */
export function replaceAliasReferences(definition: AuthoringDefinition, alias: string, replacement: string | null): AuthoringDefinition {
  if (alias === replacement) return definition
  const next = { ...definition } as Record<string, unknown>
  const swap = (key: string) => {
    if (!Array.isArray(next[key])) return
    const list = next[key] as string[]
    next[key] = replacement === null
      ? list.filter((entry) => entry !== alias)
      : list.map((entry) => (entry === alias ? replacement : entry))
  }
  swap('fields')
  swap('groupBy')
  swap('rows')
  swap('cols')
  if (Array.isArray(next.sort)) {
    const sort = next.sort as Array<{ field: string; dir: string }>
    next.sort = replacement === null
      ? sort.filter((entry) => entry.field !== alias)
      : sort.map((entry) => (entry.field === alias ? { ...entry, field: replacement } : entry))
  }
  if (Array.isArray(next.measures)) {
    const measures = next.measures as MeasureExpr[]
    next.measures = replacement === null
      ? measures.filter((measure) => measure.field !== alias)
      : measures.map((measure) => (measure.field === alias ? { ...measure, field: replacement } : measure))
  }
  const pivotValue = next.value as MeasureExpr | null | undefined
  if (pivotValue && pivotValue.field === alias) next.value = replacement === null ? null : { ...pivotValue, field: replacement }
  const chart = next.chart as { xField?: string } | undefined
  if (chart && chart.xField === alias) next.chart = { ...chart, xField: replacement ?? '' }
  if (Array.isArray(next.filters)) {
    const filters = next.filters as AuthoringFilter[]
    if (replacement === null) {
      const kept = filters.filter((filter) => filter.field !== alias)
      if (kept.length !== filters.length) {
        next.filters = kept
        delete next.filterLogic
      }
    } else {
      next.filters = filters.map((filter) => (filter.field === alias ? { ...filter, field: replacement } : filter))
    }
  }
  if (replacement !== null && Array.isArray(next.buckets)) {
    next.buckets = (next.buckets as BucketDef[]).map((bucket) => (bucket.field === alias ? { ...bucket, field: replacement } : bucket))
  }
  for (const key of ['columnFormats', 'granularity'] as const) {
    const map = next[key] as Record<string, unknown> | undefined
    if (!map || !(alias in map)) continue
    const copy = { ...map }
    const entry = copy[alias]
    delete copy[alias]
    if (replacement !== null) copy[replacement] = entry
    if (Object.keys(copy).length) next[key] = copy
    else delete next[key]
  }
  if (Array.isArray(next.conditionalFormats)) {
    const formats = (next.conditionalFormats as ConditionalFormat[])
      .filter((entry) => replacement !== null || entry.column !== alias)
      .map((entry) => (entry.column === alias && replacement !== null ? { ...entry, column: replacement } : entry))
    if (formats.length) next.conditionalFormats = formats
    else delete next.conditionalFormats
  }
  return next as AuthoringDefinition
}

/**
 * Places of the report that use a computed field (zones, measures, chart
 * axis, sort, filters, conditional formats, buckets built on it). Deleting
 * a field with references asks for confirmation, then strips them.
 */
export function computedFieldReferenceCount(definition: AuthoringDefinition, alias: string): number {
  const record = definition as unknown as Record<string, unknown>
  let count = 0
  for (const key of ['fields', 'groupBy', 'rows', 'cols']) {
    const list = record[key]
    if (Array.isArray(list)) count += (list as string[]).filter((entry) => entry === alias).length
  }
  const countWhere = <T>(list: unknown, match: (entry: T) => boolean) => (Array.isArray(list) ? (list as T[]).filter(match).length : 0)
  count += countWhere<{ field: string }>(record.sort, (entry) => entry.field === alias)
  count += countWhere<MeasureExpr>(record.measures, (measure) => measure.field === alias)
  count += countWhere<AuthoringFilter>(record.filters, (filter) => filter.field === alias)
  count += countWhere<ConditionalFormat>(record.conditionalFormats, (entry) => entry.column === alias)
  count += countWhere<BucketDef>(record.buckets, (bucket) => bucket.field === alias)
  const pivotValue = record.value as MeasureExpr | null | undefined
  if (pivotValue?.field === alias) count += 1
  const chart = record.chart as { xField?: string } | undefined
  if (chart?.xField === alias && !(Array.isArray(record.groupBy) && (record.groupBy as string[]).includes(alias))) count += 1
  return count
}

/** Remove a computed field and every reference to it (buckets built on a removed formula go too). */
export function removeComputedField(
  definition: AuthoringDefinition,
  kind: 'buckets' | 'formulas' | 'summaryFormulas',
  alias: string,
): AuthoringDefinition {
  const list = (definition[kind] ?? []) as Array<{ alias: string }>
  let next = withExtra(definition, kind, list.filter((item) => item.alias !== alias) as never)
  next = replaceAliasReferences(next, alias, null)
  const dependents = (next.buckets ?? []).filter((bucket) => bucket.field === alias).map((bucket) => bucket.alias)
  for (const dependent of dependents) next = removeComputedField(next, 'buckets', dependent)
  return next
}

export type BucketDraft = {
  alias: string
  label: string
  field: string
  kind: 'ranges' | 'values'
  ranges: Array<{ upTo: string; label: string }>
  groups: Array<{ label: string; values: string }>
  otherLabel: string
}

export function emptyBucketDraft(field = ''): BucketDraft {
  return { alias: '', label: '', field, kind: 'ranges', ranges: [{ upTo: '', label: '' }], groups: [{ label: '', values: '' }], otherLabel: '' }
}

export function bucketToDraft(bucket: BucketDef): BucketDraft {
  return {
    alias: bucket.alias,
    label: bucket.label ?? '',
    field: bucket.field,
    kind: bucket.kind,
    ranges: bucket.ranges?.length ? bucket.ranges.map((range) => ({ upTo: String(range.upTo), label: range.label })) : [{ upTo: '', label: '' }],
    groups: bucket.groups?.length ? bucket.groups.map((group) => ({ label: group.label, values: group.values.join(', ') })) : [{ label: '', values: '' }],
    otherLabel: bucket.otherLabel ?? '',
  }
}

export type BucketDraftIssue =
  | 'alias_required'
  | 'alias_invalid'
  | 'alias_taken'
  | 'field_required'
  | 'ranges_required'
  | 'range_invalid'
  | 'ranges_order'
  | 'groups_required'
  | 'group_invalid'

/** A bucket definition from the editor draft, or the first problem with it. */
export function bucketFromDraft(
  draft: BucketDraft,
  taken: ReadonlySet<string>,
): { ok: true; bucket: BucketDef } | { ok: false; issue: BucketDraftIssue } {
  const alias = draft.alias.trim()
  if (!alias) return { ok: false, issue: 'alias_required' }
  if (!COMPUTED_ALIAS_PATTERN.test(alias)) return { ok: false, issue: 'alias_invalid' }
  if (taken.has(alias)) return { ok: false, issue: 'alias_taken' }
  if (!draft.field) return { ok: false, issue: 'field_required' }
  const bucket: BucketDef = { alias, field: draft.field, kind: draft.kind }
  if (draft.label.trim()) bucket.label = draft.label.trim()
  if (draft.otherLabel.trim()) bucket.otherLabel = draft.otherLabel.trim()
  if (draft.kind === 'ranges') {
    const ranges = draft.ranges.filter((range) => range.upTo.trim() !== '' || range.label.trim() !== '')
    if (!ranges.length) return { ok: false, issue: 'ranges_required' }
    const parsed: NonNullable<BucketDef['ranges']> = []
    for (const range of ranges) {
      const upTo = Number(range.upTo.trim().replace(',', '.'))
      if (range.upTo.trim() === '' || !Number.isFinite(upTo) || !range.label.trim()) return { ok: false, issue: 'range_invalid' }
      if (parsed.length && upTo <= parsed[parsed.length - 1].upTo) return { ok: false, issue: 'ranges_order' }
      parsed.push({ upTo, label: range.label.trim() })
    }
    bucket.ranges = parsed
  } else {
    const groups = draft.groups.filter((group) => group.label.trim() !== '' || group.values.trim() !== '')
    if (!groups.length) return { ok: false, issue: 'groups_required' }
    const parsed: NonNullable<BucketDef['groups']> = []
    for (const group of groups) {
      const values = group.values.split(',').map((value) => value.trim()).filter((value) => value.length > 0)
      if (!group.label.trim() || values.length === 0) return { ok: false, issue: 'group_invalid' }
      parsed.push({ label: group.label.trim(), values })
    }
    bucket.groups = parsed
  }
  return { ok: true, bucket }
}

export type FormulaDraft = { alias: string; label: string; kind: FormulaKind; expr: string }

export function emptyFormulaDraft(): FormulaDraft {
  return { alias: '', label: '', kind: 'number', expr: '' }
}

export type FormulaDraftIssue = 'alias_required' | 'alias_invalid' | 'alias_taken' | 'expr_required'

export function formulaFromDraft(
  draft: FormulaDraft,
  taken: ReadonlySet<string>,
): { ok: true; formula: FormulaDef } | { ok: false; issue: FormulaDraftIssue } {
  const alias = draft.alias.trim()
  if (!alias) return { ok: false, issue: 'alias_required' }
  if (!COMPUTED_ALIAS_PATTERN.test(alias)) return { ok: false, issue: 'alias_invalid' }
  if (taken.has(alias)) return { ok: false, issue: 'alias_taken' }
  const expr = draft.expr.trim()
  if (!expr) return { ok: false, issue: 'expr_required' }
  const formula: FormulaDef = { alias, expr, kind: draft.kind }
  if (draft.label.trim()) formula.label = draft.label.trim()
  return { ok: true, formula }
}

/** Body for `POST /api/reports/formulas/validate`. */
export function buildFormulaValidateBody(args: {
  datasetId: string
  expr: string
  scope: 'row' | 'summary'
  kind?: FormulaKind
  measures?: ReadonlyArray<{ field: string; aggregation: string; alias?: string }>
  summaryAliases?: readonly string[]
}): Record<string, unknown> {
  const body: Record<string, unknown> = { datasetId: args.datasetId, expr: args.expr, scope: args.scope }
  if (args.kind) body.kind = args.kind
  if (args.scope === 'summary') {
    body.measures = (args.measures ?? []).map((measure) => ({
      field: measure.field,
      aggregation: measure.aggregation,
      ...(measure.alias ? { alias: measure.alias } : {}),
    }))
    if (args.summaryAliases?.length) body.summaryAliases = [...args.summaryAliases]
  }
  return body
}

export type FormulaValidation =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'valid'; type: string }
  | { status: 'invalid'; message: string; position?: number }

/** Reads the validate endpoint answer into an editor state. */
export function readFormulaValidation(ok: boolean, body: unknown, fallback: string): FormulaValidation {
  if (!isRecord(body)) return { status: 'invalid', message: fallback }
  if (ok && body.ok === true) return { status: 'valid', type: typeof body.type === 'string' ? body.type : '' }
  const error = isRecord(body.error) ? body.error : null
  const message = error && typeof error.message === 'string' ? error.message : fallback
  const position = error && typeof error.position === 'number' ? error.position : undefined
  return { status: 'invalid', message, ...(position !== undefined ? { position } : {}) }
}

// ---------- Conditional formats ----------

export type ConditionalRuleDraft = { op: ConditionalFormatRule['op']; value: string; to: string; tone: ConditionalFormatRule['tone'] }

export const CONDITIONAL_OPS: ReadonlyArray<ConditionalFormatRule['op']> = ['gt', 'gte', 'lt', 'lte', 'eq', 'ne', 'between', 'is_null', 'is_not_null']
export { CONDITIONAL_FORMAT_TONES }

function scalarFromInput(raw: string): string | number | undefined {
  const text = raw.trim()
  if (!text) return undefined
  const numeric = Number(text.replace(',', '.'))
  return /^-?\d+([.,]\d+)?$/.test(text) && Number.isFinite(numeric) ? numeric : text
}

function scalarToInput(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

export function ruleToDraft(rule: ConditionalFormatRule): ConditionalRuleDraft {
  if (rule.op === 'between') {
    const range = isRecord(rule.value) ? rule.value : {}
    return { op: rule.op, value: scalarToInput(range.from), to: scalarToInput(range.to), tone: rule.tone }
  }
  return { op: rule.op, value: scalarToInput(rule.value), to: '', tone: rule.tone }
}

/** Rules from the editor drafts; incomplete rules are dropped, at most 3 kept. */
export function rulesFromDrafts(drafts: readonly ConditionalRuleDraft[]): ConditionalFormatRule[] {
  const out: ConditionalFormatRule[] = []
  for (const draft of drafts) {
    if (draft.op === 'is_null' || draft.op === 'is_not_null') {
      out.push({ op: draft.op, tone: draft.tone })
    } else if (draft.op === 'between') {
      const from = scalarFromInput(draft.value)
      const to = scalarFromInput(draft.to)
      if (from === undefined && to === undefined) continue
      out.push({ op: 'between', value: { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }, tone: draft.tone })
    } else {
      const value = scalarFromInput(draft.value)
      if (value === undefined) continue
      out.push({ op: draft.op, value, tone: draft.tone })
    }
    if (out.length >= CONDITIONAL_FORMAT_MAX_RULES) break
  }
  return out
}

/** Replace (or remove, with no rules) one column's conditional format. */
export function setConditionalFormat(
  formats: readonly ConditionalFormat[] | undefined,
  column: string,
  rules: readonly ConditionalFormatRule[],
): ConditionalFormat[] {
  const rest = (formats ?? []).filter((entry) => entry.column !== column)
  return rules.length ? [...rest, { column, rules: rules.slice(0, CONDITIONAL_FORMAT_MAX_RULES) }] : rest
}

// ---------- Cross filters ----------

export function emptyCrossFilter(relation: string): CrossFilter {
  return { relation, with: true }
}

/** Literal / relative-date conditions only (the server rejects other kinds in cross filters). */
export type CrossFilterCondition = Extract<FilterExpr, { kind: 'literal' }> | RelativeDateFilter

export function crossFilterConditions(filter: CrossFilter): CrossFilterCondition[] {
  return (filter.filters ?? []).filter((entry): entry is CrossFilterCondition => entry.kind === 'literal' || entry.kind === 'relative_date')
}

// ---------- Grouped results ----------

export type RollupRowInfo = { kind: 'detail' } | { kind: 'subtotal'; level: number } | { kind: 'total' }

export function rollupRowInfo(row: Record<string, unknown>): RollupRowInfo {
  const level = row._level
  if (typeof level !== 'number' || level === 0) return { kind: 'detail' }
  if (level < 0) return { kind: 'total' }
  return { kind: 'subtotal', level }
}

/** Collapse id of the group a subtotal row closes (prefix of `level` group keys). */
export function subtotalGroupId(row: Record<string, unknown>, groupKeys: readonly string[], level: number): string {
  return `${level}:${JSON.stringify(groupKeys.slice(0, level).map((key) => row[key] ?? null))}`
}

/** Whether a row sits inside a collapsed subtotal group (the subtotal row itself stays visible). */
export function isRowCollapsed(
  row: Record<string, unknown>,
  groupKeys: readonly string[],
  collapsed: ReadonlySet<string>,
): boolean {
  if (collapsed.size === 0) return false
  const info = rollupRowInfo(row)
  if (info.kind === 'total') return false
  const ownLevel = info.kind === 'subtotal' ? info.level : groupKeys.length
  for (let level = 1; level < ownLevel; level += 1) {
    if (collapsed.has(subtotalGroupId(row, groupKeys, level))) return true
  }
  return false
}

/** Body of `POST /api/reports/reports/:id/run` (drill, grouped Details rows and paging). */
export function buildRunRequestBody(args: {
  mode: 'sync' | 'async'
  params: Record<string, unknown>
  drill?: readonly DrillFilter[]
  details?: boolean
  cursor?: string | null
  refresh?: boolean
}): Record<string, unknown> {
  const body: Record<string, unknown> = { mode: args.mode, tier: 'run', timeZone: browserTimeZone() }
  if (args.cursor) body.cursor = args.cursor
  body.params = args.params
  if (args.drill && args.drill.length) body.drill = [...args.drill]
  if (args.details) body.details = true
  if (args.refresh) body.refresh = true
  return body
}

/** Whether a definition can show grouped Details rows (a grouped report with Details fields). */
export function hasGroupDetails(definition: { type: string; fields?: readonly string[] } | null | undefined): boolean {
  return definition?.type === 'grouped' && Array.isArray(definition.fields) && definition.fields.length > 0
}

/** `?details=1` of the report URL: the result shows the grouped Details rows. */
export function readDetailsParam(search: string): boolean {
  return new URLSearchParams(search).get('details') === '1'
}

/** The report URL with `?details=1` set or removed (other query parameters kept). */
export function withDetailsParam(pathname: string, search: string, details: boolean): string {
  const params = new URLSearchParams(search)
  if (details) params.set('details', '1')
  else params.delete('details')
  const query = params.toString()
  return query ? `${pathname}?${query}` : pathname
}

/** Label for a builder field row: author label (computed / joined) or the translated label key. */
export function builderFieldLabel(field: { key: string; labelKey: string; label?: string }, t: TranslateFn): string {
  return field.label ?? t(field.labelKey, field.key)
}
