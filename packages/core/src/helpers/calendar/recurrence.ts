import { addDays } from 'date-fns/addDays'
import { endOfDay } from 'date-fns/endOfDay'
import { allDayEndInstant, allDaySpanDays } from './interactionTiming'
import { calendarDayStartInstant, calendarInstantToWallTime, calendarRecurrenceWallTimeToInstant, isCalendarTimezone } from './timezone'

export type CalendarRange = { from: Date; to: Date }

type OccurrenceItem = {
  id: string
  start: Date
  end: Date
  allDay: boolean
  raw: { recurrenceRule?: string | null; recurrenceEnd?: string | null; timezone?: string | null }
}

type OccurrenceExpansion<Item> = { items: Item[]; truncated: boolean }

const MAX_OCCURRENCES_PER_WINDOW = 100
const DAY_MS = 24 * 60 * 60 * 1000

const WEEKDAY_TOKENS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

const UNTIL_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/

export type ParsedRecurrenceRule = {
  freq: 'DAILY' | 'WEEKLY'
  byDay: number[] | null
  count: number | null
  until: Date | null
}

function parseUntil(value: string): Date | null {
  const match = UNTIL_PATTERN.exec(value)
  if (!match) return null
  const [, year, month, day, hours, minutes, seconds] = match
  const parsed = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hours), Number(minutes), Number(seconds)),
  )
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function parseRecurrenceRule(rule: string): ParsedRecurrenceRule | null {
  const parts = rule
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts.length === 0) return null

  let freq: ParsedRecurrenceRule['freq'] | null = null
  let byDay: number[] | null = null
  let count: number | null = null
  let until: Date | null = null

  for (const part of parts) {
    const separatorIndex = part.indexOf('=')
    if (separatorIndex <= 0) return null
    const key = part.slice(0, separatorIndex).toUpperCase()
    const value = part.slice(separatorIndex + 1)
    if (key === 'FREQ') {
      if (value !== 'DAILY' && value !== 'WEEKLY') return null
      freq = value
    } else if (key === 'BYDAY') {
      const tokens = value
        .split(',')
        .map((token) => token.trim().toUpperCase())
        .filter((token) => token.length > 0)
      if (tokens.length === 0) return null
      const weekdays: number[] = []
      for (const token of tokens) {
        const weekday = WEEKDAY_TOKENS.indexOf(token as (typeof WEEKDAY_TOKENS)[number])
        if (weekday === -1) return null
        weekdays.push(weekday)
      }
      byDay = weekdays
    } else if (key === 'COUNT') {
      const parsedCount = Number(value)
      if (!Number.isInteger(parsedCount) || parsedCount < 1) return null
      count = parsedCount
    } else if (key === 'UNTIL') {
      const parsedUntil = parseUntil(value)
      if (!parsedUntil) return null
      until = parsedUntil
    } else {
      return null
    }
  }

  if (!freq) return null
  return { freq, byDay, count, until }
}

function parseRecurrenceEndTime(rawRecurrenceEnd: string | null | undefined): number | null {
  if (typeof rawRecurrenceEnd !== 'string' || rawRecurrenceEnd.length === 0) return null
  const parsed = new Date(rawRecurrenceEnd)
  if (Number.isNaN(parsed.getTime())) return null
  const endOfDayLocal = new Date(
    parsed.getUTCFullYear(),
    parsed.getUTCMonth(),
    parsed.getUTCDate(),
    23,
    59,
    59,
    999,
  )
  return endOfDayLocal.getTime()
}

function occursOn(date: Date, rule: ParsedRecurrenceRule, seriesStartWeekday: number): boolean {
  if (rule.freq === 'DAILY') return true
  const allowedWeekdays = [...new Set(rule.byDay ?? [seriesStartWeekday])]
  return allowedWeekdays.includes(date.getDay())
}

function countMatchingDays(startDay: number, endDay: number, rule: ParsedRecurrenceRule, seriesStartWeekday: number): number {
  const dayCount = Math.max(0, endDay - startDay)
  if (rule.freq === 'DAILY') return dayCount
  const allowedWeekdays = [...new Set(rule.byDay ?? [seriesStartWeekday])]
  const fullWeeks = Math.floor(dayCount / 7)
  let matches = fullWeeks * allowedWeekdays.length
  const remainder = dayCount % 7
  const startWeekday = new Date(startDay * DAY_MS).getUTCDay()
  for (let offset = 0; offset < remainder; offset += 1) {
    if (allowedWeekdays.includes((startWeekday + offset) % 7)) matches += 1
  }
  return matches
}

function utcDay(date: Date): number {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS)
}

function expandZonedOccurrences<Item extends OccurrenceItem>(
  item: Item,
  range: CalendarRange,
  rule: ParsedRecurrenceRule,
  timezone: string,
): OccurrenceExpansion<Item> {
  const startWall = calendarInstantToWallTime(item.start, timezone)
  const cursor = new Date(`${startWall.date}T00:00:00Z`)
  const seriesStartDay = Math.floor(cursor.getTime() / DAY_MS)
  const duration = item.end.getTime() - item.start.getTime()
  const spanDays = allDaySpanDays(duration / 60_000)
  const earliestRelevant = new Date(range.from.getTime() - (item.allDay ? spanDays * DAY_MS : Math.max(0, duration)))
  const earliestWallDate = calendarInstantToWallTime(earliestRelevant, timezone).date
  const earliestDay = Math.floor(new Date(`${earliestWallDate}T00:00:00Z`).getTime() / DAY_MS)
  const finalDate = calendarInstantToWallTime(range.to, timezone).date
  const seriesWeekday = cursor.getUTCDay()
  const recurrenceEnd = typeof item.raw.recurrenceEnd === 'string' ? new Date(item.raw.recurrenceEnd).getTime() : null
  const occurrences: Item[] = []
  let occurrenceIndex = 0
  if (earliestDay > seriesStartDay) {
    occurrenceIndex = countMatchingDays(seriesStartDay, earliestDay, rule, seriesWeekday)
    cursor.setUTCDate(cursor.getUTCDate() + earliestDay - seriesStartDay)
  }
  while (cursor.toISOString().slice(0, 10) <= finalDate) {
    const date = cursor.toISOString().slice(0, 10)
    const start = item.allDay ? calendarDayStartInstant(date, timezone) : calendarRecurrenceWallTimeToInstant(date, startWall.time, timezone)
    if (start && ((rule.until && start > rule.until) || (recurrenceEnd !== null && start.getTime() > recurrenceEnd))) break
    const matches = rule.freq === 'DAILY' || (rule.byDay ?? [seriesWeekday]).includes(cursor.getUTCDay())
    if (start && matches) {
      if (rule.count !== null && occurrenceIndex >= rule.count) break
      const end = item.allDay ? allDayEndInstant(date, timezone, spanDays) : new Date(start.getTime() + duration)
      if (end && start <= range.to && end > range.from) {
        if (occurrences.length >= MAX_OCCURRENCES_PER_WINDOW) return { items: occurrences, truncated: true }
        occurrences.push({ ...item, id: `${item.id}:${occurrenceIndex}`, start, end, isRecurringOccurrence: true })
      }
      occurrenceIndex += 1
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return { items: occurrences, truncated: false }
}

export function expandOccurrencesWithLimit<Item extends OccurrenceItem>(
  item: Item,
  range: CalendarRange,
): OccurrenceExpansion<Item> {
  const rawRule = item.raw.recurrenceRule
  if (typeof rawRule !== 'string' || rawRule.trim().length === 0) return { items: [item], truncated: false }
  const rule = parseRecurrenceRule(rawRule)
  if (!rule) return { items: [item], truncated: false }
  if (isCalendarTimezone(item.raw.timezone)) return expandZonedOccurrences(item, range, rule, item.raw.timezone)

  const durationMs = item.end.getTime() - item.start.getTime()
  const spanDays = allDaySpanDays(durationMs / 60_000)
  const recurrenceEndTime = parseRecurrenceEndTime(item.raw.recurrenceEnd)
  const untilTime = rule.until ? rule.until.getTime() : null
  const seriesStartWeekday = item.start.getDay()

  const occurrences: Item[] = []
  let occurrenceIndex = 0
  let cursor = new Date(item.start)
  const seriesStartDay = utcDay(cursor)
  const earliestRelevant = new Date(range.from.getTime() - (item.allDay ? spanDays * DAY_MS : Math.max(0, durationMs)))
  const earliestDay = utcDay(earliestRelevant)
  if (earliestDay > seriesStartDay) {
    occurrenceIndex = countMatchingDays(seriesStartDay, earliestDay, rule, seriesStartWeekday)
    cursor = addDays(cursor, earliestDay - seriesStartDay)
  }

  while (cursor.getTime() <= range.to.getTime()) {
    if (untilTime !== null && cursor.getTime() > untilTime) break
    if (recurrenceEndTime !== null && cursor.getTime() > recurrenceEndTime) break
    if (occursOn(cursor, rule, seriesStartWeekday)) {
      if (rule.count !== null && occurrenceIndex >= rule.count) break
      const occurrenceStart = new Date(cursor)
      const occurrenceEnd = item.allDay
        ? endOfDay(addDays(occurrenceStart, spanDays - 1))
        : new Date(occurrenceStart.getTime() + durationMs)
      if (occurrenceStart.getTime() <= range.to.getTime() && occurrenceEnd.getTime() > range.from.getTime()) {
        if (occurrences.length >= MAX_OCCURRENCES_PER_WINDOW) return { items: occurrences, truncated: true }
        occurrences.push({
          ...item,
          id: `${item.id}:${occurrenceIndex}`,
          start: occurrenceStart,
          end: occurrenceEnd,
          isRecurringOccurrence: true,
        })
      }
      occurrenceIndex += 1
    }
    cursor = addDays(cursor, 1)
  }

  return { items: occurrences, truncated: false }
}
