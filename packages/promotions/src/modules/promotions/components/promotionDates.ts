import { normalizePromotionTimestamp } from '../lib/timestamps'

export function promotionCalendarDate(value: string | null): string | null {
  const iso = normalizePromotionTimestamp(value)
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
