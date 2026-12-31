import { measureAlias, type FilterExpr, type MeasureExpr, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { DashboardTileInput } from '../data/validators'

/**
 * Pure helpers for the dashboards v2 tile kinds (spec 5 §2): metric targets,
 * threshold tones, gauge geometry and the date shift a metric comparison runs.
 */

export type DashboardTone = 'success' | 'warning' | 'error' | 'neutral'
export type Threshold = { upTo: number | null; tone: DashboardTone }
export type MetricComparison = 'previous_period' | 'same_period_last_year' | 'none'

/**
 * Tone of `value` against ordered thresholds: the first threshold whose
 * `upTo` is at least the value wins; `upTo: null` is the open upper band.
 * Thresholds are sorted by `upTo` first, so authoring order does not matter.
 */
export function resolveTone(value: number | null | undefined, thresholds: readonly Threshold[] | undefined): DashboardTone {
  if (value === null || value === undefined || !Number.isFinite(value) || !thresholds?.length) return 'neutral'
  const ordered = [...thresholds].sort((a, b) => {
    if (a.upTo === null) return 1
    if (b.upTo === null) return -1
    return a.upTo - b.upTo
  })
  for (const threshold of ordered) {
    if (threshold.upTo === null || value <= threshold.upTo) return threshold.tone
  }
  return 'neutral'
}

/**
 * A threshold or band as a value range, for showing the author what each one
 * covers. Ranges follow `resolveTone`: a band covers values above the previous
 * band's `upTo` up to and including its own. A range no band covers (above the
 * highest `upTo` when no band is open-ended) comes last with `covered: false`.
 * `from` / `to` are null where the range is open; `bounds` closes the ends of
 * a gauge dial.
 */
export type ThresholdRange = { from: number | null; to: number | null; tone: DashboardTone; covered: boolean }

export function thresholdRanges(
  thresholds: readonly Threshold[] | undefined,
  bounds?: { min: number; max: number },
): ThresholdRange[] {
  const ordered = sortThresholds(thresholds ?? [])
  const ranges: ThresholdRange[] = []
  let from: number | null = bounds ? bounds.min : null
  for (const threshold of ordered) {
    const to = threshold.upTo === null ? (bounds ? bounds.max : null) : bounds ? Math.min(bounds.max, threshold.upTo) : threshold.upTo
    if (to !== null && from !== null && to <= from) continue
    ranges.push({ from, to, tone: threshold.tone, covered: true })
    if (threshold.upTo === null || to === null) return ranges
    from = to
    if (bounds && from >= bounds.max) return ranges
  }
  if (ranges.length === 0) return []
  ranges.push({ from, to: bounds ? bounds.max : null, tone: 'neutral', covered: false })
  return ranges
}

function sortThresholds(thresholds: readonly Threshold[]): Threshold[] {
  return [...thresholds].sort((a, b) => {
    if (a.upTo === null) return 1
    if (b.upTo === null) return -1
    return a.upTo - b.upTo
  })
}

/** Measures a report definition exposes, keyed by alias. */
export function definitionMeasures(definition: ReportDefinition): MeasureExpr[] {
  switch (definition.type) {
    case 'grouped':
    case 'summary':
      return definition.measures
    case 'chart':
      return definition.measures ?? []
    case 'pivot':
      return [definition.value]
    case 'flat_list':
      return []
  }
}

export function findMeasure(definition: ReportDefinition, alias: string): MeasureExpr | null {
  return definitionMeasures(definition).find((measure) => measureAlias(measure) === alias) ?? null
}

/**
 * The single aggregate a metric or gauge tile runs: the report's filters with
 * one measure and no grouping (`summary`). Throws when the alias is unknown.
 */
export function buildSingleMeasureDefinition(definition: ReportDefinition, alias: string, filters?: FilterExpr[]): ReportDefinition {
  const measure = findMeasure(definition, alias)
  if (!measure) throw new TileConfigError('measure_not_found', `Measure '${alias}' is not part of the report`)
  return {
    type: 'summary',
    measures: [{ ...measure, alias }],
    filters: filters ?? definition.filters,
    ...(filters === undefined && definition.filterLogic ? { filterLogic: definition.filterLogic } : {}),
    ...(definition.crossFilters?.length ? { crossFilters: definition.crossFilters } : {}),
    ...(definition.buckets?.length ? { buckets: definition.buckets } : {}),
    ...(definition.formulas?.length ? { formulas: definition.formulas } : {}),
  }
}

export class TileConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

/** First numeric value of a measure in a summary result. */
export function readMeasureValue(rows: readonly Record<string, unknown>[], alias: string): number | null {
  const raw = rows[0]?.[alias]
  if (raw === null || raw === undefined || raw === '') return null
  const value = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(value) ? value : null
}

/** Absolute and relative change of `current` against `previous` (`ratio` null when previous is 0 or missing). */
export function computeDelta(current: number | null, previous: number | null): { delta: number | null; ratio: number | null } {
  if (current === null || previous === null) return { delta: null, ratio: null }
  const delta = current - previous
  return { delta, ratio: previous === 0 ? null : delta / Math.abs(previous) }
}

/** Resolve a metric target (literal number or a dashboard/report parameter). */
export function resolveMetricTarget(
  target: NonNullable<DashboardTileInput['metric']>['target'] | undefined,
  params: Record<string, unknown>,
): number | null {
  if (!target) return null
  if (target.source === 'number') return target.value
  const raw = params[target.parameter]
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  return Number.isFinite(value) ? value : null
}

/** Position of `value` in `[min, max]` as a 0..1 fraction (clamped). */
export function gaugeFraction(value: number | null, min: number, max: number): number {
  if (value === null || !Number.isFinite(value) || max <= min) return 0
  return Math.min(1, Math.max(0, (value - min) / (max - min)))
}

/** One coloured band of a gauge dial, as fractions (0..1) of the arc, with the band's upper value. */
export type GaugeSegment = { from: number; to: number; upTo: number; tone: DashboardTone }

/**
 * The gauge dial split into its bands, in order. Each band runs from the end of
 * the previous one to its `upTo` (the last, `upTo: null`, to `max`), clamped to
 * `min..max`; a range the bands leave uncovered is neutral. Without bands the
 * dial is one neutral segment.
 */
export function gaugeSegments(min: number, max: number, bands: readonly Threshold[] | undefined): GaugeSegment[] {
  if (!(max > min)) return []
  const span = max - min
  const toFraction = (value: number) => Math.min(1, Math.max(0, (value - min) / span))
  const ordered = [...(bands ?? [])].sort((a, b) => {
    if (a.upTo === null) return 1
    if (b.upTo === null) return -1
    return a.upTo - b.upTo
  })
  const segments: GaugeSegment[] = []
  let from = 0
  for (const band of ordered) {
    const upTo = band.upTo === null ? max : Math.min(max, band.upTo)
    const to = toFraction(upTo)
    if (to > from) {
      segments.push({ from, to, upTo, tone: band.tone })
      from = to
    }
    if (from >= 1) break
  }
  if (from < 1) segments.push({ from, to: 1, upTo: max, tone: 'neutral' })
  return segments
}

// ---------- Period shift (metric comparison) ----------

export type IsoRange = { from: string; to: string }

function isMonthStart(date: Date): boolean {
  return date.getUTCDate() === 1 && date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0
}

function isMonthEnd(date: Date): boolean {
  const next = new Date(date.getTime() + 1)
  return isMonthStart(next)
}

/** Add whole months in UTC, clamping the day to the target month's length (Mar 31 − 1 month = Feb 28/29). */
export function addMonthsUtc(date: Date, months: number): Date {
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth() + months
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return new Date(Date.UTC(year, month, Math.min(date.getUTCDate(), lastDay), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()))
}

/**
 * Shift a date range for a metric comparison:
 * - `same_period_last_year`: both bounds one calendar year back.
 * - `previous_period`: a range made of whole calendar months moves back by its
 *   month count (Q2 → Q1, March → February); any other range moves back by its
 *   own duration so the two periods touch without overlapping.
 */
export function shiftRange(range: IsoRange, comparison: Exclude<MetricComparison, 'none'>): IsoRange | null {
  const from = new Date(range.from)
  const to = new Date(range.to)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) return null
  if (comparison === 'same_period_last_year') {
    const shiftedTo = isMonthEnd(to) ? new Date(addMonthsUtc(new Date(to.getTime() + 1), -12).getTime() - 1) : addMonthsUtc(to, -12)
    return { from: addMonthsUtc(from, -12).toISOString(), to: shiftedTo.toISOString() }
  }
  if (isMonthStart(from) && isMonthEnd(to)) {
    const end = new Date(to.getTime() + 1)
    const months = (end.getUTCFullYear() - from.getUTCFullYear()) * 12 + (end.getUTCMonth() - from.getUTCMonth())
    return { from: addMonthsUtc(from, -months).toISOString(), to: new Date(from.getTime() - 1).toISOString() }
  }
  const span = to.getTime() - from.getTime() + 1
  return { from: new Date(from.getTime() - span).toISOString(), to: new Date(to.getTime() - span).toISOString() }
}

function readRangeValue(value: unknown): IsoRange | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  return typeof record.from === 'string' && typeof record.to === 'string' ? { from: record.from, to: record.to } : null
}

/**
 * Shift every bound date range in already parameter-bound filters: a
 * `between` literal with `{ from, to }` and an `and` group of `gte` + `lte`
 * on the same field (how `date_range` filters bind). Returns `null` when no
 * date range was found, so the comparison cannot run (spec 5 §2: the date
 * filter must be a `date_range` parameter or filter).
 */
export function shiftDateFilters(filters: readonly FilterExpr[], comparison: Exclude<MetricComparison, 'none'>): FilterExpr[] | null {
  let shifted = 0
  const visit = (filter: FilterExpr): FilterExpr => {
    if (filter.kind === 'literal' && filter.op === 'between') {
      const range = readRangeValue(filter.value)
      const next = range ? shiftRange(range, comparison) : null
      if (next) {
        shifted += 1
        return { ...filter, value: next }
      }
      return filter
    }
    if (filter.kind === 'group') {
      const pair = filter.op === 'and' && filter.children.length === 2 ? readBoundPair(filter.children) : null
      if (pair) {
        const next = shiftRange({ from: pair.from, to: pair.to }, comparison)
        if (next) {
          shifted += 1
          return {
            kind: 'group',
            op: 'and',
            children: [
              { kind: 'literal', field: pair.field, op: 'gte', value: next.from },
              { kind: 'literal', field: pair.field, op: 'lte', value: next.to },
            ],
          }
        }
      }
      return { ...filter, children: filter.children.map(visit) }
    }
    return filter
  }
  const out = filters.map(visit)
  return shifted > 0 ? out : null
}

function readBoundPair(children: readonly FilterExpr[]): { field: string; from: string; to: string } | null {
  const [first, second] = children
  if (first?.kind !== 'literal' || second?.kind !== 'literal' || first.field !== second.field) return null
  const lower = first.op === 'gte' ? first : second.op === 'gte' ? second : null
  const upper = first.op === 'lte' ? first : second.op === 'lte' ? second : null
  if (!lower || !upper || typeof lower.value !== 'string' || typeof upper.value !== 'string') return null
  return { field: first.field, from: lower.value, to: upper.value }
}
