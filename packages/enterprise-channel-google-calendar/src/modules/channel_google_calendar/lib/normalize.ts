import { calendarInstantToWallTime, isCalendarTimezone } from '@open-mercato/core/helpers/calendar/timezone'
import {
  buildInstanceKey,
  type CalendarMeetingDetails,
  type CalendarMeetingEntryPoint,
  type MinimalCancelledEvent,
  type NormalizedCalendarAttendee,
  type NormalizedCalendarEvent,
  type OutboundCalendarEvent,
} from '@open-mercato/calendar-sync/modules/calendar_sync/lib/provider'
import {
  isAllowedMeetingEntryPointUri,
  isAllowedMeetingUrl,
  type MeetingEntryPointType,
} from '@open-mercato/shared/lib/url/meetingEntryPoint'

export type GoogleCalendarDateTime = {
  dateTime?: string
  date?: string
  timeZone?: string
}

export type GoogleCalendarAttendee = {
  email?: string
  displayName?: string
  responseStatus?: string
  self?: boolean
  resource?: boolean
  organizer?: boolean
}

export type GoogleCalendarConferenceData = {
  conferenceId?: string
  notes?: string
  conferenceSolution?: {
    key?: { type?: string }
    name?: string
  }
  entryPoints?: Array<{
    entryPointType?: string
    uri?: string
    label?: string
    pin?: string
    regionCode?: string
  }>
  createRequest?: {
    requestId?: string
    status?: { statusCode?: string }
  }
}

export type GoogleCalendarRawEvent = {
  id?: string
  etag?: string
  status?: string
  htmlLink?: string
  updated?: string
  summary?: string
  description?: string
  location?: string
  iCalUID?: string
  eventType?: string
  visibility?: string
  transparency?: string
  recurringEventId?: string
  recurrence?: string[]
  originalStartTime?: GoogleCalendarDateTime
  start?: GoogleCalendarDateTime
  end?: GoogleCalendarDateTime
  organizer?: { email?: string; displayName?: string; self?: boolean }
  attendees?: GoogleCalendarAttendee[]
  conferenceData?: GoogleCalendarConferenceData
  hangoutLink?: string
  extendedProperties?: {
    private?: Record<string, string>
  }
}

function mapEventType(raw?: string): NormalizedCalendarEvent['kind'] {
  switch (raw) {
    case 'focusTime':
      return 'focus_time'
    case 'outOfOffice':
      return 'out_of_office'
    case 'workingLocation':
      return 'working_location'
    case 'birthday':
      return 'birthday'
    case 'default':
    case undefined:
      return 'default'
    default:
      return 'other'
  }
}

function mapAttendeeStatus(raw?: string): NormalizedCalendarAttendee['status'] {
  switch (raw) {
    case 'accepted':
      return 'accepted'
    case 'declined':
      return 'declined'
    case 'tentative':
      return 'tentative'
    default:
      return 'needs_action'
  }
}

function mapEntryPointType(raw?: string): MeetingEntryPointType {
  if (raw === 'video' || raw === 'phone' || raw === 'sip') return raw
  return 'more'
}

function normalizeConference(
  raw: GoogleCalendarRawEvent,
): NormalizedCalendarEvent['conference'] {
  const conf = raw.conferenceData
  const pending = conf?.createRequest?.status?.statusCode === 'pending'
  if (!conf && !raw.hangoutLink) return null

  const entryPoints: CalendarMeetingEntryPoint[] = []
  for (const ep of conf?.entryPoints ?? []) {
    const epType = mapEntryPointType(ep.entryPointType)
    if (entryPoints.length >= 10) break
    if (!ep.uri || ep.uri.length > 2048 || !isAllowedMeetingEntryPointUri(epType, ep.uri)) continue
    entryPoints.push({
      type: epType,
      uri: ep.uri,
      ...(ep.label ? { label: ep.label.slice(0, 200) } : {}),
      ...(ep.pin ? { pin: ep.pin.slice(0, 50) } : {}),
      ...(ep.regionCode ? { regionCode: ep.regionCode.slice(0, 10) } : {}),
    })
  }

  const videoUrl =
    entryPoints.find((e) => e.type === 'video' && isAllowedMeetingUrl(e.uri))?.uri ??
    (raw.hangoutLink && raw.hangoutLink.length <= 2048 && isAllowedMeetingUrl(raw.hangoutLink) ? raw.hangoutLink : null)

  const solutionType = conf?.conferenceSolution?.key?.type
  const provider =
    solutionType === 'hangoutsMeet' || raw.hangoutLink
      ? 'google_meet'
      : (conf?.conferenceSolution?.name || solutionType)
          ?.replace(/([a-z])([A-Z])/g, '$1_$2')
          .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 50) || null

  const details: CalendarMeetingDetails = {
    ...(conf?.conferenceId ? { conferenceId: conf.conferenceId.slice(0, 200) } : {}),
    ...(entryPoints.length > 0 ? { entryPoints } : {}),
    ...(conf?.notes ? { notes: conf.notes.slice(0, 2000) } : {}),
  }

  if (!videoUrl && Object.keys(details).length === 0 && !pending) return null

  return {
    url: videoUrl,
    provider,
    details: Object.keys(details).length > 0 ? details : null,
    pending,
  }
}

function resolveStartIso(dt?: GoogleCalendarDateTime): { iso: string; allDay: boolean; timezone: string | null } | null {
  if (!dt) return null
  if (dt.dateTime) {
    const parsed = new Date(dt.dateTime)
    if (Number.isNaN(parsed.getTime())) return null
    return { iso: parsed.toISOString(), allDay: false, timezone: dt.timeZone ?? null }
  }
  if (dt.date) {
    const parsed = new Date(`${dt.date}T00:00:00.000Z`)
    if (Number.isNaN(parsed.getTime())) return null
    return { iso: parsed.toISOString(), allDay: true, timezone: dt.timeZone ?? null }
  }
  return null
}

function buildGoogleInstanceKey(raw: GoogleCalendarRawEvent): string {
  if (!raw.recurringEventId || !raw.originalStartTime) return ''
  const orig = raw.originalStartTime
  if (orig.date) {
    return buildInstanceKey({ originalStart: orig.date, allDay: true, timezone: orig.timeZone ?? null })
  }
  if (orig.dateTime) {
    return buildInstanceKey({
      originalStart: orig.dateTime,
      allDay: false,
      timezone: orig.timeZone ?? null,
    })
  }
  return ''
}

export type GoogleNormalizeResult =
  | { kind: 'event'; event: NormalizedCalendarEvent }
  | { kind: 'minimal_cancelled'; event: MinimalCancelledEvent }
  | { kind: 'deleted_id'; externalId: string }
  | { kind: 'skip' }

export function normalizeGoogleEvent(raw: GoogleCalendarRawEvent): GoogleNormalizeResult {
  const externalId = raw.id?.trim()
  if (!externalId) return { kind: 'skip' }

  const status: NormalizedCalendarEvent['status'] =
    raw.status === 'cancelled'
      ? 'cancelled'
      : raw.status === 'tentative'
        ? 'tentative'
        : 'confirmed'

  const startInfo = resolveStartIso(raw.start)
  const endInfo = resolveStartIso(raw.end)

  if (status === 'cancelled' && (!raw.updated || !startInfo || !endInfo)) {
    if (raw.recurringEventId) {
      const instanceKey = buildGoogleInstanceKey(raw)
      return {
        kind: 'minimal_cancelled',
        event: {
          minimal: true,
          externalId,
          seriesExternalId: raw.recurringEventId,
          instanceKey: instanceKey || null,
          status: 'cancelled',
          updatedAt: raw.updated ?? null,
          version: raw.etag ?? null,
        },
      }
    }
    return { kind: 'deleted_id', externalId }
  }

  if (!startInfo || !endInfo) {
    return { kind: 'skip' }
  }

  const instanceKey = buildGoogleInstanceKey(raw)
  const isSeriesMaster = Boolean(raw.recurrence && raw.recurrence.length > 0 && !raw.recurringEventId)
  const isPrivate = raw.visibility === 'private' || raw.visibility === 'confidential'
  const isBusy = raw.transparency !== 'transparent'
  const tagStart = typeof raw.description === 'string' ? raw.description.search(/<[a-z]/i) : -1
  const description =
    typeof raw.description === 'string' && raw.description.length > 0
      ? {
          format: (tagStart >= 0 && raw.description.lastIndexOf('>') > tagStart ? 'html' : 'text') as 'html' | 'text',
          value: raw.description,
        }
      : null

  const attendees: NormalizedCalendarAttendee[] = (raw.attendees ?? [])
    .filter((a): a is GoogleCalendarAttendee & { email: string } => Boolean(a.email?.trim()))
    .map((a) => ({
      email: a.email.trim().toLowerCase(),
      name: a.displayName?.trim() || null,
      status: mapAttendeeStatus(a.responseStatus),
      self: Boolean(a.self),
      resource: Boolean(a.resource),
      organizer: Boolean(a.organizer),
    }))

  const event: NormalizedCalendarEvent = {
    externalId,
    seriesExternalId: raw.recurringEventId ?? null,
    isSeriesMaster,
    icalUid: raw.iCalUID?.trim() || null,
    instanceKey,
    version: raw.etag ?? '',
    updatedAt: raw.updated ? new Date(raw.updated).toISOString() : new Date().toISOString(),
    status,
    kind: mapEventType(raw.eventType),
    isPrivate,
    isBusy,
    title: raw.summary ?? null,
    description,
    location: raw.location ?? null,
    start: startInfo.iso,
    end: endInfo.iso,
    allDay: startInfo.allDay,
    timezone: startInfo.timezone ?? endInfo.timezone ?? null,
    recurrence: raw.recurrence && raw.recurrence.length > 0 ? [...raw.recurrence] : null,
    organizer: raw.organizer
      ? {
          email: raw.organizer.email?.trim().toLowerCase() ?? null,
          name: raw.organizer.displayName?.trim() ?? null,
          self: Boolean(raw.organizer.self),
        }
      : null,
    attendees,
    conference: normalizeConference(raw),
    htmlLink: raw.htmlLink ?? null,
    crmInteractionId: raw.extendedProperties?.private?.omInteractionId ?? null,
  }

  return { kind: 'event', event }
}

export function buildGoogleEventBody(
  event: OutboundCalendarEvent,
  options?: {
    patch?: boolean
    clientEventId?: string
    requestConference?: boolean
    conferenceRequestId?: string
  },
): Record<string, unknown> {
  const startDate = new Date(event.start)
  const endDate = new Date(event.end)
  const dateZone = isCalendarTimezone(event.timezone) ? event.timezone : 'UTC'

  const start = event.allDay
    ? { date: calendarInstantToWallTime(startDate, dateZone).date }
    : {
        dateTime: startDate.toISOString(),
        ...(event.timezone ? { timeZone: event.timezone } : {}),
      }
  const end = event.allDay
    ? { date: calendarInstantToWallTime(endDate, dateZone).date }
    : {
        dateTime: endDate.toISOString(),
        ...(event.timezone ? { timeZone: event.timezone } : {}),
      }

  const body: Record<string, unknown> = {
    ...(options?.clientEventId ? { id: options.clientEventId } : {}),
    ...(options?.patch ? { status: event.status, description: '', location: '', recurrence: [] } : {}),
    summary: event.title ?? '',
    ...(event.description?.value ? { description: event.description.value } : {}),
    ...(event.location ? { location: event.location } : {}),
    start,
    end,
    ...(event.recurrence && event.recurrence.length > 0 ? { recurrence: event.recurrence.map(line => line.replace(/^FREQ=/i, 'RRULE:FREQ=')) } : {}),
    attendees: event.attendees.map((a) => ({
      email: a.email,
      ...(a.name ? { displayName: a.name } : {}),
    })),
    ...(event.crmInteractionId
      ? {
          extendedProperties: {
            private: {
              omInteractionId: event.crmInteractionId,
            },
          },
        }
      : {}),
  }

  if (options?.requestConference) {
    body.conferenceData = {
      createRequest: {
        requestId: options.conferenceRequestId ?? `om-${Date.now()}`,
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    }
  }

  return body
}
