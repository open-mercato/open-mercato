import { normalizePromotionTimestamp } from '../../lib/timestamps'
import { formatPromotionCalendarDate, promotionCalendarDate } from '../promotionDates'

describe('promotion calendar dates', () => {
  it('keeps the API calendar date for ISO T timestamps', () => {
    expect(promotionCalendarDate('2026-10-01T00:00:00.000Z')).toBe('2026-10-01')
    expect(promotionCalendarDate('2026-10-31T23:59:59.999Z')).toBe('2026-10-31')
    expect(promotionCalendarDate('2026-10-31T23:59:59.999+00:00')).toBe('2026-10-31')
  })

  it('extracts the calendar date from Postgres space-separated timestamps', () => {
    expect(promotionCalendarDate('2026-10-31 23:59:59.999+00')).toBe('2026-10-31')
    expect(promotionCalendarDate('2026-10-01 00:00:00+00')).toBe('2026-10-01')
    expect(promotionCalendarDate('2026-10-31 23:59:59.999999+00:00')).toBe('2026-10-31')
    expect(promotionCalendarDate('2026-10-31 23:59:59')).toBe('2026-10-31')
  })

  it('normalizes non-UTC timezone offsets back to the stored UTC calendar date without day shift', () => {
    expect(promotionCalendarDate('2026-11-01 00:59:59.999+01')).toBe('2026-10-31')
    expect(promotionCalendarDate('2026-11-01T00:59:59.999+01:00')).toBe('2026-10-31')
    expect(promotionCalendarDate('2026-09-30 20:00:00-04')).toBe('2026-10-01')
    expect(promotionCalendarDate('2026-09-30T19:00:00.000-05:00')).toBe('2026-10-01')
  })

  it('accepts bare YYYY-MM-DD calendar dates including leap days', () => {
    expect(promotionCalendarDate('2026-10-31')).toBe('2026-10-31')
    expect(promotionCalendarDate('2028-02-29')).toBe('2028-02-29')
  })

  it('formats the stored calendar date without shifting it through the browser timezone', () => {
    expect(formatPromotionCalendarDate('2026-10-31T23:59:59.999Z', 'pl-PL')).toBe('31.10.2026')
    expect(formatPromotionCalendarDate('2026-10-31 23:59:59.999+00', 'pl-PL')).toBe('31.10.2026')
    expect(formatPromotionCalendarDate('2026-10-31T23:59:59.999Z', 'en-US')).toBe('10/31/2026')
    expect(formatPromotionCalendarDate('2026-10-31 23:59:59.999+00', 'en-US')).toBe('10/31/2026')
  })

  it('returns null for null, empty, rolled-over, or malformed dates', () => {
    expect(promotionCalendarDate(null)).toBeNull()
    expect(promotionCalendarDate('')).toBeNull()
    expect(promotionCalendarDate('   ')).toBeNull()
    expect(promotionCalendarDate('2026-02-29')).toBeNull()
    expect(promotionCalendarDate('2026-02-31T23:59:59.999Z')).toBeNull()
    expect(promotionCalendarDate('2026-02-31 23:59:59.999+00')).toBeNull()
    expect(promotionCalendarDate('2026-10-31T25:00:00Z')).toBeNull()
    expect(promotionCalendarDate('2026-10-31 23:59:59+25:00')).toBeNull()
    expect(promotionCalendarDate('2026-10-31 garbage')).toBeNull()
    expect(formatPromotionCalendarDate('not-a-date')).toBeNull()
    expect(formatPromotionCalendarDate(null)).toBeNull()
  })

  it('normalizes Date instances and timestamp strings to canonical UTC ISO-8601', () => {
    expect(normalizePromotionTimestamp(new Date('2026-10-31T23:59:59.999Z'))).toBe('2026-10-31T23:59:59.999Z')
    expect(normalizePromotionTimestamp(new Date('invalid'))).toBeNull()
    expect(normalizePromotionTimestamp('2026-10-31 23:59:59.999+00')).toBe('2026-10-31T23:59:59.999Z')
    expect(normalizePromotionTimestamp('2026-10-31 23:59:59.456789+00')).toBe('2026-10-31T23:59:59.456Z')
    expect(normalizePromotionTimestamp('2026-10-31 23:59:59.1+05:30')).toBe('2026-10-31T18:29:59.100Z')
    expect(normalizePromotionTimestamp('2026-10-31 23:59:59.12+0530')).toBe('2026-10-31T18:29:59.120Z')
    expect(normalizePromotionTimestamp('2026-11-01 00:59:59.999+01')).toBe('2026-10-31T23:59:59.999Z')
    expect(normalizePromotionTimestamp('2026-10-31')).toBe('2026-10-31T00:00:00.000Z')
    expect(normalizePromotionTimestamp(null)).toBeNull()
    expect(normalizePromotionTimestamp(undefined)).toBeNull()
    expect(normalizePromotionTimestamp('not-a-date')).toBeNull()
  })
})
