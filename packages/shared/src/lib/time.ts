
export function formatDateTime(value?: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleString()
}
export type RelativeTimeTranslator = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>
) => string

export type FormatRelativeTimeOptions = {
  /**
   * Supplies the suffix only when the runtime has no `Intl.RelativeTimeFormat`.
   * Otherwise the number, unit name, plural form and suffix all come from
   * `Intl` in `locale` — pass `useLocale()` client-side so the text follows the
   * application language rather than the runtime one.
   */
  translate?: RelativeTimeTranslator
  locale?: string | string[]
}

type RelativeTimeUnit = 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year'

export function formatRelativeTime(
  value?: string | null,
  options?: FormatRelativeTimeOptions
): string | null {
  if (!value) return null

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null

  const now = Date.now()
  const diffSeconds = (date.getTime() - now) / 1000
  const absSeconds = Math.abs(diffSeconds)
  const translate = options?.translate

  const rtf =
    typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function'
      ? new Intl.RelativeTimeFormat(options?.locale, { numeric: 'auto' })
      : null

  const format = (unit: RelativeTimeUnit, divisor: number) => {
    const valueToFormat = Math.round(diffSeconds / divisor)
    if (rtf) return rtf.format(valueToFormat, unit)

    const isPast = diffSeconds < 0
    const fallbackSuffix = isPast ? 'ago' : 'from now'
    const suffixKey = isPast ? 'time.relative.ago' : 'time.relative.fromNow'
    const suffix = translate ? translate(suffixKey, fallbackSuffix) : fallbackSuffix
    const magnitude = Math.abs(valueToFormat)
    return `${magnitude} ${unit}${magnitude === 1 ? '' : 's'} ${suffix}`
  }

  if (absSeconds < 45) return format('second', 1)
  if (absSeconds < 45 * 60) return format('minute', 60)
  if (absSeconds < 24 * 60 * 60) return format('hour', 60 * 60)
  if (absSeconds < 7 * 24 * 60 * 60) return format('day', 24 * 60 * 60)
  if (absSeconds < 30 * 24 * 60 * 60) return format('week', 7 * 24 * 60 * 60)
  if (absSeconds < 365 * 24 * 60 * 60) return format('month', 30 * 24 * 60 * 60)
  return format('year', 365 * 24 * 60 * 60)
}

type DurationUnit = 'hour' | 'minute' | 'second'

const DURATION_UNIT_FALLBACK: Record<DurationUnit, string> = {
  hour: 'h',
  minute: 'min',
  second: 's',
}

function formatDurationUnit(value: number, unit: DurationUnit, locale?: string | string[]): string {
  if (typeof Intl !== 'undefined' && typeof Intl.NumberFormat === 'function') {
    try {
      return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).format(value)
    } catch {
      return `${value} ${DURATION_UNIT_FALLBACK[unit]}`
    }
  }
  return `${value} ${DURATION_UNIT_FALLBACK[unit]}`
}

/**
 * Formats a duration given in whole seconds as a short, localized string
 * (`45 sec`, `2 min 30 sec`, `1 hr 5 min`) using `Intl.NumberFormat` unit
 * formatting. Negative, fractional and non-finite inputs are floored to
 * whole seconds and clamped at zero.
 */
export function formatDurationSeconds(seconds: number | null | undefined, locale?: string | string[]): string {
  const total = typeof seconds === 'number' && Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const remainingSeconds = total % 60
  if (hours > 0) {
    const parts = [formatDurationUnit(hours, 'hour', locale)]
    if (minutes > 0) parts.push(formatDurationUnit(minutes, 'minute', locale))
    return parts.join(' ')
  }
  if (minutes > 0) {
    const parts = [formatDurationUnit(minutes, 'minute', locale)]
    if (remainingSeconds > 0) parts.push(formatDurationUnit(remainingSeconds, 'second', locale))
    return parts.join(' ')
  }
  return formatDurationUnit(remainingSeconds, 'second', locale)
}
