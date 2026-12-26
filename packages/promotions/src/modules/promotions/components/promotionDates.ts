import { isValidCalendarDate, normalizePromotionTimestamp } from '../lib/timestamps'

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export function promotionCalendarDate(value: string | null): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (DATE_ONLY_PATTERN.test(trimmed)) {
    return isValidCalendarDate(trimmed) ? trimmed : null
  }
  const iso = normalizePromotionTimestamp(trimmed)
  return iso ? iso.slice(0, 10) : null
}

export function formatPromotionCalendarDate(
  value: string | null,
  locales?: string | string[],
): string | null {
  const dateOnly = promotionCalendarDate(value)
  if (!dateOnly) return null
  return new Date(`${dateOnly}T00:00:00.000Z`).toLocaleDateString(locales, { timeZone: 'UTC' })
}
