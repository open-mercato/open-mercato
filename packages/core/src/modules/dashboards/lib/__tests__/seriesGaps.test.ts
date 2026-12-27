import type { WidgetDataRequest } from '../../services/widgetDataService'
import { fillTimeSeriesGaps } from '../seriesGaps'

const request = (aggregate: 'count' | 'sum' | 'avg'): WidgetDataRequest => ({
  entityType: 'sales:orders',
  metric: { field: 'id', aggregate },
  groupBy: { field: 'placedAt', granularity: 'day' },
  dateRange: { field: 'placedAt', from: '2026-10-12', to: '2026-10-17' },
} as unknown as WidgetDataRequest)

const now = new Date('2026-11-10T12:00:00.000Z')

describe('fillTimeSeriesGaps', () => {
  it('keeps April expiry points when the March window applies to creation dates', () => {
    const points = [{ groupKey: '2026-04-01', value: 1 }]
    const filled = fillTimeSeriesGaps(points, {
      ...request('count'),
      groupBy: { field: 'expiresAt', granularity: 'day' },
      dateRange: { field: 'createdAt', from: '2026-03-01', to: '2026-03-02' },
    }, { now })
    expect(filled ?? points).toEqual(points)
  })

  it('fills only missing Sundays for a tenant whose week begins on Sunday', () => {
    const filled = fillTimeSeriesGaps([
      { groupKey: '2026-10-11', value: 4 },
      { groupKey: '2026-10-25', value: 6 },
    ], {
      ...request('sum'),
      groupBy: { field: 'placedAt', granularity: 'week' },
      dateRange: { field: 'placedAt', from: '2026-10-12', to: '2026-10-31' },
    }, { weekStartsOn: 0, now })
    expect(filled?.map((point) => [point.groupKey.slice(0, 10), point.value])).toEqual([
      ['2026-10-11', 4], ['2026-10-18', 0], ['2026-10-25', 6],
    ])
  })

  it('lays counts onto every day of the period, with zero on quiet days', () => {
    const filled = fillTimeSeriesGaps([
      { groupKey: '2026-10-12T00:00:00.000Z', value: 2 },
      { groupKey: '2026-10-14T00:00:00.000Z', value: 3 },
    ], request('count'), { now })
    expect(filled?.map((point) => [point.groupKey.slice(0, 10), point.value])).toEqual([
      ['2026-10-12', 2], ['2026-10-13', 0], ['2026-10-14', 3], ['2026-10-15', 0], ['2026-10-16', 0], ['2026-10-17', 0],
    ])
  })

  it('preserves the reporting day and total for PostgreSQL buckets with an offset', () => {
    const filled = fillTimeSeriesGaps([
      { groupKey: '2026-10-12 00:00:00+02', value: 4 },
      { groupKey: '2026-10-17 00:00:00+02', value: 1 },
    ], request('count'), { now })
    expect(filled?.map((point) => point.value)).toEqual([4, 0, 0, 0, 0, 1])
  })

  it('stops at today when the period runs into the future', () => {
    const filled = fillTimeSeriesGaps([], request('sum'), { now: new Date('2026-10-14T08:00:00.000Z') })
    expect(filled?.map((point) => point.groupKey.slice(0, 10))).toEqual(['2026-10-12', '2026-10-13', '2026-10-14'])
  })

  it('leaves averages alone, because a day without records has no average', () => {
    expect(fillTimeSeriesGaps([{ groupKey: '2026-10-12T00:00:00.000Z', value: 10 }], request('avg'), { now })).toBeNull()
  })

  it('returns null without a dated window', () => {
    const undated = { ...request('count'), dateRange: undefined } as unknown as WidgetDataRequest
    expect(fillTimeSeriesGaps([], undated, { now })).toBeNull()
  })
})
