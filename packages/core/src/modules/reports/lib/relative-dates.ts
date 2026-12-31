import type {
  DatasetFieldKind,
  FilterExpr,
  RelativeDateAnchor,
  RelativeDateFilter,
  RelativeDateUnit,
} from '@open-mercato/shared/modules/reports/dsl'

/**
 * Relative date filters (`kind: 'relative_date'`) resolved at run time in the
 * report timezone. The anchor is a calendar position (today, start of the
 * week / month / quarter / year) or the current instant (`now`); `offset`
 * `unit`s move it. Each calendar anchor spans its natural period (a day for
 * `today`, a month for `start_of_month`, …):
 *
 * - `on`: inside the target period (`start_of_month`, -1 month = last month)
 * - `before`: earlier than the target period
 * - `after`: later than the target period
 * - `within`: between the anchor period and the target period, inclusive
 *   (`today`, -30 days = the last 30 days including today)
 *
 * Bounds are half-open (`gte` from, `lt` to). `date` fields compare as local
 * `YYYY-MM-DD` dates, other fields as UTC instants of local midnights, so DST
 * shifts never move a day boundary.
 */

export const RELATIVE_DATE_ANCHORS: readonly RelativeDateAnchor[] = ['today', 'now', 'start_of_week', 'start_of_month', 'start_of_quarter', 'start_of_year']
export const RELATIVE_DATE_UNITS: readonly RelativeDateUnit[] = ['hour', 'day', 'week', 'month', 'quarter', 'year']
export const RELATIVE_DATE_OPS = ['before', 'after', 'on', 'within'] as const
export const RELATIVE_DATE_MAX_OFFSET = 1000

type LocalDate = { year: number; month: number; day: number }

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timezone)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  formatterCache.set(timezone, formatter)
  return formatter
}

function wallClock(instant: number, timezone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = formatterFor(timezone).formatToParts(new Date(instant))
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour') % 24, minute: read('minute'), second: read('second') }
}

/** Offset (ms) of `timezone` from UTC at `instant`. */
export function zoneOffset(instant: number, timezone: string): number {
  const wall = wallClock(instant, timezone)
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  return asUtc - Math.floor(instant / 1000) * 1000
}

/** UTC instant of local midnight on `date` in `timezone` (DST safe). */
export function localMidnight(date: LocalDate, timezone: string): number {
  const guess = Date.UTC(date.year, date.month - 1, date.day)
  let instant = guess - zoneOffset(guess, timezone)
  const corrected = guess - zoneOffset(instant, timezone)
  if (corrected !== instant) instant = corrected
  return instant
}

export function localDateOf(instant: number, timezone: string): LocalDate {
  const wall = wallClock(instant, timezone)
  return { year: wall.year, month: wall.month, day: wall.day }
}

function normalize(date: LocalDate): LocalDate {
  const value = new Date(Date.UTC(date.year, date.month - 1, date.day))
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() }
}

function addDays(date: LocalDate, days: number): LocalDate {
  return normalize({ ...date, day: date.day + days })
}

function addMonths(date: LocalDate, months: number): LocalDate {
  const total = date.year * 12 + (date.month - 1) + months
  const year = Math.floor(total / 12)
  const month = (total % 12 + 12) % 12 + 1
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return { year, month, day: Math.min(date.day, lastDay) }
}

function addUnits(date: LocalDate, unit: Exclude<RelativeDateUnit, 'hour'>, count: number): LocalDate {
  switch (unit) {
    case 'day':
      return addDays(date, count)
    case 'week':
      return addDays(date, count * 7)
    case 'month':
      return addMonths(date, count)
    case 'quarter':
      return addMonths(date, count * 3)
    case 'year':
      return addMonths(date, count * 12)
  }
}

function anchorDate(anchor: Exclude<RelativeDateAnchor, 'now'>, today: LocalDate): LocalDate {
  switch (anchor) {
    case 'today':
      return today
    case 'start_of_week': {
      const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay()
      return addDays(today, -((weekday + 6) % 7))
    }
    case 'start_of_month':
      return { ...today, day: 1 }
    case 'start_of_quarter':
      return { year: today.year, month: Math.floor((today.month - 1) / 3) * 3 + 1, day: 1 }
    case 'start_of_year':
      return { year: today.year, month: 1, day: 1 }
  }
}

function anchorPeriod(anchor: Exclude<RelativeDateAnchor, 'now'>): Exclude<RelativeDateUnit, 'hour'> {
  switch (anchor) {
    case 'today':
      return 'day'
    case 'start_of_week':
      return 'week'
    case 'start_of_month':
      return 'month'
    case 'start_of_quarter':
      return 'quarter'
    case 'start_of_year':
      return 'year'
  }
}

function isoDate(date: LocalDate): string {
  return `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`
}

/** Half-open bounds: `from` inclusive, `to` exclusive; either side may be open. */
export type RelativeDateBounds = { from?: string; to?: string }

export type ResolveRelativeDateOptions = {
  now: Date
  timezone?: string
  /** `date` fields compare as local `YYYY-MM-DD`; everything else as ISO instants. */
  fieldKind?: DatasetFieldKind
}

function safeTimezone(timezone: string | undefined): string {
  if (!timezone) return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return timezone
  } catch {
    return 'UTC'
  }
}

export function resolveRelativeDate(filter: RelativeDateFilter, options: ResolveRelativeDateOptions): RelativeDateBounds {
  const timezone = safeTimezone(options.timezone)
  const nowMs = options.now.getTime()
  const offset = Math.trunc(Number(filter.offset ?? 0)) || 0
  if (Math.abs(offset) > RELATIVE_DATE_MAX_OFFSET) throw new Error(`[internal] relative date offset out of range: ${offset}`)
  const dateOnly = options.fieldKind === 'date'

  if (filter.anchor === 'now' || filter.unit === 'hour') {
    const anchorMs = filter.anchor === 'now' ? nowMs : localMidnight(anchorDate(filter.anchor, localDateOf(nowMs, timezone)), timezone)
    let targetMs = anchorMs
    if (filter.unit === 'hour') targetMs = anchorMs + offset * 3_600_000
    else if (offset !== 0) {
      const unit = filter.unit ?? 'day'
      const wallTime = nowMs - localMidnight(localDateOf(nowMs, timezone), timezone)
      targetMs = localMidnight(addUnits(localDateOf(anchorMs, timezone), unit, offset), timezone) + wallTime
    }
    const instant = (ms: number) => (dateOnly ? isoDate(localDateOf(ms, timezone)) : new Date(ms).toISOString())
    switch (filter.op) {
      case 'before':
        return { to: instant(targetMs) }
      case 'after':
        return dateOnly ? { from: isoDate(addDays(localDateOf(targetMs, timezone), 1)) } : { from: instant(targetMs) }
      case 'on': {
        const day = localDateOf(targetMs, timezone)
        return dateOnly
          ? { from: isoDate(day), to: isoDate(addDays(day, 1)) }
          : { from: new Date(localMidnight(day, timezone)).toISOString(), to: new Date(localMidnight(addDays(day, 1), timezone)).toISOString() }
      }
      case 'within': {
        const low = Math.min(anchorMs, targetMs)
        const high = Math.max(anchorMs, targetMs)
        return dateOnly
          ? { from: isoDate(localDateOf(low, timezone)), to: isoDate(addDays(localDateOf(high, timezone), 1)) }
          : { from: new Date(low).toISOString(), to: new Date(high).toISOString() }
      }
    }
  }

  const today = localDateOf(nowMs, timezone)
  const anchor = anchorDate(filter.anchor, today)
  const period = anchorPeriod(filter.anchor)
  const target = addUnits(anchor, filter.unit ?? period, offset)
  const periodEnd = (start: LocalDate) => addUnits(start, period, 1)
  const bound = (date: LocalDate) => (dateOnly ? isoDate(date) : new Date(localMidnight(date, timezone)).toISOString())
  switch (filter.op) {
    case 'before':
      return { to: bound(target) }
    case 'after':
      return { from: bound(periodEnd(target)) }
    case 'on':
      return { from: bound(target), to: bound(periodEnd(target)) }
    case 'within': {
      const targetFirst = offset < 0
      const start = targetFirst ? target : anchor
      const end = targetFirst ? periodEnd(anchor) : periodEnd(target)
      return { from: bound(start), to: bound(end) }
    }
  }
}

/** The relative-date filter as literal range filters (`gte` / `lt`). */
export function bindRelativeDate(filter: RelativeDateFilter, options: ResolveRelativeDateOptions): FilterExpr {
  const bounds = resolveRelativeDate(filter, options)
  const children: FilterExpr[] = []
  if (bounds.from !== undefined) children.push({ kind: 'literal', field: filter.field, op: 'gte', value: bounds.from })
  if (bounds.to !== undefined) children.push({ kind: 'literal', field: filter.field, op: 'lt', value: bounds.to })
  return children.length === 1 ? children[0] : { kind: 'group', op: 'and', children }
}
