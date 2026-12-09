export * from '@open-mercato/ui/backend/dashboard/currencyFormatters'

/** `9 Nov` style label for sparkline axes and range captions; falls back to the raw string for bad input. */
export function formatShortDate(iso: string, locale?: string): string {
  const date = new Date(`${iso}T00:00:00.000Z`)
  if (!Number.isFinite(date.getTime())) return iso
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(date)
}
