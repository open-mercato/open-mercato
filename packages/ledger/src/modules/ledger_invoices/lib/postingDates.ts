/**
 * Posting dates are calendar days (`YYYY-MM-DD`). The ledger stores the
 * operation and document dates in `date` columns and takes the UTC day of the
 * instant it receives, while `sales` stores the invoice issue date as a moment
 * (`timestamptz`). These functions turn one into the other without ever
 * reading the server's local time zone: every computation uses UTC accessors.
 */

export const CALENDAR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

const DAY_MS = 86_400_000

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

/** Whether `value` is a `YYYY-MM-DD` string naming a real calendar day (no 2034-02-30). */
export function isCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE_PATTERN.test(value)) return false
  const [year, month, day] = value.split('-').map((part) => Number.parseInt(part, 10))
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** The UTC calendar day of an instant, as `YYYY-MM-DD`. */
export function utcCalendarDay(instant: Date): string {
  return `${pad(instant.getUTCFullYear(), 4)}-${pad(instant.getUTCMonth() + 1, 2)}-${pad(instant.getUTCDate(), 2)}`
}

/** UTC midnight of a `YYYY-MM-DD` day, the form the ledger stores as that day. */
export function calendarDayToUtcDate(day: string): Date {
  if (!isCalendarDate(day)) throw new Error(`[internal] Not a calendar date: ${day}`)
  const [year, month, date] = day.split('-').map((part) => Number.parseInt(part, 10))
  return new Date(Date.UTC(year, month - 1, date))
}

/** Whether an instant is exactly midnight UTC, i.e. it carries a day and no time of day. */
export function isUtcMidnight(instant: Date): boolean {
  const time = instant.getTime()
  return Number.isFinite(time) && ((time % DAY_MS) + DAY_MS) % DAY_MS === 0
}

export type PostingDate = {
  /** The calendar day used as both the operation date and the document date. */
  day: string
  /** UTC midnight of `day`, passed to the ledger. */
  date: Date
  source: 'explicit' | 'issue_date'
}

export type PostingDateResult = { ok: true; value: PostingDate } | { ok: false; reason: 'operation_date_required' }

/**
 * Resolves the day an invoice is posted on. An explicit `operationDate`
 * (already validated as a calendar day) always wins. Without one, an issue
 * date that is exactly midnight UTC is a plain day and is used as is; any
 * other moment is ambiguous (its day depends on a time zone this module does
 * not know), so the caller must supply the day.
 */
export function resolvePostingDate(issueDate: Date, operationDate?: string | null): PostingDateResult {
  if (typeof operationDate === 'string' && operationDate.length > 0) {
    return { ok: true, value: { day: operationDate, date: calendarDayToUtcDate(operationDate), source: 'explicit' } }
  }
  if (!isUtcMidnight(issueDate)) return { ok: false, reason: 'operation_date_required' }
  const day = utcCalendarDay(issueDate)
  return { ok: true, value: { day, date: calendarDayToUtcDate(day), source: 'issue_date' } }
}
