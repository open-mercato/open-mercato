import { buildSeriesBuckets, resolveKpiSignal, resolveSeriesWindow } from '../kpiSignal'
import type { WidgetDataRequest, WidgetDataResponse } from '../../services/widgetDataService'

function response(points: Array<[string, number | null]>): WidgetDataResponse {
  return {
    value: null,
    data: points.map(([groupKey, value]) => ({ groupKey, value })),
    metadata: { fetchedAt: '2026-10-25T00:00:00.000Z', recordCount: points.length },
  } as WidgetDataResponse
}

const t = (_key: string, fallback: string, params?: Record<string, string | number>) =>
  fallback.replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

const dailyRequest: WidgetDataRequest = {
  entityType: 'sales:orders',
  metric: { field: 'id', aggregate: 'count' },
  groupBy: { field: 'placedAt', granularity: 'day' },
  dateRange: { field: 'placedAt', from: '2026-10-01', to: '2026-10-14' },
}

describe('resolveSeriesWindow', () => {
  it('reads custom ranges and granularity from the series request', () => {
    const window = resolveSeriesWindow(dailyRequest)
    expect(window?.granularity).toBe('day')
    expect(window?.from.toISOString()).toBe('2026-10-01T00:00:00.000Z')
    expect(window?.to.toISOString()).toBe('2026-10-14T00:00:00.000Z')
  })

  it('returns null without a granularity', () => {
    expect(resolveSeriesWindow({ ...dailyRequest, groupBy: undefined })).toBeNull()
  })

  it('resolves a weekly preset in the same calendar as the service', () => {
    const window = resolveSeriesWindow({
      ...dailyRequest,
      dateRange: { field: 'placedAt', preset: 'this_week' },
    }, { weekStartsOn: 0, now: new Date(2026, 9, 14, 12) })
    expect(window?.from.toISOString()).toBe('2026-10-11T00:00:00.000Z')
    expect(window?.to.toISOString()).toBe('2026-10-17T00:00:00.000Z')
  })
})

describe('buildSeriesBuckets', () => {
  const window = { from: new Date('2026-10-01T00:00:00.000Z'), to: new Date('2026-10-07T00:00:00.000Z'), granularity: 'day' as const }

  it('zero-fills days without data for count and sum metrics', () => {
    const buckets = buildSeriesBuckets(
      response([['2026-10-01T00:00:00.000Z', 3], ['2026-10-04T00:00:00.000Z', 5]]),
      window,
      { fillMissing: true, now: new Date('2026-10-20T10:00:00.000Z') },
    )
    expect(buckets.values).toEqual([3, 0, 0, 5, 0, 0, 0])
    expect(buckets.completeCount).toBe(7)
  })

  it('skips empty days for averages instead of counting them as zero', () => {
    const buckets = buildSeriesBuckets(
      response([['2026-10-01T00:00:00.000Z', 120], ['2026-10-04T00:00:00.000Z', 80]]),
      window,
      { fillMissing: false, now: new Date('2026-10-20T10:00:00.000Z') },
    )
    expect(buckets.values).toEqual([120, 80])
  })

  it('excludes the bucket containing today from the complete count and drops future buckets', () => {
    const buckets = buildSeriesBuckets(
      response([['2026-10-04T00:00:00.000Z', 2], ['2026-10-05T00:00:00.000Z', 1]]),
      window,
      { fillMissing: true, now: new Date('2026-10-05T09:00:00.000Z') },
    )
    expect(buckets.values).toEqual([0, 0, 0, 2, 1])
    expect(buckets.completeCount).toBe(4)
  })

  it('keeps the first Monday bucket but omits its partial week from the complete count', () => {
    const buckets = buildSeriesBuckets(
      response([['2026-10-05T00:00:00.000Z', 4], ['2026-10-12T00:00:00.000Z', 6]]),
      { from: new Date('2026-10-01T00:00:00.000Z'), to: new Date('2026-10-18T00:00:00.000Z'), granularity: 'week' },
      { fillMissing: true, now: new Date('2026-10-25T00:00:00.000Z') },
    )
    expect(buckets.values).toEqual([0, 4, 6])
    expect(buckets.completeStartIndex).toBe(1)
    expect(buckets.completeCount).toBe(2)
  })

  it('keeps the first observed average when the partial opening month is absent', () => {
    const buckets = buildSeriesBuckets(
      response([['2026-07-01', 10], ['2026-08-01', 20], ['2026-09-01', 30]]),
      { from: new Date('2026-06-15'), to: new Date('2026-09-12'), granularity: 'month' },
      { fillMissing: false, now: new Date('2026-10-25T00:00:00.000Z') },
    )
    expect(buckets.values).toEqual([10, 20, 30])
    expect(buckets.completeStartIndex).toBe(0)
    expect(buckets.completeCount).toBe(2)
  })
})

describe('resolveKpiSignal', () => {
  const format = (value: number) => value.toFixed(0)
  const now = new Date('2026-10-20T10:00:00.000Z')

  it('keeps the first Sunday group and reports incomplete weeks without a signal', () => {
    const request: WidgetDataRequest = {
      ...dailyRequest,
      groupBy: { field: 'placedAt', granularity: 'week' },
      dateRange: { field: 'placedAt', from: '2026-10-12', to: '2026-10-18' },
    }
    const resolved = resolveKpiSignal(response([['2026-10-11', 4], ['2026-10-18', 6]]), request, {
      weekStartsOn: 0, fillMissing: true, t, formatValue: format, now,
    })
    expect(resolved?.values).toEqual([4, 6])
    expect(resolved?.starts.map((start) => start.toISOString().slice(0, 10))).toEqual(['2026-10-11', '2026-10-18'])
    expect(resolved?.completeStartIndex).toBe(1)
    expect(resolved?.completeCount).toBe(0)
    expect(resolved?.signal).toBeUndefined()
  })

  it('excludes clipped weeks from the signal while keeping the original highlight and dotted tail positions', () => {
    const request: WidgetDataRequest = {
      ...dailyRequest,
      groupBy: { field: 'placedAt', granularity: 'week' },
      dateRange: { field: 'placedAt', from: '2026-07-14', to: '2026-10-15' },
    }
    const weeks = [900, 10, 12, 9, 11, 10, 13, 9, 11, 12, 10, 11, 60, 800]
    const points = weeks.map((value, index): [string, number] => [new Date(Date.UTC(2026, 6, 13 + index * 7)).toISOString(), value])
    const resolved = resolveKpiSignal(response(points), request, { fillMissing: true, t, formatValue: format, now })
    expect(resolved?.values).toEqual(weeks)
    expect(resolved?.completeCount).toBe(12)
    expect(resolved?.signal?.description).toContain('from 12 complete periods')
    expect(resolved?.signal?.highlightIndexes).toEqual([12])
    expect(resolved?.signal?.completeCount).toBe(13)
  })

  it('preserves actual observation dates and real zero averages, skipping absent and null values', () => {
    const resolved = resolveKpiSignal(response([['2026-10-02', 0], ['2026-10-04', null], ['2026-10-06', 90]]),
      { ...dailyRequest, metric: { field: 'grandTotalGrossAmount', aggregate: 'avg' } },
      { fillMissing: false, t, formatValue: format, now: new Date(2026, 9, 6, 12) })
    expect(resolved?.values).toEqual([0, 90])
    expect(resolved?.starts.map((start) => start.toISOString().slice(0, 10))).toEqual(['2026-10-02', '2026-10-06'])
    expect(resolved?.completeCount).toBe(1)
  })

  it('labels routine series as within the normal range with a limits band', () => {
    const days = [10, 12, 9, 11, 10, 13, 9, 11, 12, 10, 11, 9, 10, 12]
    const points = days.map((value, index): [string, number] => [`2026-10-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`, value])
    const resolved = resolveKpiSignal(response(points), dailyRequest, { fillMissing: true, t, formatValue: format, now })
    expect(resolved?.signal?.variant).toBe('neutral')
    expect(resolved?.signal?.label).toBe('Within normal range')
    expect(resolved?.signal?.band?.centre).toBeCloseTo(days.reduce((sum, value) => sum + value, 0) / days.length)
    expect(resolved?.signal?.description).toContain('from 14 complete periods')
  })

  it('labels an outlier as an unusual high and highlights it', () => {
    const days = [10, 12, 9, 11, 10, 13, 9, 11, 12, 10, 11, 9, 10, 60]
    const points = days.map((value, index): [string, number] => [`2026-10-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`, value])
    const resolved = resolveKpiSignal(response(points), dailyRequest, { fillMissing: true, t, formatValue: format, now })
    expect(resolved?.signal?.variant).toBe('success')
    expect(resolved?.signal?.label).toBe('Unusual high')
    expect(resolved?.signal?.highlightIndexes).toEqual([13])
  })

  it('returns bucket values without a signal when there are too few complete periods', () => {
    const shortRequest: WidgetDataRequest = { ...dailyRequest, dateRange: { field: 'placedAt', from: '2026-10-01', to: '2026-10-04' } }
    const resolved = resolveKpiSignal(response([['2026-10-02T00:00:00.000Z', 1]]), shortRequest, { fillMissing: true, t, formatValue: format, now })
    expect(resolved?.values).toEqual([0, 1, 0, 0])
    expect(resolved?.signal).toBeUndefined()
  })
})
