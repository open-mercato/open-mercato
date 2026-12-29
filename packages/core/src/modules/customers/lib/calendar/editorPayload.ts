import { projectCalendarInteractionTiming } from '@open-mercato/core/helpers/calendar/interactionTiming'
import type { CalendarItem } from '../../components/calendar/types'
import { calendarEventTypeKeySchema, resolveCalendarEventType } from '../../calendar-event-types'
import { parseRecurrenceRule } from './recurrence'
import { calendarDayEndInstant, calendarDayStartInstant, calendarInstantToWallTime, calendarWallTimeToInstant, defaultCalendarTimezone, isCalendarTimezone } from './timezone'

export type EditorKind = 'meeting' | 'call' | 'email' | 'note' | 'event' | 'task'

export const EDITOR_KINDS: EditorKind[] = ['meeting', 'call', 'email', 'note', 'event', 'task']

export type EditorDateLabel = 'starts' | 'when' | 'sent' | 'logged' | 'due'

export type EditorPeopleMode = 'attendees' | 'participants' | 'to' | 'assignee'

export type EditorKindConfig = {
  dateLabel: EditorDateLabel
  hasEnd: boolean
  hasAllDay: boolean
  hasRepeat: boolean
  location: 'location' | 'phoneLink' | null
  people: EditorPeopleMode | null
  hasPriority: boolean
}

export const KIND_CONFIG: Record<EditorKind, EditorKindConfig> = {
  meeting: { dateLabel: 'starts', hasEnd: true, hasAllDay: true, hasRepeat: true, location: 'location', people: 'attendees', hasPriority: false },
  call: { dateLabel: 'when', hasEnd: false, hasAllDay: true, hasRepeat: true, location: 'phoneLink', people: 'participants', hasPriority: false },
  email: { dateLabel: 'sent', hasEnd: false, hasAllDay: true, hasRepeat: true, location: null, people: 'to', hasPriority: false },
  note: { dateLabel: 'logged', hasEnd: false, hasAllDay: false, hasRepeat: false, location: null, people: null, hasPriority: false },
  event: { dateLabel: 'starts', hasEnd: true, hasAllDay: true, hasRepeat: true, location: 'location', people: 'attendees', hasPriority: false },
  task: { dateLabel: 'due', hasEnd: false, hasAllDay: true, hasRepeat: true, location: null, people: 'assignee', hasPriority: true },
}

const KIND_BY_INTERACTION_TYPE: Record<string, EditorKind> = {
  meeting: 'meeting',
  call: 'call',
  'video-call': 'call',
  email: 'email',
  note: 'note',
  event: 'event',
  webinar: 'event',
  task: 'task',
  todo: 'task',
  deadline: 'task',
}

/** @deprecated Resolve the effective calendar event type and read `behavior.baseKind`. */
export function editorKindOfInteractionType(interactionType: string): EditorKind {
  const parsedKey = calendarEventTypeKeySchema.safeParse(interactionType)
  const effectiveKind = parsedKey.success ? resolveCalendarEventType(parsedKey.data)?.behavior.baseKind : undefined
  if (effectiveKind) return effectiveKind
  return KIND_BY_INTERACTION_TYPE[interactionType] ?? 'meeting'
}

export type EditorTypeOption = { value: string; label: string; icon: string | null }

/** Fallback switcher icons matching the seeded dictionary appearance icons. */
export const EDITOR_KIND_ICONS: Record<EditorKind, string> = {
  meeting: 'lucide:users',
  call: 'lucide:phone-call',
  email: 'lucide:mail',
  note: 'lucide:notebook',
  event: 'lucide:calendar',
  task: 'lucide:check-square',
}

/**
 * Builds the editor's type-switcher options from the tenant `activity-types`
 * dictionary (#3552) so tenant-added types are first-class calendar event types,
 * not just Category values. Field morphology per option resolves through
 * `editorKindOfInteractionType` (custom types get the meeting-shaped default).
 * Falls back to the built-in kinds when the dictionary is empty/unavailable,
 * and always includes the currently selected value (e.g. a since-deleted type
 * on an existing event). Icons come from the dictionary entry appearance with
 * the seeded kind icons as fallback.
 */
export function buildEditorTypeOptions(params: {
  typeLabels: Record<string, string>
  typeIcons?: Record<string, string | null>
  selectedValue: string
  kindLabels: Record<EditorKind, string>
}): EditorTypeOption[] {
  const { typeLabels, typeIcons, selectedValue, kindLabels } = params
  const iconOf = (value: string): string | null =>
    typeIcons?.[value] ?? EDITOR_KIND_ICONS[editorKindOfInteractionType(value)] ?? null
  const dictionaryEntries = Object.entries(typeLabels)
  const options: EditorTypeOption[] = dictionaryEntries.length
    ? dictionaryEntries.map(([value, label]) => ({ value, label, icon: iconOf(value) }))
    : EDITOR_KINDS.map((kind) => ({ value: kind, label: kindLabels[kind], icon: EDITOR_KIND_ICONS[kind] }))
  if (!options.some((option) => option.value === selectedValue)) {
    options.unshift({
      value: selectedValue,
      label: typeLabels[selectedValue] ?? kindLabels[editorKindOfInteractionType(selectedValue)] ?? selectedValue,
      icon: iconOf(selectedValue),
    })
  }
  return options
}

export type EditorRepeatFreq = 'none' | 'daily' | 'weekly'

export type EditorRepeatEndType = 'never' | 'date' | 'count'

export type EditorPriority = 'low' | 'medium' | 'high'

export const PRIORITY_NUMBER: Record<EditorPriority, number> = { low: 10, medium: 50, high: 90 }

export function priorityFromNumber(value: number | null | undefined): EditorPriority {
  if (typeof value !== 'number' || Number.isNaN(value)) return 'medium'
  if (value <= 33) return 'low'
  if (value <= 66) return 'medium'
  return 'high'
}

export type EditorRelatedTo = {
  id: string
  kind: 'person' | 'company' | 'unknown'
  label: string
}

export type EditorParticipant = {
  userId?: string
  name: string
  email?: string
  isCustomer: boolean
  status?: string
  role?: string
  rsvpStatus?: string
}

const CUSTOMER_PARTICIPANT_STATUS = 'customer'

function resolveParticipantStatus(participant: EditorParticipant): string {
  if (participant.isCustomer) return CUSTOMER_PARTICIPANT_STATUS
  if (participant.status && participant.status !== CUSTOMER_PARTICIPANT_STATUS) return participant.status
  return 'pending'
}

/** linkedEntities `type` marker for resource assignments (FK-id + label snapshot). */
export const RESOURCE_LINK_TYPE = 'resource'

export type EditorLinkedEntity = { id: string; type: string; label: string }

export type EditorResource = { id: string; label: string }

export function parseLinkedEntities(raw: unknown): {
  resources: EditorResource[]
  preservedLinkedEntities: EditorLinkedEntity[]
} {
  const resources: EditorResource[] = []
  const preservedLinkedEntities: EditorLinkedEntity[] = []
  if (!Array.isArray(raw)) return { resources, preservedLinkedEntities }
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const { id, type, label } = entry as Record<string, unknown>
    if (typeof id !== 'string' || !id.length || typeof type !== 'string' || !type.length) continue
    const safeLabel = typeof label === 'string' ? label : ''
    if (type === RESOURCE_LINK_TYPE) resources.push({ id, label: safeLabel || id })
    else preservedLinkedEntities.push({ id, type, label: safeLabel })
  }
  return { resources, preservedLinkedEntities }
}

export type EditorFormState = {
  kind: EditorKind
  title: string
  relatedTo: EditorRelatedTo | null
  dealId: string | null
  dealLabel: string | null
  allDay: boolean
  date: string
  startTime: string
  timezone?: string
  endDate: string
  endTime: string
  repeatFreq: EditorRepeatFreq
  repeatDays: boolean[]
  repeatEndType: EditorRepeatEndType
  repeatCount: number
  repeatUntilDate: string
  category: string | null
  location: string
  meetingUrl?: string
  participants: EditorParticipant[]
  resources: EditorResource[]
  preservedLinkedEntities: EditorLinkedEntity[]
  assigneeUserId: string | null
  assigneeName: string | null
  priority: EditorPriority
  description: string
  status: string
}

const MO_FIRST_DAY_TOKENS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const

function padDatePart(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatLocalDateInput(date: Date): string {
  return `${date.getFullYear()}-${padDatePart(date.getMonth() + 1)}-${padDatePart(date.getDate())}`
}

export function formatLocalTimeInput(date: Date): string {
  return `${padDatePart(date.getHours())}:${padDatePart(date.getMinutes())}`
}

function moFirstIndexOfDate(date: Date): number {
  return (date.getDay() + 6) % 7
}

export function defaultRepeatDaysForDateInput(dateInput: string): boolean[] {
  const parsed = new Date(`${dateInput}T00:00:00`)
  return defaultRepeatDays(Number.isNaN(parsed.getTime()) ? new Date() : parsed)
}

function defaultRepeatDays(start: Date): boolean[] {
  const days = [false, false, false, false, false, false, false]
  days[moFirstIndexOfDate(start)] = true
  return days
}

/**
 * Resolves the `ownerUserId` an interaction will actually be SAVED with, so the
 * editor's conflict probe keys on the same owner the grid sees after save (see
 * buildInteractionPayload + the create/update command):
 * - Task (people === 'assignee'): owner = the assignee.
 * - Other kinds: the payload omits owner, so edit preserves the existing owner
 *   and create is ownerless (null) — conflicts then come from participants only.
 */
export function resolveSavedOwnerUserId(
  config: EditorKindConfig,
  form: EditorFormState,
  isEdit: boolean,
  existingOwnerUserId: string | null,
): string | null {
  if (config.people === 'assignee') return form.assigneeUserId ?? null
  return isEdit ? existingOwnerUserId : null
}

export function createDefaultFormState(
  defaultDate?: Date | null,
  now: Date = new Date(),
  range?: { start: Date; end: Date } | null,
): EditorFormState {
  const timezone = defaultCalendarTimezone()
  let startWall: { date: string; time: string }
  let endWall: { date: string; time: string }
  if (range) {
    // The grid hands over real instants; read them back as wall times in the editor's zone so the
    // submit path (`calendarWallTimeToInstant` in that zone) saves the slot the user picked.
    startWall = calendarInstantToWallTime(new Date(range.start), timezone)
    endWall = calendarInstantToWallTime(new Date(range.end), timezone)
  } else {
    // The next whole hour in the editor's zone, placed on the grid day the user opened. Grid days
    // are browser-local dates, so their day is read with local getters, never shifted into the
    // editor zone (a far-away zone would otherwise open the editor on a neighbouring day).
    const nowWall = calendarInstantToWallTime(now, timezone)
    const hourStart = calendarWallTimeToInstant(nowWall.date, `${nowWall.time.slice(0, 2)}:00`, timezone) ?? now
    const nextHour = calendarInstantToWallTime(new Date(hourStart.getTime() + 60 * 60_000), timezone)
    const defaultDay = defaultDate ? formatLocalDateInput(defaultDate) : null
    // When the grid anchor is today and the next whole hour rolls past midnight (23:xx -> 00:00),
    // advance the start date to nextHour.date instead of placing the new event 23 hours in the past.
    const startDate =
      defaultDay && !(defaultDay === nowWall.date && nextHour.date !== nowWall.date)
        ? defaultDay
        : nextHour.date
    startWall = { date: startDate, time: nextHour.time }
    const startInstant = calendarWallTimeToInstant(startWall.date, startWall.time, timezone) ?? hourStart
    endWall = calendarInstantToWallTime(new Date(startInstant.getTime() + 90 * 60_000), timezone)
  }
  return {
    kind: 'meeting',
    timezone,
    title: '',
    relatedTo: null,
    dealId: null,
    dealLabel: null,
    allDay: false,
    date: startWall.date,
    startTime: startWall.time,
    endDate: endWall.date,
    endTime: endWall.time,
    repeatFreq: 'none',
    repeatDays: defaultRepeatDaysForDateInput(startWall.date),
    repeatEndType: 'never',
    repeatCount: 8,
    repeatUntilDate: '',
    category: null,
    location: '',
    meetingUrl: '',
    participants: [],
    resources: [],
    preservedLinkedEntities: [],
    assigneeUserId: null,
    assigneeName: null,
    priority: 'medium',
    description: '',
    status: 'planned',
  }
}

export function buildRecurrenceRule(state: EditorFormState): string | null {
  if (state.repeatFreq === 'none') return null
  let rule: string
  if (state.repeatFreq === 'daily') {
    rule = 'FREQ=DAILY'
  } else {
    const selected = MO_FIRST_DAY_TOKENS.filter((_, index) => state.repeatDays[index])
    const tokens = selected.length > 0
      ? selected
      : [MO_FIRST_DAY_TOKENS[moFirstIndexOfDate(new Date(`${state.date}T00:00:00`))]]
    rule = `FREQ=WEEKLY;BYDAY=${tokens.join(',')}`
  }
  if (state.repeatEndType === 'count') rule += `;COUNT=${state.repeatCount}`
  if (state.repeatEndType === 'date' && state.repeatUntilDate) {
    const until = state.timezone ? calendarDayEndInstant(state.repeatUntilDate, state.timezone) : null
    rule += `;UNTIL=${until ? until.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') : `${state.repeatUntilDate.replace(/-/g, '')}T235959Z`}`
  }
  return rule
}

export function computeDurationMinutes(state: EditorFormState): number | null {
  if (state.allDay) {
    if (state.endDate <= state.date) return null
    const timezone = state.timezone ?? defaultCalendarTimezone()
    const start = calendarDayStartInstant(state.date, timezone)
    const end = calendarDayEndInstant(state.endDate, timezone)
    return start && end ? Math.round((end.getTime() + 1 - start.getTime()) / 60_000) : null
  }
  const start = state.timezone ? calendarWallTimeToInstant(state.date, state.startTime, state.timezone) : new Date(`${state.date}T${state.startTime}:00`)
  const end = state.timezone ? calendarWallTimeToInstant(state.endDate, state.endTime, state.timezone) : new Date(`${state.endDate}T${state.endTime}:00`)
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null
  const minutes = Math.round((end.getTime() - start.getTime()) / 60_000)
  return minutes > 0 ? minutes : null
}

export type BuildPayloadOptions = {
  mode: 'create' | 'edit'
  config?: EditorKindConfig
  id?: string
  initialState?: EditorFormState
  /**
   * When the resources module is loaded the payload owns `linkedEntities`
   * (preserved non-resource links + current resource assignments). When it is
   * not, the key is omitted entirely so edits never clobber links written by
   * other surfaces.
   */
  resourcesEnabled?: boolean
  /**
   * When the staff module is absent the Assignee field is hidden, so the
   * payload omits `ownerUserId` (edit keeps the stored owner untouched).
   */
  staffEnabled?: boolean
}

export function buildInteractionPayload(state: EditorFormState, options: BuildPayloadOptions): Record<string, unknown> {
  const config = options.config ?? KIND_CONFIG[state.kind]
  const time = state.allDay && config.hasAllDay ? '00:00' : state.startTime
  const instant = state.timezone ? (state.allDay && config.hasAllDay ? calendarDayStartInstant(state.date, state.timezone) : calendarWallTimeToInstant(state.date, time, state.timezone)) : new Date(`${state.date}T${time}:00`)
  if (!instant || !Number.isFinite(instant.getTime())) throw new Error('[internal] Invalid calendar local time')
  const scheduledAt = instant.toISOString()
  const recurrenceRule = config.hasRepeat ? buildRecurrenceRule(state) : null
  const recurrenceEnd = recurrenceRule && state.repeatEndType === 'date' && state.repeatUntilDate
    ? state.timezone ? calendarDayEndInstant(state.repeatUntilDate, state.timezone) : new Date(state.repeatUntilDate)
    : null
  if (recurrenceRule && state.repeatEndType === 'date' && state.repeatUntilDate && !recurrenceEnd) throw new Error('[internal] Invalid calendar recurrence day')
  const payload: Record<string, unknown> = {
    ...(options.mode === 'edit' && options.id ? { id: options.id } : {}),
    entityId: state.relatedTo?.id ?? null,
    dealId: state.dealId ?? null,
    interactionType: state.category ?? state.kind,
    title: state.title.trim(),
    body: state.description.trim() || null,
    status: options.mode === 'create' ? 'planned' : state.status,
    date: state.date,
    time,
    scheduledAt,
    ...(state.timezone ? { timezone: state.timezone } : {}),
    durationMinutes: config.hasEnd ? computeDurationMinutes(state) : null,
    allDay: config.hasAllDay ? state.allDay : null,
    location: config.location ? state.location.trim() || null : null,
    ...(state.kind === 'meeting' || state.kind === 'event'
      ? { meetingUrl: state.meetingUrl?.trim() || null }
      : {}),
    recurrenceRule,
    recurrenceEnd: recurrenceEnd?.toISOString() ?? null,
    participants:
      config.people && config.people !== 'assignee' && state.participants.length > 0
        ? state.participants.map((participant) => ({
            userId: participant.userId,
            name: participant.name,
            email: participant.email,
            status: resolveParticipantStatus(participant),
            ...(participant.role ? { role: participant.role } : {}),
            ...(participant.rsvpStatus ? { rsvpStatus: participant.rsvpStatus } : {}),
          }))
        : null,
  }
  if (config.people === 'assignee' && (options.staffEnabled ?? true)) {
    payload.ownerUserId = state.assigneeUserId ?? null
  }
  if (config.hasPriority) payload.priority = PRIORITY_NUMBER[state.priority]
  if (options.resourcesEnabled) {
    const linkedEntities: EditorLinkedEntity[] = [
      ...state.preservedLinkedEntities,
      ...state.resources.map((resource) => ({ id: resource.id, type: RESOURCE_LINK_TYPE, label: resource.label })),
    ]
    payload.linkedEntities = linkedEntities.length > 0 ? linkedEntities : null
  } else if (state.preservedLinkedEntities.length > 0) {
    payload.linkedEntities = state.preservedLinkedEntities
  }
  const initial = options.mode === 'edit' ? options.initialState : undefined
  if (initial) {
    if (initial.status === state.status) delete payload.status
    if (initial.priority === state.priority) delete payload.priority
    if (initial.assigneeUserId === state.assigneeUserId) delete payload.ownerUserId
    if (initial.description === state.description) delete payload.body
    if (initial.category === state.category) {
      if (initial.date === state.date && initial.startTime === state.startTime &&
          initial.timezone === state.timezone && initial.allDay === state.allDay) {
        delete payload.date
        delete payload.time
        delete payload.scheduledAt
        delete payload.timezone
        delete payload.allDay
        if (initial.endDate === state.endDate && initial.endTime === state.endTime) delete payload.durationMinutes
      }
      if (buildRecurrenceRule(initial) === recurrenceRule) {
        delete payload.recurrenceRule
        delete payload.recurrenceEnd
      }
      if (JSON.stringify(initial.participants) === JSON.stringify(state.participants)) delete payload.participants
      if (JSON.stringify(initial.resources) === JSON.stringify(state.resources)) delete payload.linkedEntities
    }
  }
  return payload
}

function readUnknownString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readUnknownNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

type ParsedRepeat = Pick<EditorFormState, 'repeatFreq' | 'repeatDays' | 'repeatEndType' | 'repeatCount' | 'repeatUntilDate'>

function parseRepeatFromRule(rawRule: unknown, start: Date, timezone?: string): ParsedRepeat {
  const wallStart = timezone ? new Date(`${calendarInstantToWallTime(start, timezone).date}T12:00:00`) : start
  const fallback: ParsedRepeat = {
    repeatFreq: 'none',
    repeatDays: defaultRepeatDays(wallStart),
    repeatEndType: 'never',
    repeatCount: 8,
    repeatUntilDate: '',
  }
  const ruleText = readUnknownString(rawRule)
  if (!ruleText) return fallback
  const parsed = parseRecurrenceRule(ruleText)
  if (!parsed) return fallback
  const repeatDays = defaultRepeatDays(wallStart)
  if (parsed.byDay) {
    repeatDays.fill(false)
    for (const jsWeekday of parsed.byDay) repeatDays[(jsWeekday + 6) % 7] = true
  }
  let repeatEndType: EditorRepeatEndType = 'never'
  let repeatCount = 8
  let repeatUntilDate = ''
  if (parsed.count !== null) {
    repeatEndType = 'count'
    repeatCount = parsed.count
  } else if (parsed.until) {
    repeatEndType = 'date'
    repeatUntilDate = timezone ? calendarInstantToWallTime(parsed.until, timezone).date : `${parsed.until.getUTCFullYear()}-${padDatePart(parsed.until.getUTCMonth() + 1)}-${padDatePart(parsed.until.getUTCDate())}`
  }
  return {
    repeatFreq: parsed.freq === 'DAILY' ? 'daily' : 'weekly',
    repeatDays,
    repeatEndType,
    repeatCount,
    repeatUntilDate,
  }
}

function parseParticipants(item: CalendarItem): EditorParticipant[] {
  return item.participants.map((participant) => {
    const status = readUnknownString(participant.status)
    return {
      userId: participant.userId,
      name: participant.name ?? participant.email ?? participant.userId ?? '',
      email: participant.email,
      isCustomer: Boolean(participant.userId) && status === CUSTOMER_PARTICIPANT_STATUS,
      ...(status ? { status } : {}),
      ...(participant.role ? { role: participant.role } : {}),
      ...(participant.rsvpStatus ? { rsvpStatus: participant.rsvpStatus } : {}),
    }
  })
}

export function parseItemToFormState(item: CalendarItem): EditorFormState {
  const kind = editorKindOfInteractionType(item.interactionType)
  const raw = item.raw as Record<string, unknown>
  const { resources, preservedLinkedEntities } = parseLinkedEntities(raw.linkedEntities)
  const timezone = isCalendarTimezone(raw.timezone) ? raw.timezone : defaultCalendarTimezone()
  const master = item.isRecurringOccurrence ? projectCalendarInteractionTiming(item.raw) : null
  const { start, end } = master ?? item
  const startWall = calendarInstantToWallTime(start, timezone)
  const endWall = calendarInstantToWallTime(end, timezone)
  return {
    kind,
    title: item.title,
    relatedTo: item.entityId ? { id: item.entityId, kind: 'unknown', label: '' } : null,
    dealId: item.dealId,
    dealLabel: null,
    allDay: item.allDay,
    timezone,
    date: startWall.date,
    startTime: startWall.time,
    endDate: endWall.date,
    endTime: endWall.time,
    ...parseRepeatFromRule(item.raw.recurrenceRule, start, isCalendarTimezone(raw.timezone) ? timezone : undefined),
    ...(item.raw.recurrenceEnd && isCalendarTimezone(raw.timezone) ? { repeatUntilDate: calendarInstantToWallTime(new Date(item.raw.recurrenceEnd), timezone).date } : {}),
    category: item.interactionType,
    location: item.location ?? '',
    meetingUrl: item.meetingUrl ?? readUnknownString(raw.meetingUrl) ?? '',
    participants: parseParticipants(item),
    resources,
    preservedLinkedEntities,
    assigneeUserId: item.ownerUserId,
    assigneeName: null,
    priority: priorityFromNumber(readUnknownNumber(raw.priority)),
    description: readUnknownString(raw.body) ?? '',
    status: item.raw.status,
  }
}
