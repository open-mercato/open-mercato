const DATE_ONLY_PATTERN = /^(\d{4}-\d{2}-\d{2})$/
const TIMESTAMP_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?)?$/i

export function isValidCalendarDate(dateOnly: string): boolean {
  if (!DATE_ONLY_PATTERN.test(dateOnly)) return false
  const date = new Date(`${dateOnly}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === dateOnly
}

/**
 * Normalizes a Date, ISO-8601 timestamp, Postgres space-separated `timestamptz`
 * string (e.g. `"2026-10-31 23:59:59.999+00"` or non-UTC offset), or bare
 * `YYYY-MM-DD` date string to a canonical UTC ISO-8601 string.
 * Returns `null` for null/empty/invalid inputs or rolled-over calendar dates.
 */
export function normalizePromotionTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null

  if (DATE_ONLY_PATTERN.test(trimmed)) {
    return isValidCalendarDate(trimmed) ? `${trimmed}T00:00:00.000Z` : null
  }

  const match = TIMESTAMP_PATTERN.exec(trimmed)
  if (!match) return null

  const [, dateOnly, hours, minutes, seconds, fraction, utcMarker, offsetSign, offsetHours, offsetMinutes] = match
  if (!isValidCalendarDate(dateOnly)) return null

  const hourNum = Number(hours)
  const minuteNum = Number(minutes)
  const secondNum = Number(seconds)
  if (hourNum > 23 || minuteNum > 59 || secondNum > 59) return null

  let offset = 'Z'
  if (!utcMarker && offsetSign && offsetHours) {
    const offHourNum = Number(offsetHours)
    const offMinNum = offsetMinutes ? Number(offsetMinutes) : 0
    if (offHourNum > 23 || offMinNum > 59) return null
    offset = `${offsetSign}${offsetHours}:${offsetMinutes ?? '00'}`
  }

  const millis = fraction ? `.${fraction.slice(1, 4).padEnd(3, '0')}` : ''
  const parsed = new Date(`${dateOnly}T${hours}:${minutes}:${seconds}${millis}${offset}`)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}
