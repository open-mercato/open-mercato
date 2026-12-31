import type { RelativeDateFilter } from '@open-mercato/shared/modules/reports/dsl'
import { bindRelativeDate, localMidnight, resolveRelativeDate } from '../lib/relative-dates'
import { bindFiltersToParameters } from '../lib/parameters'

const rd = (op: RelativeDateFilter['op'], anchor: RelativeDateFilter['anchor'], offset = 0, unit?: RelativeDateFilter['unit']): RelativeDateFilter => ({
  kind: 'relative_date',
  field: 'placed_at',
  op,
  anchor,
  offset,
  ...(unit ? { unit } : {}),
})

const NOW = new Date('2026-05-14T10:30:00.000Z')

describe('resolveRelativeDate (UTC)', () => {
  test('within today -30 days covers the last 30 days including today', () => {
    expect(resolveRelativeDate(rd('within', 'today', -30, 'day'), { now: NOW })).toEqual({
      from: '2026-04-14T00:00:00.000Z',
      to: '2026-05-15T00:00:00.000Z',
    })
  })

  test('on start_of_month -1 month is the whole previous month', () => {
    expect(resolveRelativeDate(rd('on', 'start_of_month', -1, 'month'), { now: NOW })).toEqual({
      from: '2026-04-01T00:00:00.000Z',
      to: '2026-05-01T00:00:00.000Z',
    })
  })

  test('before today = earlier than today, after today = from tomorrow', () => {
    expect(resolveRelativeDate(rd('before', 'today'), { now: NOW })).toEqual({ to: '2026-05-14T00:00:00.000Z' })
    expect(resolveRelativeDate(rd('after', 'today'), { now: NOW })).toEqual({ from: '2026-05-15T00:00:00.000Z' })
  })

  test('start_of_week is the ISO Monday; start_of_quarter / year align to calendar', () => {
    expect(resolveRelativeDate(rd('on', 'start_of_week'), { now: NOW })).toEqual({ from: '2026-05-11T00:00:00.000Z', to: '2026-05-18T00:00:00.000Z' })
    expect(resolveRelativeDate(rd('on', 'start_of_quarter'), { now: NOW })).toEqual({ from: '2026-04-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' })
    expect(resolveRelativeDate(rd('on', 'start_of_year', -1, 'year'), { now: NOW })).toEqual({ from: '2025-01-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' })
  })

  test('within with a positive offset runs from the anchor to the end of the target period', () => {
    expect(resolveRelativeDate(rd('within', 'today', 7, 'day'), { now: NOW })).toEqual({ from: '2026-05-14T00:00:00.000Z', to: '2026-05-22T00:00:00.000Z' })
  })

  test('now anchor works on instants (hours)', () => {
    expect(resolveRelativeDate(rd('within', 'now', -24, 'hour'), { now: NOW })).toEqual({ from: '2026-05-13T10:30:00.000Z', to: '2026-05-14T10:30:00.000Z' })
    expect(resolveRelativeDate(rd('before', 'now'), { now: NOW })).toEqual({ to: '2026-05-14T10:30:00.000Z' })
  })

  test('date fields compare as local YYYY-MM-DD', () => {
    expect(resolveRelativeDate(rd('within', 'today', -6, 'day'), { now: NOW, fieldKind: 'date' })).toEqual({ from: '2026-05-08', to: '2026-05-15' })
  })

  test('month arithmetic clamps to the month end', () => {
    expect(resolveRelativeDate(rd('on', 'today', -1, 'month'), { now: new Date('2026-03-31T12:00:00.000Z') })).toEqual({
      from: '2026-02-28T00:00:00.000Z',
      to: '2026-03-01T00:00:00.000Z',
    })
  })
})

describe('resolveRelativeDate across DST (Europe/Warsaw)', () => {
  const tz = 'Europe/Warsaw'

  test('local midnights carry the right offset on both sides of the spring-forward switch', () => {
    expect(new Date(localMidnight({ year: 2026, month: 3, day: 29 }, tz)).toISOString()).toBe('2026-03-28T23:00:00.000Z')
    expect(new Date(localMidnight({ year: 2026, month: 3, day: 30 }, tz)).toISOString()).toBe('2026-03-29T22:00:00.000Z')
  })

  test('"on today" on the spring-forward day is a 23 hour day', () => {
    const now = new Date('2026-03-29T12:00:00.000Z')
    const bounds = resolveRelativeDate(rd('on', 'today'), { now, timezone: tz })
    expect(bounds).toEqual({ from: '2026-03-28T23:00:00.000Z', to: '2026-03-29T22:00:00.000Z' })
    expect(new Date(bounds.to!).getTime() - new Date(bounds.from!).getTime()).toBe(23 * 3_600_000)
  })

  test('"on today" on the fall-back day is a 25 hour day', () => {
    const now = new Date('2026-10-25T12:00:00.000Z')
    const bounds = resolveRelativeDate(rd('on', 'today'), { now, timezone: tz })
    expect(bounds).toEqual({ from: '2026-10-24T22:00:00.000Z', to: '2026-10-25T23:00:00.000Z' })
    expect(new Date(bounds.to!).getTime() - new Date(bounds.from!).getTime()).toBe(25 * 3_600_000)
  })

  test('"today" follows the local calendar: 23:30 UTC is already tomorrow in Warsaw', () => {
    const now = new Date('2026-05-14T23:30:00.000Z')
    expect(resolveRelativeDate(rd('on', 'today'), { now, timezone: tz, fieldKind: 'date' })).toEqual({ from: '2026-05-15', to: '2026-05-16' })
  })

  test('last month across the DST switch keeps local month bounds', () => {
    const now = new Date('2026-04-10T08:00:00.000Z')
    expect(resolveRelativeDate(rd('on', 'start_of_month', -1, 'month'), { now, timezone: tz })).toEqual({
      from: '2026-02-28T23:00:00.000Z',
      to: '2026-03-31T22:00:00.000Z',
    })
  })

  test('an unknown timezone falls back to UTC', () => {
    expect(resolveRelativeDate(rd('before', 'today'), { now: NOW, timezone: 'Mars/Olympus' })).toEqual({ to: '2026-05-14T00:00:00.000Z' })
  })
})

describe('binding relative dates', () => {
  test('bindRelativeDate emits gte / lt literals', () => {
    expect(bindRelativeDate(rd('on', 'today'), { now: NOW })).toEqual({
      kind: 'group',
      op: 'and',
      children: [
        { kind: 'literal', field: 'placed_at', op: 'gte', value: '2026-05-14T00:00:00.000Z' },
        { kind: 'literal', field: 'placed_at', op: 'lt', value: '2026-05-15T00:00:00.000Z' },
      ],
    })
    expect(bindRelativeDate(rd('before', 'today'), { now: NOW })).toEqual({ kind: 'literal', field: 'placed_at', op: 'lt', value: '2026-05-14T00:00:00.000Z' })
  })

  test('bindFiltersToParameters resolves relative dates with the timezone and field kind', () => {
    const bound = bindFiltersToParameters([rd('before', 'today')], new Map(), NOW, { timezone: 'Europe/Warsaw', fieldKind: () => 'date' })
    expect(bound).toEqual([{ kind: 'literal', field: 'placed_at', op: 'lt', value: '2026-05-14' }])
  })
})
