import { formatDisplayDateTime, type DisplaySettings } from '@open-mercato/ui/primitives/date-format'

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const

export const CHART_SERIES_VARS = [
  'var(--chart-blue, var(--chart-1))',
  'var(--chart-emerald, var(--chart-2))',
  'var(--chart-amber, var(--chart-3))',
  'var(--chart-violet, var(--chart-4))',
  'var(--chart-cyan, var(--chart-5))',
  'var(--chart-indigo, var(--chart-1))',
  'var(--chart-teal, var(--chart-2))',
  'var(--chart-orange, var(--chart-3))',
  'var(--chart-pink, var(--chart-4))',
  'var(--chart-rose, var(--chart-5))',
] as const

export function parseDecimalBigInt(raw: string | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  try {
    return BigInt(trimmed)
  } catch {
    return null
  }
}

export function formatBytesDecimal(raw: string | null | undefined, locale?: string): string {
  const value = parseDecimalBigInt(raw)
  if (value === null) return '—'
  if (value === 0n) return '0 B'

  let unitIndex = 0
  let scaled = value
  let remainder = 0n
  while (scaled >= 1024n && unitIndex < BYTE_UNITS.length - 1) {
    remainder = scaled % 1024n
    scaled = scaled / 1024n
    unitIndex += 1
  }

  if (unitIndex === 0) {
    return `${Number(scaled).toLocaleString(locale)} B`
  }

  const numeric = Number(scaled) + Number(remainder) / 1024
  const formatted = numeric.toLocaleString(locale, {
    minimumFractionDigits: numeric < 10 ? 2 : numeric < 100 ? 1 : 0,
    maximumFractionDigits: numeric < 10 ? 2 : 1,
  })
  return `${formatted} ${BYTE_UNITS[unitIndex]}`
}

export function formatEstimatedRowsDecimal(raw: string | null | undefined, locale?: string): string {
  const value = parseDecimalBigInt(raw)
  if (value === null) return '—'
  if (value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value).toLocaleString(locale)
  }
  return value.toString()
}

export function formatSharePercent(sharePercent: number | null | undefined, locale?: string): string {
  if (typeof sharePercent !== 'number' || !Number.isFinite(sharePercent)) return '—'
  return `${sharePercent.toLocaleString(locale, {
    minimumFractionDigits: sharePercent > 0 && sharePercent < 1 ? 2 : 1,
    maximumFractionDigits: 2,
  })}%`
}

export function formatSnapshotTimestamp(
  iso: string | null | undefined,
  locale?: string,
  settings?: DisplaySettings,
): string {
  return formatDisplayDateTime(iso, locale, settings) ?? '—'
}

export function formatAgeLabel(ageSeconds: number): { value: number; unit: 'seconds' | 'minutes' } {
  if (ageSeconds < 60) {
    return { value: Math.max(0, Math.round(ageSeconds)), unit: 'seconds' }
  }
  return { value: Math.max(1, Math.round(ageSeconds / 60)), unit: 'minutes' }
}

export function resolveModuleChartColor(moduleId: string, orderedModuleIds: readonly string[]): string {
  if (moduleId === '__other__' || moduleId === '__shared__') {
    return 'var(--chart-legend-gray, var(--muted-foreground))'
  }
  const index = orderedModuleIds.indexOf(moduleId)
  if (index >= 0) {
    return CHART_SERIES_VARS[index % CHART_SERIES_VARS.length]
  }
  let hash = 0
  for (let i = 0; i < moduleId.length; i += 1) {
    hash = (hash * 31 + moduleId.charCodeAt(i)) >>> 0
  }
  return CHART_SERIES_VARS[hash % CHART_SERIES_VARS.length]
}

export function toTranslateParams(
  params?: Record<string, string | number | boolean>,
): Record<string, string | number> | undefined {
  if (!params) return undefined
  const out: Record<string, string | number> = {}
  for (const [key, value] of Object.entries(params)) {
    out[key] = typeof value === 'boolean' ? String(value) : value
  }
  return out
}
