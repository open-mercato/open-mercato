import { parseBucketDate } from './bucketDate'
import type { FirstDayOfWeek } from '@open-mercato/shared/lib/date-locale/types'
import type { DateGranularity } from '@open-mercato/shared/modules/analytics'
import { analyzeProcessBehavior, type ProcessBehaviorResult } from '@open-mercato/shared/lib/analytics/processBehavior'
import { resolveDateRange } from '@open-mercato/ui/backend/date-range'
import type { KpiSignal } from '@open-mercato/ui/backend/charts'
import type { WidgetDataRequest, WidgetDataResponse } from '../services/widgetDataService'

export type KpiSignalMode = 'xmr' | 'delta'

export const KPI_SIGNAL_MODES: readonly KpiSignalMode[] = ['xmr', 'delta']

export function isKpiSignalMode(value: unknown): value is KpiSignalMode {
  return typeof value === 'string' && (KPI_SIGNAL_MODES as readonly string[]).includes(value)
}

export type KpiSeriesBuckets = {
  values: number[]
  /** Offset into values when the first displayed period starts before the selected range. */
  completeStartIndex: number
  completeCount: number
}

type SeriesWindow = { from: Date; to: Date; granularity: DateGranularity; weekStartsOn?: FirstDayOfWeek }
export type SeriesCalendar = { now?: Date; weekStartsOn?: FirstDayOfWeek }

const DAY_MS = 86_400_000

function toIsoDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function parseIsoDay(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`)
}

export function startOfBucket(date: Date, granularity: DateGranularity, weekStartsOn: FirstDayOfWeek = 1): Date {
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  switch (granularity) {
    case 'week': {
      const weekday = (date.getUTCDay() - weekStartsOn + 7) % 7
      return new Date(Date.UTC(year, month, date.getUTCDate() - weekday))
    }
    case 'month':
      return new Date(Date.UTC(year, month, 1))
    case 'quarter':
      return new Date(Date.UTC(year, Math.floor(month / 3) * 3, 1))
    case 'year':
      return new Date(Date.UTC(year, 0, 1))
    case 'day':
    default:
      return new Date(Date.UTC(year, month, date.getUTCDate()))
  }
}

export function nextBucket(date: Date, granularity: DateGranularity): Date {
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  switch (granularity) {
    case 'week':
      return new Date(date.getTime() + 7 * DAY_MS)
    case 'month':
      return new Date(Date.UTC(year, month + 1, 1))
    case 'quarter':
      return new Date(Date.UTC(year, month + 3, 1))
    case 'year':
      return new Date(Date.UTC(year + 1, 0, 1))
    case 'day':
    default:
      return new Date(date.getTime() + DAY_MS)
  }
}

// Presets use local calendar dates. SQL group keys carry those dates at UTC midnight.
function calendarDay(date: Date): Date {
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
}

export function resolveSeriesWindow(request: WidgetDataRequest, { weekStartsOn, now }: SeriesCalendar = {}): SeriesWindow | null {
  const granularity = request.groupBy?.granularity
  const dateRange = request.dateRange
  if (!granularity || !dateRange || request.groupBy?.field !== dateRange.field) return null
  if ('preset' in dateRange) {
    const range = resolveDateRange(dateRange.preset, now, { weekStartsOn })
    return {
      from: calendarDay(range.start),
      to: calendarDay(range.end),
      granularity,
      weekStartsOn,
    }
  }
  return { from: parseIsoDay(dateRange.from), to: parseIsoDay(dateRange.to), granularity, weekStartsOn }
}

/**
 * Keep clipped buckets for charts and exports. Only periods wholly inside the requested
 * window and finished before today contribute to facts and process limits.
 */
export function buildSeriesBuckets(
  response: Pick<WidgetDataResponse, 'data'>,
  window: SeriesWindow,
  options: { fillMissing: boolean; now?: Date },
): KpiSeriesBuckets & { starts: Date[] } {
  const byBucket = new Map<string, number>()
  for (const item of response.data) {
    if (item.value === null && !options.fillMissing) continue
    const date = parseBucketDate(item.groupKey)
    if (!date) continue
    const key = toIsoDay(startOfBucket(date, window.granularity, window.weekStartsOn))
    byBucket.set(key, (byBucket.get(key) ?? 0) + (item.value ?? 0))
  }

  const today = calendarDay(options.now ?? new Date())
  const starts: Date[] = []
  const values: number[] = []
  let completeCount = 0
  let cursor = startOfBucket(window.from, window.granularity, window.weekStartsOn)
  while (cursor <= window.to && cursor <= today) {
    const next = nextBucket(cursor, window.granularity)
    const key = toIsoDay(cursor)
    const value = byBucket.get(key)
    if (value !== undefined || options.fillMissing) {
      starts.push(cursor)
      values.push(value ?? 0)
      if (cursor >= window.from && next <= today && next.getTime() - DAY_MS <= window.to.getTime()) completeCount++
    }
    cursor = next
  }
  // An average with no observations in the clipped first period has no leading point to skip.
  const completeStartIndex = starts[0] && starts[0] < window.from ? 1 : 0
  return { starts, values, completeStartIndex, completeCount }
}

export function analyzeKpiSeries(buckets: KpiSeriesBuckets): ProcessBehaviorResult {
  const { values, completeStartIndex, completeCount } = buckets
  const result = analyzeProcessBehavior(values.slice(completeStartIndex, completeStartIndex + completeCount))
  if (!completeStartIndex) return result
  return {
    ...result,
    outsideIndexes: result.outsideIndexes.map((index) => index + completeStartIndex),
    signalIndexes: result.signalIndexes.map((index) => index + completeStartIndex),
  }
}

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string

export function toKpiSignal(
  result: ProcessBehaviorResult,
  buckets: KpiSeriesBuckets,
  t: Translate,
  formatValue: (value: number) => string,
): KpiSignal | undefined {
  if (result.status === 'insufficient' || result.centre === null || result.lower === null || result.upper === null) {
    return undefined
  }
  const band = { lower: result.lower, upper: result.upper, centre: result.centre }
  // The tooltip states the measured limits only; the badge label already names what was found.
  const limits = t(
    'dashboards.analytics.signal.limits',
    'Typical range {lower} – {upper}, average {centre}, from {count} complete periods',
    { lower: formatValue(result.lower), upper: formatValue(result.upper), centre: formatValue(result.centre), count: buckets.completeCount },
  )
  const highlightIndexes = Array.from(new Set([...result.outsideIndexes, ...result.signalIndexes])).sort((left, right) => left - right)
  // Sparkline needs the position at which the dotted tail begins, including the leading point.
  const base = { band, completeCount: buckets.completeStartIndex + buckets.completeCount, highlightIndexes }
  if (result.status === 'routine') {
    return {
      ...base,
      variant: 'neutral',
      label: t('dashboards.analytics.signal.routine', 'Within normal range'),
      description: limits,
    }
  }
  const up = result.direction === 'up'
  if (result.status === 'shift') {
    return {
      ...base,
      variant: up ? 'success' : 'warning',
      kind: up ? 'shift-up' : 'shift-down',
      label: up
        ? t('dashboards.analytics.signal.shiftUp', 'Sustained rise')
        : t('dashboards.analytics.signal.shiftDown', 'Sustained drop'),
      description: limits,
    }
  }
  return {
    ...base,
    variant: up ? 'success' : 'error',
    kind: up ? 'spike-up' : 'spike-down',
    label: up
      ? t('dashboards.analytics.signal.spikeUp', 'Unusual high')
      : t('dashboards.analytics.signal.spikeDown', 'Unusual low'),
    description: limits,
  }
}

export type ResolvedKpiSignal = KpiSeriesBuckets & {
  starts: Date[]
  granularity: DateGranularity
  signal?: KpiSignal
}

export function resolveKpiSignal(
  response: WidgetDataResponse | undefined,
  request: WidgetDataRequest,
  options: SeriesCalendar & { fillMissing: boolean; t: Translate; formatValue: (value: number) => string },
): ResolvedKpiSignal | undefined {
  if (!response) return undefined
  const window = resolveSeriesWindow(request, options)
  if (!window) return undefined
  const buckets = buildSeriesBuckets(response, window, { fillMissing: options.fillMissing, now: options.now })
  return {
    ...buckets,
    granularity: window.granularity,
    signal: toKpiSignal(analyzeKpiSeries(buckets), buckets, options.t, options.formatValue),
  }
}
