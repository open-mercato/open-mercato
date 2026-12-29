import { addDays } from 'date-fns/addDays'
import { addMinutes } from 'date-fns/addMinutes'
import { endOfDay } from 'date-fns/endOfDay'
import { startOfDay } from 'date-fns/startOfDay'
import type { CalendarInteractionPayload } from './interactionPayload'
import { calendarDayEndInstant, calendarDayStartInstant, calendarInstantToWallTime, isCalendarTimezone } from './timezone'

const DEFAULT_DURATION_MINUTES = 30

export function allDaySpanDays(durationMinutes: number | null | undefined): number {
  return Math.max(1, Math.round((durationMinutes ?? 0) / 1440))
}

export function allDayEndInstant(date: string, timezone: string, spanDays: number): Date | null {
  const lastDay = new Date(`${date}T00:00:00Z`)
  lastDay.setUTCDate(lastDay.getUTCDate() + spanDays - 1)
  return calendarDayEndInstant(lastDay.toISOString().slice(0, 10), timezone)
}

export function projectCalendarInteractionTiming(payload: CalendarInteractionPayload) {
  const effectiveStartRaw = payload.occurredAt ?? payload.scheduledAt ?? null
  if (!effectiveStartRaw) return null
  const parsedStart = new Date(effectiveStartRaw)
  if (Number.isNaN(parsedStart.getTime())) return null

  const allDay = payload.allDay === true
  const durationMinutes = payload.durationMinutes ?? DEFAULT_DURATION_MINUTES
  if (!allDay) return { start: parsedStart, end: addMinutes(parsedStart, durationMinutes), allDay }
  const spanDays = allDaySpanDays(durationMinutes)
  if (!isCalendarTimezone(payload.timezone)) {
    return { start: startOfDay(parsedStart), end: endOfDay(addDays(parsedStart, spanDays - 1)), allDay }
  }
  const eventDate = calendarInstantToWallTime(parsedStart, payload.timezone).date
  const start = calendarDayStartInstant(eventDate, payload.timezone)
  const end = allDayEndInstant(eventDate, payload.timezone, spanDays)
  return start && end ? { start, end, allDay } : null
}
