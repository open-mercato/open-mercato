import type { z } from 'zod'
import type { MeetingEntryPointType } from '@open-mercato/shared/lib/url/meetingEntryPoint'

export type CalendarProviderTransport = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export type CalendarProviderFactoryOptions = {
  transport?: CalendarProviderTransport
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export type CalendarProviderCapabilities = {
  changeNotifications: boolean
  conference: { key: string; labelKey: string } | null
  eventKinds: Array<'focus_time' | 'out_of_office'>
  clientSuppliedIds: boolean
  clientSuppliedIcalUid: boolean
  versionScope: 'event' | 'series'
}

export type CalendarProviderAuthContext = {
  accessToken: string | null
  credentials: Record<string, unknown>
  accountIdentifier: string | null
  signal: AbortSignal
  deadline: number
}

export type CalendarProviderContext = CalendarProviderAuthContext & {
  externalCalendarId: string
}

export type CalendarMeetingEntryPoint = {
  type: MeetingEntryPointType
  uri: string
  label?: string
  pin?: string
  regionCode?: string
}

export type CalendarMeetingDetails = {
  conferenceId?: string
  entryPoints?: CalendarMeetingEntryPoint[]
  notes?: string
}

export type MinimalCancelledEvent = {
  minimal: true
  externalId: string
  seriesExternalId: string | null
  instanceKey: string | null
  status: 'cancelled'
  updatedAt: string | null
  version: string | null
}

export type NormalizedCalendarAttendee = {
  email: string
  name: string | null
  status: 'accepted' | 'declined' | 'tentative' | 'needs_action'
  self: boolean
  resource: boolean
  organizer: boolean
}

export type NormalizedCalendarEvent = {
  externalId: string
  seriesExternalId: string | null
  isSeriesMaster: boolean
  icalUid: string | null
  instanceKey: string
  version: string
  updatedAt: string
  status: 'confirmed' | 'tentative' | 'cancelled'
  kind: 'default' | 'focus_time' | 'out_of_office' | 'working_location' | 'birthday' | 'other'
  isPrivate: boolean
  isBusy: boolean
  title: string | null
  description: { format: 'html' | 'text'; value: string } | null
  location: string | null
  start: string
  end: string
  allDay: boolean
  timezone: string | null
  recurrence: string[] | null
  organizer: { email: string | null; name: string | null; self: boolean } | null
  attendees: NormalizedCalendarAttendee[]
  conference: {
    url: string | null
    provider: string | null
    details: CalendarMeetingDetails | null
    pending: boolean
  } | null
  htmlLink: string | null
  crmInteractionId: string | null
}

export type OutboundCalendarEvent = Omit<
  NormalizedCalendarEvent,
  | 'externalId'
  | 'version'
  | 'updatedAt'
  | 'seriesExternalId'
  | 'isSeriesMaster'
  | 'instanceKey'
  | 'htmlLink'
  | 'isPrivate'
  | 'isBusy'
  | 'kind'
>

export type CalendarNotificationResult =
  | { kind: 'validation'; response: { status: number; body: string; contentType: string } }
  | { kind: 'changes'; items: Array<{ channelId: string; token: string }> }
  | { kind: 'sync' }
  | { kind: 'ignore' }

export type ListChangesResult = {
  events: Array<NormalizedCalendarEvent | MinimalCancelledEvent>
  deletedExternalIds: string[]
  hasMore: boolean
  nextPageState: unknown | null
  nextState: unknown | null
  fullResyncRequired?: boolean
}

export type ListInstancesResult = {
  instances: Array<NormalizedCalendarEvent | MinimalCancelledEvent>
  nextPageState: unknown | null
  coveredUntil: Date
  restartedSlice?: boolean
}

export interface CalendarProviderAdapter {
  providerKey: string
  labelKey: string
  capabilities: CalendarProviderCapabilities
  providerStateSchema: z.ZodType
  predictIcalUid?(idempotencyKey: string): string
  predictExternalId?(idempotencyKey: string): string
  resolvePrimaryCalendar(
    authCtx: CalendarProviderAuthContext,
  ): Promise<{ externalCalendarId: string; timezone: string | null }>
  listChanges(
    ctx: CalendarProviderContext,
    input: {
      state: unknown
      pageState: unknown | null
      mode: 'incremental' | 'full'
      horizon: { from: Date; to: Date }
    },
  ): Promise<ListChangesResult>
  listInstances(
    ctx: CalendarProviderContext,
    input: {
      seriesExternalId: string
      from: Date
      to: Date
      pageState: unknown | null
    },
  ): Promise<ListInstancesResult>
  getEvent(
    ctx: CalendarProviderContext,
    externalId: string,
  ): Promise<NormalizedCalendarEvent | MinimalCancelledEvent | null>
  insertEvent(
    ctx: CalendarProviderContext,
    input: {
      idempotencyKey: string
      event: OutboundCalendarEvent
      requestConference: boolean
      notifyAttendees: boolean
    },
  ): Promise<NormalizedCalendarEvent>
  patchEvent(
    ctx: CalendarProviderContext,
    input: {
      externalId: string
      expectedVersion: string
      event: OutboundCalendarEvent
      notifyAttendees: boolean
    },
  ): Promise<NormalizedCalendarEvent>
  cancelEvent(
    ctx: CalendarProviderContext,
    input: { externalId: string; notifyAttendees: boolean },
  ): Promise<NormalizedCalendarEvent | null>
  deleteEvent(
    ctx: CalendarProviderContext,
    input: { externalId: string; notifyAttendees: boolean },
  ): Promise<void>
  parseNotification?(request: {
    headers: Headers
    body: string
    query: URLSearchParams
  }): CalendarNotificationResult
}

export function isMinimalCancelledEvent(
  event: NormalizedCalendarEvent | MinimalCancelledEvent | null | undefined,
): event is MinimalCancelledEvent {
  return Boolean(event && 'minimal' in event && event.minimal === true)
}
