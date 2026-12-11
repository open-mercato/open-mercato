import type { KpiUnit } from '../../lib/processes/kpis/indicators'

const HOUR = 60 * 60 * 1000

export function formatDurationMs(value: number, locale?: string): string {
  const hours = value / HOUR
  const formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })
  if (hours < 1) return `${formatter.format(value / 60_000)} min`
  if (hours < 48) return `${formatter.format(hours)} h`
  return `${formatter.format(hours / 24)} d`
}

export function formatKpiValue(unit: KpiUnit, value: number | null | undefined, locale?: string): string {
  if (value == null || !Number.isFinite(value)) return '—'
  switch (unit) {
    case 'percent':
      return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value)
    case 'duration_ms':
      return formatDurationMs(value, locale)
    case 'micros': {
      const usd = value / 1_000_000
      const abs = Math.abs(usd)
      const digits = abs === 0 ? 2 : abs < 0.01 ? 4 : abs < 1 ? 3 : 2
      return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: digits }).format(usd)
    }
    case 'ratio':
      return `${new Intl.NumberFormat(locale, { maximumFractionDigits: value < 10 ? 1 : 0 }).format(value)}×`
    case 'count':
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)
  }
}

export function formatMinor(minor: number | null | undefined, currency: string, locale?: string): string {
  if (minor == null) return '—'
  return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumFractionDigits: 0 }).format(minor / 100)
}

/** Editor inputs use human units: % for percent, hours for durations, USD for micros. */
export function toEditorUnit(unit: KpiUnit, value: number | null | undefined): number | null {
  if (value == null) return null
  if (unit === 'percent') return Math.round(value * 1000) / 10
  if (unit === 'duration_ms') return Math.round((value / HOUR) * 100) / 100
  if (unit === 'micros') return value / 1_000_000
  return value
}

export function fromEditorUnit(unit: KpiUnit, value: number): number {
  if (unit === 'percent') return value / 100
  if (unit === 'duration_ms') return Math.round(value * HOUR)
  if (unit === 'micros') return Math.round(value * 1_000_000)
  return value
}

export const EDITOR_UNIT_SUFFIX: Record<KpiUnit, string> = {
  percent: '%',
  duration_ms: 'h',
  micros: 'USD',
  count: '',
  ratio: '×',
}
