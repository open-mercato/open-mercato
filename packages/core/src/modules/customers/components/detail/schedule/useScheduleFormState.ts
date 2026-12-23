import * as React from 'react'
import { resolveTaskTitle } from '../taskTitle'
import type { InteractionBodyFormat } from '../../../data/validators'
import type { ActivityType } from './fieldConfig'
import { isDateRequired, resolveScheduleActivityType } from './fieldConfig'
import { scheduleTimeZone, scheduleWallTimeToInstant, toScheduleWallTime } from './scheduleWallTime'

export type RsvpStatus = 'pending' | 'accepted' | 'declined' | 'tentative'

export type Participant = {
  userId?: string
  name: string
  email?: string
  color?: string
  status?: RsvpStatus
}

export type LinkedEntity = {
  id: string
  type: 'company' | 'deal' | 'offer' | 'sales:order'
  label: string
}

export type ScheduleActivityEditData = {
  id: string
  /** Record version for the OSS optimistic-lock header on edit (#2055). */
  updatedAt?: string | null
  /**
   * The activity's own linked person/company id, captured at edit time. Callers
   * that show activities from more than one entity (e.g. the deal detail page's
   * multi-entity activity list) must set this so `ScheduleActivityDialog` keeps
   * the edit payload's `entityId` pinned to the activity's actual record instead
   * of whichever entity happens to be selected in the host page's picker (#6050).
   */
  entityId?: string | null
  interactionType?: string
  title?: string | null
  body?: string | null
  bodyFormat?: InteractionBodyFormat | null
  scheduledAt?: string | null
  /**
   * Historical timestamp for completed activities (status `done`). Required for
   * the edit prefill to restore the original date/time instead of falling back
   * to "today" (#1807).
   */
  occurredAt?: string | null
  durationMinutes?: number | null
  /** Interaction priority column (0-100, nullable) backing the task priority control (#5943). */
  priority?: number | null
  location?: string | null
  allDay?: boolean | null
  recurrenceRule?: string | null
  recurrenceEnd?: string | null
  participants?: Array<{ userId?: string; name?: string; email?: string; status?: string }> | null
  reminderMinutes?: number | null
  visibility?: string | null
  linkedEntities?: Array<{ id: string; type: string; label: string }> | null
  guestPermissions?: { canInviteOthers?: boolean; canModify?: boolean; canSeeList?: boolean } | null
}

export const PARTICIPANT_COLORS = [
  'bg-chart-emerald',
  'bg-chart-blue',
  'bg-chart-orange',
  'bg-chart-violet',
  'bg-chart-pink',
  'bg-chart-teal',
]

// Per-Figma defaults for the Reminder dropdown when the user picks an activity
// type. Meeting/email keep the standard 15 min; tasks default to 1 day (1440 min)
// because they're plan-ahead artefacts; calls default to 5 min as a stand-in for
// the Figma "After call ends" treatment (which would need a non-numeric sentinel
// in the API contract — tracked as a follow-up).
const DEFAULT_REMINDER_MINUTES: Record<ActivityType, number> = {
  meeting: 15,
  call: 5,
  task: 1440,
  email: 15,
  note: 15,
}

// Create-mode date/time defaults. A fixed morning slot made every activity opened
// later in the day start in the past, so the seed is always computed forward from
// "now" (#5940): tasks are plan-ahead artefacts and default to the end of the
// working day, everything else to the next half-hour slot.
const DEFAULT_SLOT_MINUTES = 30
const TASK_DEFAULT_HOUR = 17
const NEXT_DAY_START_HOUR = 9

function padDatePart(value: number): string {
  return String(value).padStart(2, '0')
}

function wallClock(date: string, minutesOfDay: number): { date: string; time: string } {
  return { date, time: `${padDatePart(Math.floor(minutesOfDay / 60))}:${padDatePart(minutesOfDay % 60)}` }
}

function nextDay(date: string): string {
  const next = new Date(`${date}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString().slice(0, 10)
}

/**
 * Default start moment for a newly created activity of `type`, always strictly
 * after `now` so a brand-new record is never born overdue (#5940). The working-day
 * hours and slots are read on the wall clock of `timeZone` (the configured display
 * zone by default), the clock the dialog shows.
 */
export function resolveDefaultActivityStart(type: ActivityType, now: Date, timeZone: string = scheduleTimeZone()): Date {
  const today = toScheduleWallTime(now, timeZone)
  const [hours, minutes] = today.time.split(':').map(Number)
  const minuteOfDay = hours * 60 + minutes
  const toInstant = (wall: { date: string; time: string }) => scheduleWallTimeToInstant(wall.date, wall.time, timeZone)
  if (type === 'task') {
    const endOfWorkingDay = toInstant(wallClock(today.date, TASK_DEFAULT_HOUR * 60))
    if (endOfWorkingDay && endOfWorkingDay.getTime() > now.getTime()) return endOfWorkingDay
  }
  const slot = minuteOfDay + (DEFAULT_SLOT_MINUTES - (minuteOfDay % DEFAULT_SLOT_MINUTES))
  const next = slot < 24 * 60 ? wallClock(today.date, slot) : wallClock(nextDay(today.date), NEXT_DAY_START_HOUR * 60)
  return toInstant(next) ?? new Date(now.getTime() + DEFAULT_SLOT_MINUTES * 60_000)
}

export function resolveActivityStartOnDay(type: ActivityType, selectedDate: Date, now: Date = new Date()): Date {
  const timeZone = scheduleTimeZone()
  const date = `${selectedDate.getFullYear()}-${padDatePart(selectedDate.getMonth() + 1)}-${padDatePart(selectedDate.getDate())}`
  const today = toScheduleWallTime(now, timeZone).date
  const defaultStart = resolveDefaultActivityStart(type, now, timeZone)
  if (date === today) return defaultStart
  const time = date > today
    ? wallClock(date, (type === 'task' ? TASK_DEFAULT_HOUR : NEXT_DAY_START_HOUR) * 60).time
    : toScheduleWallTime(defaultStart, timeZone).time
  return scheduleWallTimeToInstant(date, time, timeZone) ?? defaultStart
}

function formatLocalDateInput(date: Date): string {
  return toScheduleWallTime(date).date
}

function formatLocalTimeInput(date: Date): string {
  return toScheduleWallTime(date).time
}

interface UseScheduleFormStateParams {
  open: boolean
  editData: ScheduleActivityEditData | null | undefined
}

export function useScheduleFormState({ open, editData }: UseScheduleFormStateParams) {
  // An empty `id` is the menu-driven "New X" convention — a create with a preset
  // type, not an edit. The save path already reads it this way (`isSaveEdit`), so
  // the seeding below must agree or new records inherit edit-mode fallbacks (#5940).
  const isEditing = Boolean(editData?.id)
  const [initialStart] = React.useState(() => resolveDefaultActivityStart('meeting', new Date()))
  // Holds the raw persisted/selected interaction type — may be a built-in Event, a
  // custom dictionary key, or a historical key the type picker no longer offers
  // (#7486). Lookups into the five-kind presentation maps (`FIELD_VISIBILITY`,
  // `TYPE_CHROME`, `DEFAULT_REMINDER_MINUTES`) must resolve through
  // `resolveScheduleActivityType` first; this state is saved back verbatim.
  const [activityType, setActivityType] = React.useState<string>('meeting')
  const [title, setTitle] = React.useState('')
  const [date, setDate] = React.useState(() => formatLocalDateInput(initialStart))
  const [startTime, setStartTime] = React.useState(() => formatLocalTimeInput(initialStart))
  const [duration, setDuration] = React.useState(30)
  const [allDay, setAllDay] = React.useState(false)
  const [description, setDescription] = React.useState('')
  const [markdownEnabled, setMarkdownEnabled] = React.useState(() => editData?.bodyFormat !== 'text')
  const [location, setLocation] = React.useState('')
  const [reminderMinutes, setReminderMinutes] = React.useState(15)
  const [visibility, setVisibility] = React.useState('team')
  const [participants, setParticipants] = React.useState<Participant[]>([])
  const [linkedEntities, setLinkedEntities] = React.useState<LinkedEntity[]>([])
  const [recurrenceEnabled, setRecurrenceEnabled] = React.useState(false)
  const [recurrenceDays, setRecurrenceDays] = React.useState<boolean[]>([true, false, true, false, false, false, false])
  const [recurrenceEndType, setRecurrenceEndType] = React.useState<'never' | 'count' | 'date'>('never')
  const [recurrenceCount, setRecurrenceCount] = React.useState('8')
  const [recurrenceEndDate, setRecurrenceEndDate] = React.useState('')
  const [conflict, setConflict] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [guestPermissions, setGuestPermissions] = React.useState({ canInviteOthers: true, canModify: false, canSeeList: true })

  React.useEffect(() => {
    if (open) {
      setMarkdownEnabled(editData?.bodyFormat !== 'text')
      if (editData) {
        // Edit mode: populate from existing interaction
        const rawType = editData.interactionType ?? 'meeting'
        const resolvedType = resolveScheduleActivityType(rawType)
        setActivityType(rawType)
        setTitle(editData.interactionType === 'task'
          ? resolveTaskTitle(editData.title, editData.body)
          : editData.title ?? '')
        // `scheduledAt` is the canonical term of anything that was ever planned, so it
        // wins whenever it is set: the save path recomputes `scheduledAt` from these
        // seeded date/time fields, and seeding from `occurredAt` first silently
        // overwrote a completed task's due date on unrelated edits (#5939).
        // `occurredAt` stays the fallback for purely historical entries (a logged call
        // or note) that never had a `scheduledAt`, so editing those still restores
        // their actual moment instead of falling back to "today" (#1807).
        // Seed on the wall clock of the configured display zone, the zone the
        // activity cards render in, so the dialog shows the time the card shows.
        const sourceTimestamp = editData.scheduledAt ?? editData.occurredAt ?? null
        const seedDate = sourceTimestamp ? new Date(sourceTimestamp) : null
        const seedDateValid = seedDate !== null && !Number.isNaN(seedDate.getTime())
        // A real edit of an undated task must stay undated: falling back to a
        // computed default here would silently give a backlog item a due date on
        // the next save (#5941). Menu-driven "New Task" (no id yet, so `isEditing`
        // is false) still gets the create-mode default so #5940's forward-seeded
        // default keeps working.
        if (isEditing && !seedDateValid && !isDateRequired(resolvedType)) {
          setDate('')
          setStartTime('')
        } else {
          const dateForForm = seedDateValid ? (seedDate as Date) : resolveDefaultActivityStart(resolvedType, new Date())
          setDate(formatLocalDateInput(dateForForm))
          setStartTime(formatLocalTimeInput(dateForForm))
        }
        setDuration(editData.durationMinutes ?? 30)
        setAllDay(editData.allDay ?? false)
        setDescription(editData.body ?? '')
        setLocation(editData.location ?? '')
        // Use per-type default when the editData omits an explicit reminder
        // (the menu-driven "New X" flow opens the dialog with `reminderMinutes: null`).
        setReminderMinutes(editData.reminderMinutes ?? DEFAULT_REMINDER_MINUTES[resolvedType])
        setVisibility(editData.visibility ?? 'team')
        setParticipants(
          Array.isArray(editData.participants)
            ? editData.participants.map((p, i) => ({
                userId: p.userId,
                name: p.name ?? p.email ?? p.userId ?? '',
                email: p.email,
                color: PARTICIPANT_COLORS[i % PARTICIPANT_COLORS.length],
                status: (p.status ?? 'pending') as RsvpStatus,
              }))
            : [],
        )
        setLinkedEntities(
          Array.isArray(editData.linkedEntities)
            ? editData.linkedEntities.map((e) => ({ id: e.id, type: e.type as LinkedEntity['type'], label: e.label }))
            : [],
        )
        if (editData.recurrenceRule) {
          setRecurrenceEnabled(true)
          // Parse RRULE to set days and end type
          const rule = editData.recurrenceRule
          const byDayMatch = rule.match(/BYDAY=([A-Z,]+)/)
          if (byDayMatch) {
            const dayNames = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
            const activeDays = byDayMatch[1].split(',')
            setRecurrenceDays(dayNames.map((d) => activeDays.includes(d)))
          }
          const countMatch = rule.match(/COUNT=(\d+)/)
          const untilMatch = rule.match(/UNTIL=(\d{8})/)
          if (countMatch) {
            setRecurrenceEndType('count')
            setRecurrenceCount(countMatch[1])
          } else if (untilMatch) {
            setRecurrenceEndType('date')
            const raw = untilMatch[1]
            setRecurrenceEndDate(`${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`)
          } else {
            setRecurrenceEndType('never')
          }
        } else {
          setRecurrenceEnabled(false)
        }
        if (editData.guestPermissions) {
          setGuestPermissions({
            canInviteOthers: editData.guestPermissions.canInviteOthers ?? true,
            canModify: editData.guestPermissions.canModify ?? false,
            canSeeList: editData.guestPermissions.canSeeList ?? true,
          })
        }
      } else {
        // Create mode: reset all fields
        const defaultStart = resolveDefaultActivityStart('meeting', new Date())
        setActivityType('meeting')
        setTitle('')
        setDate(formatLocalDateInput(defaultStart))
        setStartTime(formatLocalTimeInput(defaultStart))
        setDuration(30)
        setAllDay(false)
        setDescription('')
        setLocation('')
        setReminderMinutes(DEFAULT_REMINDER_MINUTES.meeting)
        setVisibility('team')
        setParticipants([])
        setLinkedEntities([])
        setRecurrenceEnabled(false)
      }
      setConflict(null)
    }
    return () => {
      // Safety net: restore body scroll if Radix Dialog fails to clean up
      document.body.style.removeProperty('overflow')
      document.body.style.removeProperty('pointer-events')
    }
  }, [open, editData, isEditing])

  // Update the Reminder default when the activity type changes in create mode.
  // Skipped in edit mode (the persisted value wins), and gated by `open` to
  // avoid flipping the default in a closed-but-mounted dialog.
  const lastReminderTypeRef = React.useRef<string>('meeting')
  React.useEffect(() => {
    if (!open || isEditing) {
      lastReminderTypeRef.current = activityType
      return
    }
    if (lastReminderTypeRef.current === activityType) return
    lastReminderTypeRef.current = activityType
    setReminderMinutes(DEFAULT_REMINDER_MINUTES[resolveScheduleActivityType(activityType)])
  }, [activityType, isEditing, open])

  const removeParticipant = React.useCallback((index: number) => {
    setParticipants((prev) => prev.filter((_, i) => i !== index))
  }, [])

  const toggleRecurrenceDay = React.useCallback((index: number) => {
    setRecurrenceDays((prev) => {
      const next = [...prev]
      next[index] = !next[index]
      return next
    })
  }, [])

  return {
    activityType,
    setActivityType,
    title,
    setTitle,
    date,
    setDate,
    startTime,
    setStartTime,
    duration,
    setDuration,
    allDay,
    setAllDay,
    description,
    setDescription,
    markdownEnabled,
    setMarkdownEnabled,
    location,
    setLocation,
    reminderMinutes,
    setReminderMinutes,
    visibility,
    setVisibility,
    participants,
    setParticipants,
    linkedEntities,
    setLinkedEntities,
    recurrenceEnabled,
    setRecurrenceEnabled,
    recurrenceDays,
    setRecurrenceDays,
    recurrenceEndType,
    setRecurrenceEndType,
    recurrenceCount,
    setRecurrenceCount,
    recurrenceEndDate,
    setRecurrenceEndDate,
    conflict,
    setConflict,
    saving,
    setSaving,
    guestPermissions,
    setGuestPermissions,
    removeParticipant,
    toggleRecurrenceDay,
  }
}
