import { sumAmountUnits } from '../../lib/decimalAmount'

export type FiscalPeriodSummary = { id: string; startDate: string; endDate: string; isLocked: boolean }

export function findPeriodForDate<T extends FiscalPeriodSummary & { organizationId: string }>(
  periods: T[],
  date: string,
  organizationId: string,
): T | null {
  const day = date.slice(0, 10)
  return periods.find((period) => period.organizationId === organizationId && period.startDate <= day && day <= period.endDate) ?? null
}

export type EntryBalance = { debit: bigint; credit: bigint; difference: bigint; balanced: boolean }

export function entryBalance(lines: Array<{ debit: string; credit: string }>): EntryBalance {
  const debit = sumAmountUnits(lines.map((line) => line.debit))
  const credit = sumAmountUnits(lines.map((line) => line.credit))
  const difference = debit - credit
  return { debit, credit, difference, balanced: difference === BigInt(0) }
}

function toUtcDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!match) return null
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
}

export function formatLongDate(value: string, locale?: string): string {
  const date = toUtcDate(value)
  if (!date) return value
  try {
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date)
  } catch {
    return value.slice(0, 10)
  }
}

export function formatPeriodLabel(period: FiscalPeriodSummary, locale?: string): string {
  const start = toUtcDate(period.startDate)
  const end = toUtcDate(period.endDate)
  if (!start || !end) return `${period.startDate} – ${period.endDate}`
  const lastDayOfStartMonth = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0))
  const isCalendarMonth = start.getUTCDate() === 1 && end.getTime() === lastDayOfStartMonth.getTime()
  if (isCalendarMonth) {
    try {
      const label = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(start)
      return label.charAt(0).toLocaleUpperCase(locale) + label.slice(1)
    } catch {
      return `${period.startDate} – ${period.endDate}`
    }
  }
  return `${formatLongDate(period.startDate, locale)} – ${formatLongDate(period.endDate, locale)}`
}
