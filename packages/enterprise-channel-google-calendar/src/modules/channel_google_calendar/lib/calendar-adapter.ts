import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  CALENDAR_PROVIDER_CONTRACT_VERSION,
  CalendarExpansionRestartRequiredError,
  CalendarNotFoundError,
  type CalendarNotificationResult,
  type CalendarProviderAdapter,
  type CalendarProviderAuthContext,
  type CalendarProviderCapabilities,
  type CalendarProviderContext,
  type CalendarProviderFactoryOptions,
  type ListChangesResult,
  type ListInstancesResult,
  type MinimalCancelledEvent,
  type NormalizedCalendarEvent,
  type OutboundCalendarEvent,
} from '@open-mercato/calendar-sync/modules/calendar_sync/lib/provider'
import { assertEnterpriseModulesEnabled } from './enterprise-gate'
import { GoogleCalendarApiError, GoogleCalendarClient, GoogleCalendarGoneError } from './google-calendar-client'
import {
  buildGoogleEventBody,
  normalizeGoogleEvent,
  type GoogleCalendarRawEvent,
} from './normalize'

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000
const ONE_HOUR_MS = 60 * 60 * 1000
const FOURTEEN_HOURS_MS = 14 * 60 * 60 * 1000
const DENSE_HALVING_THRESHOLD = 1250

export const googleProviderStateSchema = z.object({
  syncToken: z.string().min(1),
})

const googleListPageStateSchema = z.object({
  pageToken: z.string().min(1),
})

const googleInstanceSliceStateSchema = z.object({
  sliceStart: z.string().datetime(),
  sliceMs: z.number().int().min(ONE_HOUR_MS).max(THIRTY_DAYS_MS),
  pageToken: z.string().min(1).nullable(),
})

type GoogleEventsListResponse = {
  items?: GoogleCalendarRawEvent[]
  nextPageToken?: string
  nextSyncToken?: string
  timeZone?: string
}

function floorToUtcGrid(ms: number, gridMs: number): number {
  return Math.floor(ms / gridMs) * gridMs
}

function nextUtcGridPoint(ms: number, gridMs: number): number {
  return (Math.floor(ms / gridMs) + 1) * gridMs
}

function toBase32HexEventId(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)
}

function isBadSyncOrPageToken400(err: unknown): boolean {
  if (!(err instanceof GoogleCalendarApiError) || err.status !== 400) return false
  return /\b(?:sync|page)[ _-]?token\b/i.test(err.body)
}

export class GoogleCalendarProviderAdapter implements CalendarProviderAdapter {
  readonly contractVersion = CALENDAR_PROVIDER_CONTRACT_VERSION
  readonly providerKey = 'google_calendar'
  readonly suiteLabelKey = 'channel_google_calendar.suiteLabel'
  readonly labelKey = 'channel_google_calendar.label'
  readonly icon = 'google'
  readonly providerStateSchema = googleProviderStateSchema
  readonly capabilities: CalendarProviderCapabilities = {
    changeNotifications: true,
    conference: {
      key: 'google_meet',
      labelKey: 'channel_google_calendar.conference.googleMeet',
    },
    eventKinds: ['focus_time', 'out_of_office'],
    clientSuppliedIds: true,
    clientSuppliedIcalUid: false,
    versionScope: 'event',
  }

  private readonly client: GoogleCalendarClient

  constructor(
    options?: CalendarProviderFactoryOptions & {
      apiBaseUrl?: string
      requestTimeoutMs?: number
    },
  ) {
    assertEnterpriseModulesEnabled()
    this.client = new GoogleCalendarClient({
      transport: options?.transport,
      sleep: options?.sleep,
      apiBaseUrl: options?.apiBaseUrl,
      requestTimeoutMs: options?.requestTimeoutMs,
    })
  }

  predictExternalId(idempotencyKey: string): string {
    return toBase32HexEventId(idempotencyKey)
  }

  async resolvePrimaryCalendar(
    ctx: CalendarProviderAuthContext,
  ): Promise<{ externalCalendarId: string; timezone: string | null }> {
    const res = await this.client.request<GoogleEventsListResponse>({
      method: 'GET',
      path: '/calendars/primary/events',
      query: { maxResults: 1 },
      accessToken: ctx.accessToken,
      signal: ctx.signal,
      deadline: ctx.deadline,
    })
    return {
      externalCalendarId: ctx.accountIdentifier?.trim() || 'primary',
      timezone: res?.timeZone?.trim() || 'UTC',
    }
  }

  async listChanges(
    ctx: CalendarProviderContext,
    input: {
      state: unknown
      pageState: unknown | null
      mode: 'full' | 'incremental'
      horizon: { from: Date; to: Date }
    },
  ): Promise<ListChangesResult> {
    const calendarPath = `/calendars/${encodeURIComponent(ctx.externalCalendarId || 'primary')}/events`
    const query: Record<string, string | number | boolean | undefined> = {
      singleEvents: false,
      showDeleted: true,
      maxResults: 250,
    }

    if (input.pageState != null) {
      const parsedPage = googleListPageStateSchema.safeParse(input.pageState)
      if (!parsedPage.success) {
        return {
          events: [],
          deletedExternalIds: [],
          hasMore: false,
          nextPageState: null,
          nextState: null,
          fullResyncRequired: true,
        }
      }
      query.pageToken = parsedPage.data.pageToken
    }

    if (input.mode === 'incremental') {
      const parsedState = googleProviderStateSchema.safeParse(input.state)
      if (!parsedState.success) {
        return {
          events: [],
          deletedExternalIds: [],
          hasMore: false,
          nextPageState: null,
          nextState: null,
          fullResyncRequired: true,
        }
      }
      query.syncToken = parsedState.data.syncToken
    } else if (!query.pageToken) {
      const fromDate = input.horizon.from instanceof Date ? input.horizon.from : new Date(input.horizon.from)
      query.timeMin = fromDate.toISOString()
    }

    let res: GoogleEventsListResponse
    try {
      res = await this.client.request<GoogleEventsListResponse>({
        method: 'GET',
        path: calendarPath,
        query,
        accessToken: ctx.accessToken,
        signal: ctx.signal,
        deadline: ctx.deadline,
      })
    } catch (err) {
      if (
        (query.syncToken || query.pageToken) &&
        (err instanceof GoogleCalendarGoneError || isBadSyncOrPageToken400(err))
      ) {
        return {
          events: [],
          deletedExternalIds: [],
          hasMore: false,
          nextPageState: null,
          nextState: null,
          fullResyncRequired: true,
        }
      }
      throw err
    }

    const events: Array<NormalizedCalendarEvent | MinimalCancelledEvent> = []
    const deletedExternalIds: string[] = []

    for (const raw of res?.items ?? []) {
      const normalized = normalizeGoogleEvent(raw)
      if (normalized.kind === 'event' || normalized.kind === 'minimal_cancelled') {
        events.push(normalized.event)
      } else if (normalized.kind === 'deleted_id') {
        deletedExternalIds.push(normalized.externalId)
      }
    }

    const hasMore = Boolean(res?.nextPageToken)
    return {
      events,
      deletedExternalIds,
      hasMore,
      nextPageState: hasMore ? { pageToken: res.nextPageToken! } : null,
      nextState: !hasMore && res?.nextSyncToken ? { syncToken: res.nextSyncToken } : input.state,
    }
  }

  async listInstances(
    ctx: CalendarProviderContext,
    input: {
      seriesExternalId: string
      from: Date
      to: Date
      pageState: unknown | null
    },
  ): Promise<ListInstancesResult> {
    const calendarId = encodeURIComponent(ctx.externalCalendarId || 'primary')
    const eventId = encodeURIComponent(input.seriesExternalId)
    const path = `/calendars/${calendarId}/events/${eventId}/instances`

    const fromMs = (input.from instanceof Date ? input.from : new Date(input.from)).getTime()
    const toMs = (input.to instanceof Date ? input.to : new Date(input.to)).getTime()
    const firstSliceStableAnchor = new Date(floorToUtcGrid(fromMs, THIRTY_DAYS_MS))

    // Fast path when pageState === null: try whole window in one request
    if (input.pageState === null) {
      const res = await this.client.request<GoogleEventsListResponse>({
        method: 'GET',
        path,
        query: {
          showDeleted: true,
          maxResults: 2500,
          timeMin: new Date(fromMs - FOURTEEN_HOURS_MS).toISOString(),
          timeMax: new Date(toMs + FOURTEEN_HOURS_MS).toISOString(),
        },
        accessToken: ctx.accessToken,
        signal: ctx.signal,
        deadline: ctx.deadline,
      })

      if (!res?.nextPageToken) {
        const instances = this.filterAndNormalizeInstances(res?.items ?? [], fromMs, toMs, true)
        return {
          instances,
          nextPageState: null,
          coveredUntil: new Date(toMs),
        }
      }

      // Fall back to UTC-grid 30-day slices
      return {
        instances: [],
        nextPageState: {
          sliceStart: new Date(fromMs).toISOString(),
          sliceMs: THIRTY_DAYS_MS,
          pageToken: null,
        },
        coveredUntil: firstSliceStableAnchor,
      }
    }

    const parsed = googleInstanceSliceStateSchema.safeParse(input.pageState)
    if (!parsed.success) {
      throw new CalendarExpansionRestartRequiredError('Malformed Google instance expansion pageState')
    }

    const { sliceStart: sliceStartIso, sliceMs, pageToken } = parsed.data
    const sliceStartMs = new Date(sliceStartIso).getTime()
    const isFirstSlice = sliceStartMs <= fromMs
    const gridEndMs = nextUtcGridPoint(sliceStartMs, sliceMs)
    const sliceEndMs = Math.min(gridEndMs, toMs)
    const currentMark = isFirstSlice ? firstSliceStableAnchor : new Date(sliceStartMs)

    if (sliceStartMs >= toMs) {
      return {
        instances: [],
        nextPageState: null,
        coveredUntil: new Date(toMs),
      }
    }

    let res: GoogleEventsListResponse
    try {
      res = await this.client.request<GoogleEventsListResponse>({
        method: 'GET',
        path,
        query: {
          showDeleted: true,
          maxResults: 2500,
          timeMin: new Date(sliceStartMs - FOURTEEN_HOURS_MS).toISOString(),
          timeMax: new Date(sliceEndMs + FOURTEEN_HOURS_MS).toISOString(),
          ...(pageToken ? { pageToken } : {}),
        },
        accessToken: ctx.accessToken,
        signal: ctx.signal,
        deadline: ctx.deadline,
      })
    } catch (err) {
      if (
        pageToken &&
        (err instanceof GoogleCalendarGoneError || isBadSyncOrPageToken400(err))
      ) {
        return {
          instances: [],
          nextPageState: { sliceStart: sliceStartIso, sliceMs, pageToken: null },
          coveredUntil: currentMark,
          restartedSlice: true,
        }
      }
      throw err
    }

    const inSliceEvents = this.filterAndNormalizeInstances(
      res?.items ?? [],
      sliceStartMs,
      sliceEndMs,
      isFirstSlice,
    )

    if (res?.nextPageToken) {
      if (!pageToken && inSliceEvents.length >= DENSE_HALVING_THRESHOLD && sliceMs > ONE_HOUR_MS) {
        const halved = Math.max(ONE_HOUR_MS, Math.floor(sliceMs / 2))
        return {
          instances: [],
          nextPageState: {
            sliceStart: sliceStartIso,
            sliceMs: halved,
            pageToken: null,
          },
          coveredUntil: currentMark,
        }
      }

      return {
        instances: inSliceEvents,
        nextPageState: {
          sliceStart: sliceStartIso,
          sliceMs,
          pageToken: res.nextPageToken,
        },
        coveredUntil: currentMark,
      }
    }

    if (sliceEndMs >= toMs) {
      return {
        instances: inSliceEvents,
        nextPageState: null,
        coveredUntil: new Date(toMs),
      }
    }

    const nextSliceMs =
      inSliceEvents.length < DENSE_HALVING_THRESHOLD
        ? Math.min(THIRTY_DAYS_MS, sliceMs * 2)
        : sliceMs

    return {
      instances: inSliceEvents,
      nextPageState: {
        sliceStart: new Date(sliceEndMs).toISOString(),
        sliceMs: nextSliceMs,
        pageToken: null,
      },
      coveredUntil: new Date(sliceEndMs),
    }
  }

  private filterAndNormalizeInstances(
    items: GoogleCalendarRawEvent[],
    sliceStartMs: number,
    sliceEndMs: number,
    keepBeforeStart: boolean,
  ): Array<NormalizedCalendarEvent | MinimalCancelledEvent> {
    const out: Array<NormalizedCalendarEvent | MinimalCancelledEvent> = []
    for (const raw of items) {
      const normalized = normalizeGoogleEvent(raw)
      if (normalized.kind === 'event') {
        const startMs = new Date(normalized.event.start).getTime()
        if (startMs >= sliceEndMs) continue
        if (!keepBeforeStart && startMs < sliceStartMs) continue
        out.push(normalized.event)
      } else if (normalized.kind === 'minimal_cancelled') {
        out.push(normalized.event)
      }
    }
    out.sort((a, b) => {
      const sa = 'start' in a ? a.start : (a.instanceKey ?? '')
      const sb = 'start' in b ? b.start : (b.instanceKey ?? '')
      return sa.localeCompare(sb)
    })
    return out
  }

  async getEvent(
    ctx: CalendarProviderContext,
    externalId: string,
  ): Promise<NormalizedCalendarEvent | MinimalCancelledEvent | null> {
    const path = `/calendars/${encodeURIComponent(ctx.externalCalendarId || 'primary')}/events/${encodeURIComponent(externalId)}`
    let raw: GoogleCalendarRawEvent
    try {
      raw = await this.client.request<GoogleCalendarRawEvent>({
        method: 'GET',
        path,
        accessToken: ctx.accessToken,
        signal: ctx.signal,
        deadline: ctx.deadline,
      })
    } catch (err) {
      if (err instanceof CalendarNotFoundError) return null
      throw err
    }
    const normalized = normalizeGoogleEvent(raw)
    if (normalized.kind === 'event' || normalized.kind === 'minimal_cancelled') {
      return normalized.event
    }
    if (normalized.kind === 'deleted_id') {
      return {
        minimal: true,
        externalId: normalized.externalId,
        seriesExternalId: raw.recurringEventId ?? null,
        instanceKey: null,
        status: 'cancelled',
        updatedAt: raw.updated ?? null,
        version: raw.etag ?? null,
      }
    }
    return null
  }

  async insertEvent(
    ctx: CalendarProviderContext,
    input: {
      event: OutboundCalendarEvent
      idempotencyKey: string
      requestConference: boolean
      notifyAttendees: boolean
    },
  ): Promise<NormalizedCalendarEvent> {
    const clientEventId = this.predictExternalId(input.idempotencyKey)
    const path = `/calendars/${encodeURIComponent(ctx.externalCalendarId || 'primary')}/events`
    const body = buildGoogleEventBody(input.event, {
      clientEventId,
      requestConference: input.requestConference,
      conferenceRequestId: clientEventId,
    })

    let raw: GoogleCalendarRawEvent
    try {
      raw = await this.client.request<GoogleCalendarRawEvent>({
        method: 'POST',
        path,
        query: {
          ...(input.requestConference ? { conferenceDataVersion: 1 } : {}),
          sendUpdates: input.notifyAttendees ? 'all' : 'none',
        },
        body,
        accessToken: ctx.accessToken,
        signal: ctx.signal,
        deadline: ctx.deadline,
      })
    } catch (err) {
      if (err instanceof GoogleCalendarApiError && err.status === 409) {
        const existing = await this.getEvent(ctx, clientEventId)
        if (existing && !('minimal' in existing && existing.minimal === true)) {
          return existing as NormalizedCalendarEvent
        }
      }
      throw err
    }

    const normalized = normalizeGoogleEvent(raw)
    if (normalized.kind !== 'event') {
      throw new Error('Google Calendar insertEvent returned non-event response')
    }
    return normalized.event
  }

  async patchEvent(
    ctx: CalendarProviderContext,
    input: {
      externalId: string
      expectedVersion: string
      event: OutboundCalendarEvent
      requestConference?: boolean
      notifyAttendees: boolean
    },
  ): Promise<NormalizedCalendarEvent> {
    const path = `/calendars/${encodeURIComponent(ctx.externalCalendarId || 'primary')}/events/${encodeURIComponent(input.externalId)}`
    const body = buildGoogleEventBody(input.event, {
      requestConference: input.requestConference,
      patch: true,
      conferenceRequestId: `${input.externalId}-conf`,
    })

    const raw = await this.client.request<GoogleCalendarRawEvent>({
      method: 'PATCH',
      path,
      query: {
        ...(input.requestConference ? { conferenceDataVersion: 1 } : {}),
        sendUpdates: input.notifyAttendees ? 'all' : 'none',
      },
      headers: input.expectedVersion ? { 'If-Match': input.expectedVersion } : undefined,
      body,
      accessToken: ctx.accessToken,
      signal: ctx.signal,
      deadline: ctx.deadline,
    })

    const normalized = normalizeGoogleEvent(raw)
    if (normalized.kind !== 'event') {
      throw new Error('Google Calendar patchEvent returned non-event response')
    }
    return normalized.event
  }

  async cancelEvent(
    ctx: CalendarProviderContext,
    input: { externalId: string; notifyAttendees: boolean },
  ): Promise<NormalizedCalendarEvent | null> {
    const path = `/calendars/${encodeURIComponent(ctx.externalCalendarId || 'primary')}/events/${encodeURIComponent(input.externalId)}`
    try {
      const raw = await this.client.request<GoogleCalendarRawEvent>({
        method: 'PATCH',
        path,
        query: { sendUpdates: input.notifyAttendees ? 'all' : 'none' },
        body: { status: 'cancelled' },
        accessToken: ctx.accessToken,
        signal: ctx.signal,
        deadline: ctx.deadline,
      })
      const normalized = normalizeGoogleEvent(raw)
      return normalized.kind === 'event' ? normalized.event : null
    } catch (err) {
      if (err instanceof CalendarNotFoundError) return null
      throw err
    }
  }

  async deleteEvent(
    ctx: CalendarProviderContext,
    input: { externalId: string; notifyAttendees: boolean },
  ): Promise<void> {
    const path = `/calendars/${encodeURIComponent(ctx.externalCalendarId || 'primary')}/events/${encodeURIComponent(input.externalId)}`
    try {
      await this.client.request<void>({
        method: 'DELETE',
        path,
        query: { sendUpdates: input.notifyAttendees ? 'all' : 'none' },
        accessToken: ctx.accessToken,
        signal: ctx.signal,
        deadline: ctx.deadline,
      })
    } catch (err) {
      if (err instanceof CalendarNotFoundError) return
      throw err
    }
  }

  parseNotification(input: {
    headers: Headers
    body: string
    query: URLSearchParams
  }): CalendarNotificationResult {
    const getHeader = (name: string): string | null =>
      input.headers instanceof Headers
        ? input.headers.get(name)
        : (input.headers as unknown as Record<string, string | undefined>)[name] ?? null

    const state = getHeader('x-goog-resource-state')?.toLowerCase()
    if (state === 'sync') return { kind: 'sync' }
    if (state === 'exists' || state === 'not_exists') {
      const channelId = getHeader('x-goog-channel-id')?.trim()
      const token = getHeader('x-goog-channel-token')?.trim()
      if (!channelId || !token) return { kind: 'ignore' }
      return { kind: 'changes', items: [{ channelId, token }] }
    }
    return { kind: 'ignore' }
  }
}

export function createGoogleCalendarProviderAdapter(
  options?: CalendarProviderFactoryOptions & {
    apiBaseUrl?: string
    requestTimeoutMs?: number
  },
): GoogleCalendarProviderAdapter {
  return new GoogleCalendarProviderAdapter(options)
}
