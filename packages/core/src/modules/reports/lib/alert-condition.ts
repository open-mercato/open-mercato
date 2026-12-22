import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { measureAlias } from '@open-mercato/shared/modules/reports/dsl'
import { definitionMeasures } from './columns'
import { summaryFormulasOf } from './authoring'
import type { AlertChannel, AlertCondition } from '../data/validators'

/**
 * Conditional alerts (spec 8): a schedule with `condition_json` sends only
 * when the condition on a summary measure holds for the recipient's own
 * result. The decision is pure; state (the previous run's values and whether
 * the condition already held) is kept per run identity in
 * `reports_schedules.last_condition_value`.
 */

/**
 * `field` is the measured dataset field (absent for summary formulas);
 * `customAlias` is true when the author named the measure.
 */
export type AlertMeasureInfo = { alias: string; aggregation?: string; field?: string; customAlias?: boolean }

/** Measures a condition may reference: measure aliases and summary formula aliases. */
export function alertMeasuresOf(definition: ReportDefinition): AlertMeasureInfo[] {
  if (definition.type === 'flat_list' || definition.type === 'pivot') return []
  const out: AlertMeasureInfo[] = []
  const seen = new Set<string>()
  for (const measure of definitionMeasures(definition)) {
    const alias = measureAlias(measure)
    if (seen.has(alias)) continue
    seen.add(alias)
    out.push({ alias, aggregation: measure.aggregation, field: measure.field, customAlias: Boolean(measure.alias?.trim()) })
  }
  for (const formula of summaryFormulasOf(definition)) {
    if (seen.has(formula.alias)) continue
    seen.add(formula.alias)
    out.push({ alias: formula.alias })
  }
  return out
}

export type AlertConditionIssue = 'report_not_aggregated' | 'unknown_measure'

/** Save-time check: the report is aggregated (not pivot) and the measure is one of its outputs. */
export function validateAlertCondition(condition: AlertCondition, definition: ReportDefinition): AlertConditionIssue | null {
  const measures = alertMeasuresOf(definition)
  if (!measures.length) return 'report_not_aggregated'
  if (!measures.some((measure) => measure.alias === condition.measure)) return 'unknown_measure'
  return null
}

export function alertChannels(condition: Pick<AlertCondition, 'channels'> | null | undefined): AlertChannel[] {
  return condition?.channels?.length ? condition.channels : ['email', 'in_app']
}

/** Previous-run state of one run identity. */
export type AlertIdentityState = {
  /** Observed value per evaluated row key (`__total` for the total scope). */
  values: Record<string, number | null>
  /** The condition held on that run. */
  met: boolean
  at: string
}

export type AlertState = Record<string, AlertIdentityState>

export const TOTAL_KEY = '__total'
const MAX_STORED_GROUPS = 1000

export type AlertEvaluation = {
  /** The condition holds now. */
  met: boolean
  /** Send now: met, and not suppressed by notify-once. */
  triggered: boolean
  /** Suppressed because it already held on the previous run (`notifyOnce`). */
  suppressed: boolean
  /** Value that decided the outcome (total, or the first matching group). */
  observed: number | null
  /** Groups that matched (group scopes). */
  matchedGroups: number
  /** State to store for this identity. */
  state: AlertIdentityState
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

function compareOp(op: AlertCondition['op'], actual: number, expected: number): boolean {
  switch (op) {
    case '>':
      return actual > expected
    case '>=':
      return actual >= expected
    case '<':
      return actual < expected
    case '<=':
      return actual <= expected
    case '=':
      return Math.abs(actual - expected) < 1e-9
    case 'changed_by_pct':
      return false
  }
}

/** Does one value satisfy the condition (given the previous value of the same row key)? */
export function valueMatches(condition: Pick<AlertCondition, 'op' | 'value' | 'compareTo'>, current: number | null, previous: number | null | undefined): boolean {
  if (current === null) return false
  if (condition.op === 'changed_by_pct') {
    if (previous === null || previous === undefined) return false
    if (previous === 0) return current !== 0
    return (Math.abs(current - previous) / Math.abs(previous)) * 100 >= condition.value
  }
  if (condition.compareTo === 'previous_run') {
    if (previous === null || previous === undefined) return false
    return compareOp(condition.op, current, previous)
  }
  return compareOp(condition.op, current, condition.value)
}

type ResultRow = Record<string, unknown>

function isDetailRow(row: ResultRow): boolean {
  if (row._other === true) return false
  return typeof row._level !== 'number' || row._level === 0
}

function groupKeyOf(row: ResultRow, groupKeys: readonly string[]): string {
  return JSON.stringify(groupKeys.map((key) => row[key] ?? null))
}

/**
 * The report total of `measure`: the grand-total row when the result carries
 * one (summary reports, grouped reports with a grand total), the single row of
 * a one-row result, else combined from the group rows for additive or
 * order-based aggregations (`count` / `sum` → sum, `min` / `max`). `avg`,
 * `count_distinct` and formulas over several groups have no total (null).
 */
export function totalOf(rows: readonly ResultRow[], measure: AlertMeasureInfo): number | null {
  const grand = rows.find((row) => row._level === -1)
  if (grand) return toNumber(grand[measure.alias])
  const detail = rows.filter(isDetailRow)
  if (detail.length === 0) return measure.aggregation === 'count' || measure.aggregation === 'sum' ? 0 : null
  if (detail.length === 1) return toNumber(detail[0][measure.alias])
  const values = detail.map((row) => toNumber(row[measure.alias])).filter((value): value is number => value !== null)
  switch (measure.aggregation) {
    case 'count':
    case 'sum':
      return values.reduce((sum, value) => sum + value, 0)
    case 'min':
      return values.length ? Math.min(...values) : null
    case 'max':
      return values.length ? Math.max(...values) : null
    default:
      return null
  }
}

export type AlertEvaluationInput = {
  condition: AlertCondition
  measure: AlertMeasureInfo
  rows: readonly ResultRow[]
  /** Group-key columns of the result (empty for summary reports). */
  groupKeys: readonly string[]
  previous?: AlertIdentityState | null
  now?: Date
}

export function evaluateAlertCondition(input: AlertEvaluationInput): AlertEvaluation {
  const { condition, measure, previous } = input
  const scope = condition.scope ?? 'total'
  const at = (input.now ?? new Date()).toISOString()
  const values: Record<string, number | null> = {}
  let met: boolean
  let observed: number | null = null
  let matchedGroups = 0
  if (scope === 'total' || input.groupKeys.length === 0) {
    const total = totalOf(input.rows, measure)
    values[TOTAL_KEY] = total
    observed = total
    met = valueMatches(condition, total, previous?.values?.[TOTAL_KEY])
    matchedGroups = met ? 1 : 0
  } else {
    const detail = input.rows.filter(isDetailRow)
    let all = detail.length > 0
    for (const row of detail) {
      const key = groupKeyOf(row, input.groupKeys)
      const current = toNumber(row[measure.alias])
      if (Object.keys(values).length < MAX_STORED_GROUPS) values[key] = current
      const hit = valueMatches(condition, current, previous?.values?.[key])
      if (hit) {
        matchedGroups += 1
        if (observed === null) observed = current
      } else all = false
    }
    met = scope === 'any_group' ? matchedGroups > 0 : all
  }
  const suppressed = met && condition.notifyOnce === true && previous?.met === true
  return { met, triggered: met && !suppressed, suppressed, observed, matchedGroups, state: { values, met, at } }
}

/** Read the stored state map defensively. */
export function readAlertState(raw: unknown): AlertState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: AlertState = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const entry = value as Partial<AlertIdentityState>
    out[key] = {
      values: entry.values && typeof entry.values === 'object' ? (entry.values as Record<string, number | null>) : {},
      met: entry.met === true,
      at: typeof entry.at === 'string' ? entry.at : '',
    }
  }
  return out
}
