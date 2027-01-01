import { MAX_EXDATES, MAX_RULE_LENGTH, MAX_RULE_MINUTES, readDurationMinutes, readRuleStart } from './availabilitySchedule'
import { resolveTimeZone, zonedDateKey, zonedDayBounds, zonedWallDate, zonedWallDateToInstant } from './availabilityTimezone'

type AvailabilityKind = 'availability' | 'unavailability'

export type AvailabilityRuleLike = {
  id?: string
  rrule: string
  timezone?: string
  exdates?: string[]
  kind?: AvailabilityKind
  note?: string | null
}

export type AvailabilityRange = {
  start: Date
  end: Date
}

export type AvailabilityWindow = {
  start: Date
  end: Date
  ruleId?: string
}

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_OCCURRENCES = 5000
const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']

function parseRrule(rule: AvailabilityRuleLike, respectTimezone: boolean) {
  const value = rule.rrule
  if (value.length > MAX_RULE_LENGTH || (rule.exdates?.length ?? 0) > MAX_EXDATES) return null
  const start = readRuleStart(value)
  const minutes = readDurationMinutes(value)
  const freq = value.match(/FREQ=([A-Z]+)/)?.[1]
  if (!start || !minutes || minutes > MAX_RULE_MINUTES || (freq !== 'DAILY' && freq !== 'WEEKLY')) return null
  const timezone = resolveTimeZone(start.timezone ?? (respectTimezone ? rule.timezone : undefined))
  const interval = Number(value.match(/INTERVAL=(\d+)/)?.[1] ?? 1)
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 10_000_000) return null
  const count = Number(value.match(/COUNT=(\d+)/)?.[1] ?? Infinity)
  const untilMatch = value.match(/UNTIL=(\d{8})(T\d{6})?(Z?)/)
  let until = Infinity
  if (untilMatch) {
    const [, date, time, utc] = untilMatch
    const raw = readRuleStart('DTSTART:' + date + (time || 'T235959'))
    if (!raw) return null
    until = +(utc ? raw.startAt : zonedWallDateToInstant(raw.startAt, timezone))
  }
  const byDay = value.match(/BYDAY=([A-Z,]+)/)?.[1].split(',').map((code) => DAYS.indexOf(code))
  const excludedDates = new Set<string>()
  const excludedTimes = new Set<number>()
  for (const raw of rule.exdates ?? []) {
    if (typeof raw !== 'string') continue
    const exdate = raw.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(exdate)) excludedDates.add(exdate)
    else excludedTimes.add(Date.parse(exdate))
  }
  const isExcluded = (instant: Date) => excludedTimes.has(+instant)
    || (excludedDates.size > 0 && excludedDates.has(zonedDateKey(instant, timezone)))
  return {
    startAt: start.startAt, timezone, duration: minutes * 60_000, freq,
    once: freq === 'DAILY' && count === 1, interval, byDay, count, until, isExcluded,
    calendarDays: /DURATION:P\d+D/.test(value), id: rule.id,
  }
}

type ParsedRule = NonNullable<ReturnType<typeof parseRrule>>

// Each cycle has at most seven candidate starts. Skip whole cycles arithmetically
// so COUNT is evaluated before EXDATE, including on ranges far after DTSTART.
function expandRule(rule: ParsedRule, range: AvailabilityRange, template: boolean): AvailabilityWindow[] {
  const { startAt, timezone, duration, count, until, byDay, interval } = rule
  const utc = ['UTC', 'Etc/UTC', 'Etc/GMT'].includes(timezone)
  const asWall = (date: Date) => utc ? date : zonedWallDate(date, timezone)
  const asInstant = (wall: number) => utc ? new Date(wall) : zonedWallDateToInstant(new Date(wall), timezone)
  if (rule.once) {
    const end = rule.calendarDays ? asInstant(+asWall(startAt) + duration) : new Date(+startAt + duration)
    if (rule.isExcluded(startAt) || +startAt > until || end <= range.start || startAt >= range.end) return []
    return [{ start: startAt, end, ruleId: rule.id }]
  }
  const anchor = asWall(startAt)
  const weekday = (anchor.getUTCDay() + 6) % 7
  const weekly = rule.freq === 'WEEKLY'
  const step = interval * (weekly || byDay ? 7 : 1) * DAY_MS
  const offsets = [0]
  if (byDay && (byDay.length > 1 || !weekly)) {
    offsets.length = 0
    for (let day = 0; day < 7; day += 1) {
      if (weekly && byDay.includes(day)) offsets.push((day - weekday) * DAY_MS)
      if (!weekly && byDay.includes((weekday + day * interval) % 7)) offsets.push(day * interval * DAY_MS)
    }
  }
  if (!offsets.length) return []
  const allowBeforeStart = template && weekly && count === Infinity && until === Infinity
  const first = Math.floor((+asWall(range.start) - duration - DAY_MS - +anchor) / step) - (offsets.length > 1 ? 1 : 0)
  let cycle = allowBeforeStart ? first : Math.max(0, first)
  let occurrence = cycle * offsets.length - offsets.filter((offset) => offset < 0).length
  const windows: AvailabilityWindow[] = []
  let iterations = 0
  while (iterations < MAX_OCCURRENCES && occurrence < count) {
    for (const offset of offsets) {
      if (occurrence++ >= count || iterations++ >= MAX_OCCURRENCES) return windows
      const wall = +anchor + cycle * step + offset
      if (wall > +range.end + DAY_MS) return windows
      if (!allowBeforeStart && wall < +anchor) continue
      const start = asInstant(wall)
      if (+start > until || start >= range.end) return windows
      if (rule.isExcluded(start)) continue
      const end = asInstant(wall + duration)
      if (end > start && end > range.start) windows.push({ start, end, ruleId: rule.id })
    }
    cycle += 1
  }
  return windows
}

function subtractWindow(window: AvailabilityWindow, blockers: AvailabilityRange[]): AvailabilityWindow[] {
  const segments: AvailabilityWindow[] = []
  let start = window.start
  for (const blocker of blockers) {
    if (blocker.end <= start) continue
    if (blocker.start >= window.end) break
    if (blocker.start > start) segments.push({ ...window, start, end: blocker.start })
    start = blocker.end
    if (start >= window.end) break
  }
  if (start < window.end) segments.push({ ...window, start })
  return segments
}

export function getMergedAvailabilityWindows(params: {
  rules: AvailabilityRuleLike[]
  range: AvailabilityRange
  respectTimezone?: boolean
  weeklyScheduleTemplate?: boolean
}): AvailabilityWindow[] {
  const { range } = params
  if (!(range.end > range.start)) return []
  const recurring: AvailabilityWindow[] = []
  const overrides: AvailabilityWindow[] = []
  const overrideDays: AvailabilityRange[] = []
  const blockers: AvailabilityWindow[] = []
  for (const rule of params.rules) {
    const parsed = parseRrule(rule, params.respectTimezone === true)
    if (!parsed) continue
    const windows = expandRule(parsed, range, params.weeklyScheduleTemplate === true)
    if (rule.kind === 'unavailability') {
      blockers.push(...windows)
    } else if (parsed.once) {
      // A replacement may fall outside the requested hours while still
      // replacing the weekly schedule on the same local calendar day.
      if (parsed.isExcluded(parsed.startAt) || +parsed.startAt > parsed.until) continue
      const day = zonedDayBounds(zonedDateKey(parsed.startAt, parsed.timezone), parsed.timezone)
      if (day && day.end > range.start && day.start < range.end) overrideDays.push(day)
      overrides.push(...windows)
    } else {
      recurring.push(...windows)
    }
  }
  const byStart = (a: AvailabilityRange, b: AvailabilityRange) => +a.start - +b.start
  const recurringBlockers = [...overrideDays, ...blockers].sort(byStart)
  blockers.sort(byStart)
  return [
    ...recurring.flatMap((window) => subtractWindow(window, recurringBlockers)),
    ...overrides.flatMap((window) => subtractWindow(window, blockers)),
  ].filter((window) => window.start < range.end && window.end > range.start).sort(byStart)
}
