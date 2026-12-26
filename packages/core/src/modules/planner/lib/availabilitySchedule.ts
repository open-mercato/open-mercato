import { formatDuration, zonedDateKey, zonedDayBounds, zonedWallDate, zonedWallDateToInstant } from './availabilityTimezone'

export type AvailabilityRepeat = 'once' | 'daily' | 'weekly'

export type AvailabilityRuleWindow = {
  startAt: Date
  endAt: Date
  repeat: AvailabilityRepeat
}

export type AvailabilityRuleLike = {
  id: string
  rrule: string
  createdAt?: string | Date | null
  kind?: 'availability' | 'unavailability'
  note?: string | null
  exdates?: string[]
}

export const MAX_RULE_LENGTH = 512
export const MAX_RULE_MINUTES = 366 * 24 * 60
export const MAX_EXDATES = 1000

export function readDurationMinutes(rule: string): number | undefined {
  const match = rule.match(/DURATION:P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?(?=[;\s]|$)/)
  if (!match) return undefined
  return Number(match[1] ?? 0) * 1440 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
}

export function readRuleStart(rule: string): { startAt: Date; timezone?: string } | null {
  const match = rule.match(/DTSTART(?:;TZID=([^:;\s]+))?[:=](\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)/)
  if (!match) return null
  const [, zone, year, month, day, hour, minute, second, utc] = match
  const wall = new Date(year + '-' + month + '-' + day + 'T' + hour + ':' + minute + ':' + second + 'Z')
  if (!Number.isFinite(wall.getTime())) return null
  return { startAt: zone && !utc ? zonedWallDateToInstant(wall, zone) : wall, timezone: zone }
}

export function parseAvailabilityRuleWindow(rule: AvailabilityRuleLike): AvailabilityRuleWindow {
  const fallback = rule.createdAt ? new Date(rule.createdAt) : new Date()
  const start = readRuleStart(rule.rrule)?.startAt ?? (Number.isFinite(fallback.getTime()) ? fallback : new Date())
  const durationMinutes = Math.min(MAX_RULE_MINUTES, Math.max(1, readDurationMinutes(rule.rrule) ?? 60))
  const end = new Date(start.getTime() + durationMinutes * 60000)
  const freq = rule.rrule.match(/FREQ=([A-Z]+)/)?.[1]
  const repeat = freq === 'WEEKLY' ? 'weekly'
    : freq === 'DAILY' && !/COUNT=1(?:[;\s]|$)/.test(rule.rrule) ? 'daily' : 'once'
  return { startAt: start, endAt: end, repeat }
}

// Keep the schedule's local wall clock when an administrator changes its zone.
// One-off full days span consecutive local midnights, even on DST transitions.
export function reanchorRule(rule: AvailabilityRuleLike & { timezone: string }, timezone: string): string {
  const start = readRuleStart(rule.rrule)
  if (!start || rule.timezone === timezone) return rule.rrule
  const wall = zonedWallDate(start.startAt, start.timezone ?? rule.timezone)
  const next = zonedWallDateToInstant(wall, timezone)
  const dtStart = next.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
  const result = rule.rrule.replace(/DTSTART(?:;TZID=[^:;\s]+)?[:=]\d{8}T\d{6}Z?/, 'DTSTART:' + dtStart)
  const window = parseAvailabilityRuleWindow(rule)
  if (window.repeat !== 'once') return result
  const date = zonedDateKey(window.startAt, rule.timezone)
  const oldBounds = zonedDayBounds(date, rule.timezone)
  if (!oldBounds || +oldBounds.start !== +window.startAt || +oldBounds.end !== +window.endAt) return result
  const newBounds = zonedDayBounds(date, timezone)
  if (!newBounds) return result
  return result.replace(/DURATION:P[^;\s]*/, 'DURATION:' + formatDuration((+newBounds.end - +newBounds.start) / 60_000))
}
