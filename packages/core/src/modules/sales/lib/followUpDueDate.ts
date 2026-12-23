import { calendarInstantToWallTime, isCalendarTimezone } from '@open-mercato/core/helpers/calendar/timezone'

export type FollowUpDueDate = { dueDate: string | null; allDay: boolean }

type ScheduledTask = { scheduledAt?: Date | null; allDay?: boolean | null; timezone?: string | null }

/**
 * An all-day follow-up is due on a calendar day, not at an instant: it is returned as that day
 * (YYYY-MM-DD) in the task's own timezone, so a viewer in another timezone sees the same date.
 * A follow-up with a time stays an ISO instant.
 */
export function serializeFollowUpDueDate(task: ScheduledTask): FollowUpDueDate {
  const scheduledAt = task.scheduledAt ?? null
  if (!scheduledAt) return { dueDate: null, allDay: Boolean(task.allDay) }
  if (!task.allDay) return { dueDate: scheduledAt.toISOString(), allDay: false }
  if (task.timezone && isCalendarTimezone(task.timezone)) {
    return { dueDate: calendarInstantToWallTime(scheduledAt, task.timezone).date, allDay: true }
  }
  return { dueDate: scheduledAt.toISOString().slice(0, 10), allDay: true }
}
