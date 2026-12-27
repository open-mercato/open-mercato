import { z } from 'zod'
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

export const calendarMeetingEntryPointSchema = z.object({
  type: z.enum(['video', 'phone', 'sip', 'more']),
  uri: z.string().min(1),
  label: z.string().optional(),
  pin: z.string().optional(),
  regionCode: z.string().optional(),
})

export const calendarMeetingDetailsSchema = z.object({
  conferenceId: z.string().optional(),
  entryPoints: z.array(calendarMeetingEntryPointSchema).optional(),
  notes: z.string().optional(),
})

export const normalizedCalendarAttendeeSchema = z.object({
  email: z.string().min(1),
  name: z.string().nullable(),
  status: z.enum(['accepted', 'declined', 'tentative', 'needs_action']),
  self: z.boolean(),
  resource: z.boolean(),
  organizer: z.boolean(),
})

export const minimalCancelledEventSchema = z.object({
  minimal: z.literal(true),
  externalId: z.string().min(1),
  seriesExternalId: z.string().nullable(),
  instanceKey: z.string().nullable(),
  status: z.literal('cancelled'),
  updatedAt: z.string().nullable(),
  version: z.string().nullable(),
})

export const normalizedCalendarEventSchema = z.object({
  externalId: z.string().min(1),
  seriesExternalId: z.string().nullable(),
  isSeriesMaster: z.boolean(),
  icalUid: z.string().nullable(),
  instanceKey: z.string(),
  version: z.string(),
  updatedAt: z.string().min(1),
  status: z.enum(['confirmed', 'tentative', 'cancelled']),
  kind: z.enum(['default', 'focus_time', 'out_of_office', 'working_location', 'birthday', 'other']),
  isPrivate: z.boolean(),
  isBusy: z.boolean(),
  title: z.string().nullable(),
  description: z.object({ format: z.enum(['html', 'text']), value: z.string() }).nullable(),
  location: z.string().nullable(),
  start: z.string().min(1),
  end: z.string().min(1),
  allDay: z.boolean(),
  timezone: z.string().nullable(),
  recurrence: z.array(z.string()).nullable(),
  organizer: z.object({ email: z.string().nullable(), name: z.string().nullable(), self: z.boolean() }).nullable(),
  attendees: z.array(normalizedCalendarAttendeeSchema),
  conference: z
    .object({
      url: z.string().nullable(),
      provider: z.string().nullable(),
      details: calendarMeetingDetailsSchema.nullable(),
      pending: z.boolean(),
    })
    .nullable(),
  htmlLink: z.string().nullable(),
  crmInteractionId: z.string().nullable(),
})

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

export const CALENDAR_PROVIDER_CONTRACT_VERSION = 'calendar-provider.v1' as const

export interface CalendarProviderAdapter {
  readonly contractVersion?: typeof CALENDAR_PROVIDER_CONTRACT_VERSION
  providerKey: string
  labelKey: string
  /** Optional suite label key (for example "Google Workspace" for Google Calendar). */
  suiteLabelKey?: string
  /** Optional provider icon identifier kept in the provider package (for example "google"). */
  icon?: string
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
      requestConference?: boolean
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
