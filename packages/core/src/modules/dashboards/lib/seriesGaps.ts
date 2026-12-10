import { parseBucketDate } from './bucketDate'
import type { WidgetDataRequest } from '../services/widgetDataService'
import { nextBucket, resolveSeriesWindow, startOfBucket } from './kpiSignal'

export type SeriesPoint = { groupKey: unknown; value: number | null }

/**
 * A time series lists only the buckets that have records, so a chart drawn from it skips quiet days and
 * stops at the last busy one. For totals and counts this lays the points onto every bucket of the requested
 * period, up to today, with zero where nothing happened. Averages, minimums and maximums are left alone: a
 * bucket without records has none, and zero would be a false value. Returns `null` when the request has no dated window.
 */
export function fillTimeSeriesGaps(points: SeriesPoint[], request: WidgetDataRequest, options: { now?: Date } = {}): Array<{ groupKey: string; value: number }> | null {
  if (request.metric.aggregate !== 'count' && request.metric.aggregate !== 'sum') return null
  const window = resolveSeriesWindow(request)
  if (!window) return null
  const byBucket = new Map<number, number>()
  for (const point of points) {
    const date = parseBucketDate(point.groupKey)
    if (!date) continue
    const key = startOfBucket(date, window.granularity).getTime()
    byBucket.set(key, (byBucket.get(key) ?? 0) + (point.value ?? 0))
  }
  const today = startOfBucket(options.now ?? new Date(), 'day')
  const filled: Array<{ groupKey: string; value: number }> = []
  let cursor = startOfBucket(window.from, window.granularity)
  while (cursor <= window.to && cursor <= today) {
    filled.push({ groupKey: cursor.toISOString(), value: byBucket.get(cursor.getTime()) ?? 0 })
    cursor = nextBucket(cursor, window.granularity)
  }
  return filled
}
