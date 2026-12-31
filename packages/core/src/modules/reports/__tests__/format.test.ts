import type { ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import { formatReportValue, NULL_DISPLAY } from '../lib/format'

const translate = (key: string, fallback: string) =>
  ({ 'reports.format.yes': 'Ja', 'reports.format.no': 'Nein', 'x.open': 'Offen' } as Record<string, string>)[key] ?? fallback

describe('formatReportValue', () => {
  test('null / undefined / empty render as an em dash', () => {
    expect(formatReportValue(null, { key: 'a', kind: 'text' }, { locale: 'en' })).toBe(NULL_DISPLAY)
    expect(formatReportValue(undefined, undefined, { locale: 'en' })).toBe(NULL_DISPLAY)
  })

  test('integer and float use locale separators; floats default to 2 decimals', () => {
    expect(formatReportValue(1234567, { key: 'a', kind: 'integer' }, { locale: 'en' })).toBe('1,234,567')
    expect(formatReportValue(1234567, { key: 'a', kind: 'integer' }, { locale: 'de' })).toBe('1.234.567')
    expect(formatReportValue(1234.5, { key: 'a', kind: 'float' }, { locale: 'en' })).toBe('1,234.50')
    expect(formatReportValue(12345.5, { key: 'a', kind: 'float' }, { locale: 'pl' })).toMatch(/^12\s345,50$/)
  })

  test('format overrides: precision, percent, compact', () => {
    expect(formatReportValue(0.256, { key: 'a', kind: 'float', format: { percent: true, precision: 1 } }, { locale: 'en' })).toBe('25.6%')
    expect(formatReportValue(12345, { key: 'a', kind: 'integer' }, { locale: 'en', override: { compact: true } })).toBe('12.3K')
  })

  test('money uses the row currency and exact decimal strings', () => {
    const column = { key: 'total', kind: 'money' as const, currencyField: 'currency' }
    expect(formatReportValue('1234.5', column, { locale: 'en', row: { currency: 'USD' } })).toBe('$1,234.50')
    expect(formatReportValue(1234.5, column, { locale: 'de', row: { currency: 'EUR' } })).toMatch(/^1\.234,50\s€$/)
    expect(formatReportValue(1000, { key: 't', kind: 'money', currency: 'JPY' }, { locale: 'en' })).toBe('¥1,000')
    expect(formatReportValue(5, { key: 't', kind: 'money' }, { locale: 'en' })).toBe('5.00')
  })

  test('compact money without a single currency (chart axis over mixed currencies) does not throw', () => {
    const mixed = { key: 'v', kind: 'money' as const }
    expect(formatReportValue('12348730.25', mixed, { locale: 'en', override: { compact: true } })).toBe('12.3M')
    expect(formatReportValue(400, { key: 'v', kind: 'money', currency: 'EUR' }, { locale: 'en', override: { compact: true } })).toBe('€400')
  })

  test('date renders without timezone shift; datetime honours the viewer zone', () => {
    expect(formatReportValue('2026-03-01', { key: 'd', kind: 'date' }, { locale: 'en', timeZone: 'America/Los_Angeles' })).toBe('Mar 1, 2026')
    const iso = '2026-03-01T23:30:00.000Z'
    expect(formatReportValue(iso, { key: 'd', kind: 'datetime' }, { locale: 'en', timeZone: 'UTC' })).toContain('Mar 1, 2026')
    expect(formatReportValue(iso, { key: 'd', kind: 'datetime' }, { locale: 'en', timeZone: 'Europe/Warsaw' })).toContain('Mar 2, 2026')
  })

  test('boolean and enum use translated labels; fk falls back to the id', () => {
    expect(formatReportValue(true, { key: 'b', kind: 'boolean' }, { locale: 'de', translate })).toBe('Ja')
    expect(formatReportValue(false, { key: 'b', kind: 'boolean' }, { locale: 'de', translate })).toBe('Nein')
    const enumColumn = { key: 's', kind: 'enum' as const, options: [{ value: 'open', labelKey: 'x.open' }] }
    expect(formatReportValue('open', enumColumn, { locale: 'de', translate })).toBe('Offen')
    expect(formatReportValue('closed', enumColumn, { locale: 'de', translate })).toBe('Closed')
    expect(formatReportValue('uuid-1', { key: 'f', kind: 'fk' }, { locale: 'en', fkLabels: { 'uuid-1': 'Acme' } })).toBe('Acme')
    expect(formatReportValue('uuid-2', { key: 'f', kind: 'fk' }, { locale: 'en' })).toBe('uuid-2')
  })
})

describe('formatReportValue date buckets', () => {
  const ctx = { locale: 'en-US', timeZone: 'UTC' }
  const bucket = (granularity: 'day' | 'week' | 'month' | 'quarter' | 'year', kind: 'date' | 'datetime' = 'datetime') =>
    ({ key: 'placed_at', kind, granularity }) as ReportColumnDescriptor

  it('labels each bucket by its granularity', () => {
    expect(formatReportValue('2024-01-01', bucket('year'), ctx)).toBe('2024')
    expect(formatReportValue('2024-10-01', bucket('quarter'), ctx)).toBe('Q4 2024')
    expect(formatReportValue('2024-04-01', bucket('quarter', 'date'), ctx)).toBe('Q2 2024')
    expect(formatReportValue('2024-10-01', bucket('month'), ctx)).toBe('Oct 2024')
    expect(formatReportValue('2024-10-07', bucket('week'), { ...ctx, now: new Date('2024-06-01T12:00:00') })).toBe('W41 (10/07–10/13)')
    expect(formatReportValue('2024-10-07', bucket('day'), ctx)).toBe('Oct 7, 2024')
  })

  it('labels weeks with the ISO week number and the Monday–Sunday range', () => {
    const now = new Date('2026-12-11T12:00:00')
    expect(formatReportValue('2026-11-30', bucket('week'), { locale: 'pl-PL', now })).toBe('W49 (30.11–06.12)')
    expect(formatReportValue('2026-11-30', bucket('week'), { locale: 'en-US', now })).toBe('W49 (11/30–12/06)')
    expect(formatReportValue('2025-12-01', bucket('week'), { locale: 'pl-PL', now })).toBe('W49 2025 (01.12–07.12)')
  })

  it('numbers weeks across the year boundary by ISO week-year', () => {
    const now = new Date('2026-06-15T12:00:00')
    expect(formatReportValue('2025-12-29', bucket('week'), { locale: 'pl-PL', now })).toBe('W01 (29.12–04.01)')
    expect(formatReportValue('2026-12-28', bucket('week'), { locale: 'pl-PL', now })).toBe('W53 (28.12–03.01)')
    expect(formatReportValue('2021-01-04', bucket('week'), { locale: 'pl-PL', now })).toBe('W01 2021 (04.01–10.01)')
    expect(formatReportValue('2020-12-28', bucket('week'), { locale: 'pl-PL', now })).toBe('W53 2020 (28.12–03.01)')
  })

  it('uses the translated week template', () => {
    const now = new Date('2026-12-11T12:00:00')
    const translate = (key: string, fallback: string) => (key === 'reports.format.week' ? '{week}주 ({from}–{to})' : fallback)
    expect(formatReportValue('2026-11-30', bucket('week'), { locale: 'pl-PL', now, translate })).toBe('49주 (30.11–06.12)')
  })

  it('uses translated bucket patterns', () => {
    const translate = (key: string, fallback: string) => (key === 'reports.format.quarter' ? '{year}년 {quarter}분기' : fallback)
    expect(formatReportValue('2024-10-01', bucket('quarter'), { ...ctx, translate })).toBe('2024년 4분기')
  })

  it('falls back to the plain date format for values that are not bucket starts', () => {
    expect(formatReportValue('2024-10-07T10:00:00Z', { key: 'placed_at', kind: 'datetime' } as ReportColumnDescriptor, ctx)).toContain('2024')
    expect(formatReportValue(null, bucket('year'), ctx)).toBe('—')
  })
})
