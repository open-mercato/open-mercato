import {
  parseAvailabilityRuleWindow,
  type AvailabilityRepeat,
  type AvailabilityRuleLike,
} from '@open-mercato/core/modules/planner/lib/availabilitySchedule'
import { zonedDateKey, zonedTimeOfDay, zonedWeekday } from '@open-mercato/core/modules/planner/lib/availabilityTimezone'

export type AvailabilityRuleSetOption = {
  id: string
}

export type AvailabilityRuleRef = {
  id: string
}

export type RuleSetTransition = 'switch' | 'reset'

export function resolveRuleSetSelectValue(
  ruleSets: AvailabilityRuleSetOption[],
  selectedRulesetId: string | null | undefined,
): string | undefined {
  if (!selectedRulesetId) return undefined
  return ruleSets.some((ruleSet) => ruleSet.id === selectedRulesetId) ? selectedRulesetId : undefined
}

// Selects which member-level custom rules to delete for a ruleset transition.
// Switching schedules preserves the member's saved custom hours (#2325): only
// an explicit "Reset to schedule" discards them so the shared schedule applies.
export function selectCustomRuleIdsToDelete(
  transition: RuleSetTransition,
  rules: AvailabilityRuleRef[],
): string[] {
  if (transition === 'switch') return []
  return Array.from(new Set(rules.map((rule) => rule.id)))
}

export function requiresResetConfirmation(rules: AvailabilityRuleRef[]): boolean {
  return rules.length > 0
}

export type TimeWindow = { start: string; end: string }

export function parseTimeInput(value: string): { hours: number; minutes: number; minutesOfDay: number } | null {
  const [hours, minutes] = value.split(':').map((part) => Number(part))
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null
  return { hours, minutes, minutesOfDay: hours * 60 + minutes }
}

export function buildWeeklyPayload(windows: TimeWindow[][]): Array<TimeWindow & { weekday: number }> {
  const payload: Array<TimeWindow & { weekday: number }> = []
  const seen = new Set<string>()
  windows.forEach((dayWindows, weekday) => {
    dayWindows.forEach((window) => {
      const start = parseTimeInput(window.start)
      const end = parseTimeInput(window.end)
      if (!start || !end || start.minutesOfDay >= end.minutesOfDay) return
      const key = `${weekday}:${window.start}:${window.end}`
      if (seen.has(key)) return
      seen.add(key)
      payload.push({ weekday, start: window.start, end: window.end })
    })
  })
  return payload
}

export type AvailabilityRuleWallWindow = {
  repeat: AvailabilityRepeat
  weekday: number
  dateKey: string
  start: string
  end: string
}

// Reads a stored rule back as the wall-clock window it was written as, in the
// rule's own declared zone rather than the browser's. Writes anchor DTSTART in
// that zone, so reading it through the host clock showed (and on the next save
// re-stored) a shifted window whenever the two zones differed (#5862).
export function resolveRuleWallWindow(rule: AvailabilityRuleLike & { timezone?: string | null }): AvailabilityRuleWallWindow {
  const window = parseAvailabilityRuleWindow(rule)
  const timeZone = rule.timezone ?? ''
  return {
    repeat: window.repeat,
    weekday: zonedWeekday(window.startAt, timeZone),
    dateKey: zonedDateKey(window.startAt, timeZone),
    start: zonedTimeOfDay(window.startAt, timeZone),
    end: zonedTimeOfDay(window.endAt, timeZone),
  }
}
