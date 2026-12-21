import type { WidgetDataRequest } from '../services/widgetDataService'
import { buildSeriesBuckets, resolveSeriesWindow, type SeriesCalendar } from './kpiSignal'

export type SeriesPoint = { groupKey: unknown; value: number | null }

/**
 * A time series lists only the buckets that have records, so a chart drawn from it skips quiet days and
 * stops at the last busy one. For totals and counts this lays the points onto every bucket of the requested
 * period, up to today, with zero where nothing happened. Averages, minimums and maximums are left alone: a
 * bucket without records has none, and zero would be a false value. Returns `null` when the request has no dated window.
 */
export function fillTimeSeriesGaps(points: SeriesPoint[], request: WidgetDataRequest, options: SeriesCalendar = {}): Array<{ groupKey: string; value: number }> | null {
  if (request.metric.aggregate !== 'count' && request.metric.aggregate !== 'sum') return null
  const window = resolveSeriesWindow(request, options)
  if (!window) return null
  const { starts, values } = buildSeriesBuckets({ data: points }, window, { fillMissing: true, now: options.now })
  return starts.map((date, index) => ({ groupKey: date.toISOString(), value: values[index] }))
}
