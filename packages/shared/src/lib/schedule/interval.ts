/**
 * Canonical interval-format rules for recurring schedules.
 *
 * Both the scheduler runtime and the API validators that reject a schedule
 * before it is persisted read the format from here, so the documented format
 * (`<number><unit>`, e.g. `15m`, `1h`, `24h`) cannot drift between the layer
 * that accepts a value and the layer that has to run it.
 */
export const MIN_SCHEDULE_INTERVAL_MS = 60 * 1000

/**
 * Date's upper time value, in milliseconds. A recurring schedule must also
 * leave enough room for the base timestamp of its next run.
 */
export const MAX_SCHEDULE_INTERVAL_MS = 8_640_000_000_000_000

export const SCHEDULE_INTERVAL_PATTERN = /^(\d+)(s|m|h|d)$/

const UNIT_MULTIPLIERS: Record<string, number> = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
}

export type ScheduleIntervalUnit = 's' | 'm' | 'h' | 'd'

export type ScheduleIntervalParts = {
  amount: number
  unit: ScheduleIntervalUnit
}

export function matchScheduleInterval(interval: string): ScheduleIntervalParts | null {
  const match = SCHEDULE_INTERVAL_PATTERN.exec(interval)
  if (!match) return null
  return { amount: Number.parseInt(match[1], 10), unit: match[2] as ScheduleIntervalUnit }
}

/** @deprecated For scheduling use parseBoundedScheduleInterval. Retained for duration conversion. earliest-removal=0.14.0 */
export function parseScheduleInterval(interval: string): number {
  const parts = matchScheduleInterval(interval)
  if (!parts) {
    throw new Error(`Invalid interval format: ${interval}. Expected format: <number><unit> (e.g., 15m, 2h, 1d)`)
  }
  return parts.amount * UNIT_MULTIPLIERS[parts.unit]
}

/** @deprecated For writes use isValidBoundedScheduleInterval. This checks format and minimum only. earliest-removal=0.14.0 */
export function isValidScheduleInterval(interval: string): boolean {
  const parts = matchScheduleInterval(interval)
  if (!parts) return false
  return parts.amount * UNIT_MULTIPLIERS[parts.unit] >= MIN_SCHEDULE_INTERVAL_MS
}

function fitsScheduleDate(ms: number, baseMs: number): boolean {
  return Number.isSafeInteger(ms) && ms <= MAX_SCHEDULE_INTERVAL_MS &&
    Number.isSafeInteger(baseMs) && Math.abs(baseMs) <= MAX_SCHEDULE_INTERVAL_MS &&
    baseMs + ms <= MAX_SCHEDULE_INTERVAL_MS
}

/** Allows persisted sub-minute intervals so the scheduler can apply its legacy minimum. */
export function parseBoundedScheduleInterval(interval: string, baseMs = Date.now()): number {
  const ms = parseScheduleInterval(interval)
  if (!fitsScheduleDate(ms, baseMs)) {
    throw new Error(`Interval exceeds maximum supported duration: ${interval}`)
  }
  return ms
}

export function isValidBoundedScheduleInterval(interval: string, baseMs = Date.now()): boolean {
  const parts = matchScheduleInterval(interval)
  if (!parts) return false
  const ms = parts.amount * UNIT_MULTIPLIERS[parts.unit]
  return ms >= MIN_SCHEDULE_INTERVAL_MS && fitsScheduleDate(ms, baseMs)
}
