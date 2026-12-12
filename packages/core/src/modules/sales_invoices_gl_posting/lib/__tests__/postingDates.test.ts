import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  calendarDayToUtcDate,
  isCalendarDate,
  isUtcMidnight,
  resolvePostingDate,
  utcCalendarDay,
} from '../postingDates'

const zone = process.env.TZ ?? 'unset'

describe(`posting dates (TZ=${zone})`, () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('posts an issue date at midnight UTC on that day', () => {
    expect(resolvePostingDate(new Date('2034-01-15T00:00:00.000Z'))).toEqual({
      ok: true,
      value: { day: '2034-01-15', date: new Date('2034-01-15T00:00:00.000Z'), source: 'issue_date' },
    })
    expect(resolvePostingDate(new Date(Date.UTC(2034, 0, 15)))).toMatchObject({ ok: true, value: { day: '2034-01-15' } })
  })

  it('requires an explicit date for midnight in Warsaw, which is 23:00 UTC the day before', () => {
    expect(resolvePostingDate(new Date('2034-01-15T00:00:00+01:00'))).toEqual({ ok: false, reason: 'operation_date_required' })
  })

  it('treats a moment without offset by what it is after the server parsed it, and never shifts it silently', () => {
    const parsed = new Date('2034-01-15T00:00:00')
    const result = resolvePostingDate(parsed)
    if (isUtcMidnight(parsed)) {
      expect(result).toMatchObject({ ok: true, value: { day: '2034-01-15' } })
    } else {
      expect(result).toEqual({ ok: false, reason: 'operation_date_required' })
    }
    if (zone === 'UTC') expect(result.ok).toBe(true)
    if (zone === 'Europe/Warsaw' || zone === 'America/Los_Angeles' || zone === 'America/New_York') expect(result.ok).toBe(false)
  })

  it('requires an explicit date for the default issue date set just after local midnight', () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2034-01-14T23:30:00.000Z'))
    expect(resolvePostingDate(new Date())).toEqual({ ok: false, reason: 'operation_date_required' })
  })

  it('lets an explicit day override the issue date, whatever its moment', () => {
    expect(resolvePostingDate(new Date('2034-01-15T00:00:00+01:00'), '2034-01-15')).toEqual({
      ok: true,
      value: { day: '2034-01-15', date: new Date('2034-01-15T00:00:00.000Z'), source: 'explicit' },
    })
    expect(resolvePostingDate(new Date('2034-01-15T00:00:00.000Z'), '2034-01-20')).toMatchObject({ ok: true, value: { day: '2034-01-20', source: 'explicit' } })
  })

  it('accepts real calendar days only', () => {
    expect(isCalendarDate('2034-02-28')).toBe(true)
    expect(isCalendarDate('2036-02-29')).toBe(true)
    expect(isCalendarDate('2034-02-29')).toBe(false)
    expect(isCalendarDate('2034-02-30')).toBe(false)
    expect(isCalendarDate('2034-13-01')).toBe(false)
    expect(isCalendarDate('2034-1-5')).toBe(false)
    expect(isCalendarDate('2034-01-15T00:00:00Z')).toBe(false)
    expect(() => calendarDayToUtcDate('2034-02-30')).toThrow()
  })

  it('gives the same answer for the same instant in every time zone', () => {
    const instants = [
      new Date('2034-01-31T23:30:00.000Z'),
      new Date('2034-02-01T00:00:00.000Z'),
      new Date('2034-06-30T22:00:00.000Z'),
    ]
    expect(instants.map(utcCalendarDay)).toEqual(['2034-01-31', '2034-02-01', '2034-06-30'])
    expect(instants.map(isUtcMidnight)).toEqual([false, true, false])
    expect(calendarDayToUtcDate('2034-03-26').toISOString()).toBe('2034-03-26T00:00:00.000Z')
  })

  it('uses no local-time accessor', () => {
    const source = readFileSync(path.join(__dirname, '../postingDates.ts'), 'utf8')
    expect(source).not.toMatch(/\.get(FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds|TimezoneOffset)\(|toLocale|toDateString|toTimeString/)
  })
})
