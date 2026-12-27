import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  CalendarExpansionRestartRequiredError,
  CalendarVersionConflictError,
} from './errors'
import { buildInstanceKey } from './instance-key'
import type {
  CalendarProviderAdapter,
  CalendarProviderCapabilities,
  MinimalCancelledEvent,
  NormalizedCalendarEvent,
  OutboundCalendarEvent,
} from './types'

const fakeProviderStateSchema = z.object({
  cursor: z.number().int().min(0),
})

const fakeExpansionPageStateSchema = z.object({
  offset: z.number().int().min(0),
  token: z.string().min(1),
})

export type FakeAdapterOptions = {
  providerKey?: string
  labelKey?: string
  suiteLabelKey?: string
  icon?: string
  timezone?: string | null
  capabilities?: Partial<CalendarProviderCapabilities>
  pageSize?: number
  instancePageSize?: number
  initialEvents?: Array<NormalizedCalendarEvent | MinimalCancelledEvent>
  seriesInstances?: Record<string, Array<NormalizedCalendarEvent | MinimalCancelledEvent>>
}

/**
 * Deterministic in-memory `CalendarProviderAdapter` used by hub unit tests and
 * conformance verification. Supports idempotent inserts, version-checked patches,
 * soft-cancelled vs hard-deleted events, paged change listings, and paged series
 * instance expansion with stable `coveredUntil` marks.
 */
export class FakeCalendarProviderAdapter implements CalendarProviderAdapter {
  readonly providerKey: string
  readonly labelKey: string
  readonly suiteLabelKey?: string
  readonly icon?: string
  readonly capabilities: CalendarProviderCapabilities
  readonly providerStateSchema = fakeProviderStateSchema

  private readonly timezone: string | null
  private readonly pageSize: number
  private readonly instancePageSize: number
  private readonly events = new Map<string, NormalizedCalendarEvent | MinimalCancelledEvent>()
  private readonly deletedIds = new Set<string>()
  private readonly idempotencyIndex = new Map<string, string>()
  private readonly seriesInstances = new Map<string, Array<NormalizedCalendarEvent | MinimalCancelledEvent>>()
  private readonly validExpansionTokens = new Set<string>(['valid-token'])
  private sequence = 0
  private changeLog: Array<{ seq: number; externalId: string; deleted: boolean }> = []

  constructor(options: FakeAdapterOptions = {}) {
    this.providerKey = options.providerKey ?? 'fake_calendar'
    this.labelKey = options.labelKey ?? 'calendar_sync.providers.fake'
    this.suiteLabelKey = options.suiteLabelKey
    this.icon = options.icon
    this.timezone = options.timezone ?? 'UTC'
    this.pageSize = options.pageSize ?? 50
    this.instancePageSize = options.instancePageSize ?? 2
    this.capabilities = {
      changeNotifications: true,
      conference: { key: 'fake_meet', labelKey: 'calendar_sync.conference.fakeMeet' },
      eventKinds: ['focus_time', 'out_of_office'],
      clientSuppliedIds: true,
      clientSuppliedIcalUid: false,
      versionScope: 'event',
      ...options.capabilities,
    }
    for (const evt of options.initialEvents ?? []) {
      this.seedEvent(evt)
    }
    if (options.seriesInstances) {
      for (const [seriesId, list] of Object.entries(options.seriesInstances)) {
        this.seriesInstances.set(seriesId, [...list])
      }
    }
  }

  predictExternalId(idempotencyKey: string): string {
    return `fake-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 16)}`
  }

  predictIcalUid(idempotencyKey: string): string {
    return `${this.predictExternalId(idempotencyKey)}@fake.calendar`
  }

  seedEvent(event: NormalizedCalendarEvent | MinimalCancelledEvent): void {
    this.deletedIds.delete(event.externalId)
    this.events.set(event.externalId, event)
    this.sequence += 1
    this.changeLog.push({ seq: this.sequence, externalId: event.externalId, deleted: false })
  }

  seedSeriesInstances(
    seriesExternalId: string,
    instances: Array<NormalizedCalendarEvent | MinimalCancelledEvent>,
  ): void {
    this.seriesInstances.set(seriesExternalId, [...instances])
  }

  markDeleted(externalId: string): void {
    this.events.delete(externalId)
    this.deletedIds.add(externalId)
    this.sequence += 1
    this.changeLog.push({ seq: this.sequence, externalId, deleted: true })
  }

  async resolvePrimaryCalendar(authCtx: { accountIdentifier: string | null }) {
    return {
      externalCalendarId: authCtx.accountIdentifier ?? 'primary',
      timezone: this.timezone,
    }
  }

  async listChanges(
    _ctx: unknown,
    input: {
      state: unknown
      pageState: unknown | null
      mode: 'incremental' | 'full'
      horizon: { from: Date; to: Date }
    },
  ) {
    if (input.mode === 'incremental') {
      const parsed = fakeProviderStateSchema.safeParse(input.state)
      if (!parsed.success || parsed.data.cursor < 0 || parsed.data.cursor > this.sequence) {
        return {
          events: [],
          deletedExternalIds: [],
          hasMore: false,
          nextPageState: null,
          nextState: null,
          fullResyncRequired: true,
        }
      }
      const delta = this.changeLog.filter((entry) => entry.seq > parsed.data.cursor)
      const events: Array<NormalizedCalendarEvent | MinimalCancelledEvent> = []
      const deletedExternalIds: string[] = []
      for (const entry of delta) {
        if (entry.deleted) {
          deletedExternalIds.push(entry.externalId)
        } else {
          const current = this.events.get(entry.externalId)
          if (current) events.push(current)
        }
      }
      return {
        events,
        deletedExternalIds,
        hasMore: false,
        nextPageState: null,
        nextState: { cursor: this.sequence },
      }
    }

    const offset =
      input.pageState && typeof input.pageState === 'object' && typeof (input.pageState as { offset?: unknown }).offset === 'number'
        ? (input.pageState as { offset: number }).offset
        : 0
    const all = Array.from(this.events.values())
    const slice = all.slice(offset, offset + this.pageSize)
    const nextOffset = offset + slice.length
    const hasMore = nextOffset < all.length
    return {
      events: slice,
      deletedExternalIds: [],
      hasMore,
      nextPageState: hasMore ? { offset: nextOffset } : null,
      nextState: hasMore ? null : { cursor: this.sequence },
    }
  }

  async listInstances(
    _ctx: unknown,
    input: {
      seriesExternalId: string
      from: Date
      to: Date
      pageState: unknown | null
    },
  ) {
    const all = (this.seriesInstances.get(input.seriesExternalId) ?? [])
      .filter((inst) => {
        if ('minimal' in inst && inst.minimal === true) return true
        const startMs = new Date((inst as NormalizedCalendarEvent).start).getTime()
        return startMs < input.to.getTime()
      })
      .sort((a, b) => {
        const aMs = 'minimal' in a && a.minimal === true ? 0 : new Date((a as NormalizedCalendarEvent).start).getTime()
        const bMs = 'minimal' in b && b.minimal === true ? 0 : new Date((b as NormalizedCalendarEvent).start).getTime()
        return aMs - bMs
      })

    let offset = 0
    if (input.pageState !== null) {
      const parsed = fakeExpansionPageStateSchema.safeParse(input.pageState)
      if (!parsed.success || !this.validExpansionTokens.has(parsed.data.token)) {
        throw new CalendarExpansionRestartRequiredError('Expired fake expansion token')
      }
      offset = parsed.data.offset
    }

    const page = all.slice(offset, offset + this.instancePageSize)
    const nextOffset = offset + page.length
    const hasMore = nextOffset < all.length
    const last = page[page.length - 1]
    const coveredUntil = hasMore
      ? (last && !('minimal' in last && last.minimal === true) ? new Date((last as NormalizedCalendarEvent).start) : input.from)
      : input.to

    return {
      instances: page,
      nextPageState: hasMore ? { offset: nextOffset, token: 'valid-token' } : null,
      coveredUntil,
    }
  }

  async getEvent(_ctx: unknown, externalId: string) {
    if (this.deletedIds.has(externalId)) return null
    return this.events.get(externalId) ?? null
  }

  private createConference(externalId: string): NormalizedCalendarEvent['conference'] {
    if (!this.capabilities.conference) return null
    const url = `https://meet.fake.example/${externalId}`
    return {
      url,
      provider: this.capabilities.conference.key,
      details: { conferenceId: externalId, entryPoints: [{ type: 'video', uri: url }] },
      pending: false,
    }
  }

  async insertEvent(
    _ctx: unknown,
    input: {
      idempotencyKey: string
      event: OutboundCalendarEvent
      requestConference: boolean
      notifyAttendees: boolean
    },
  ): Promise<NormalizedCalendarEvent> {
    const existingId = this.idempotencyIndex.get(input.idempotencyKey)
    if (existingId) {
      const existing = this.events.get(existingId)
      if (existing && !('minimal' in existing && existing.minimal === true)) {
        return existing as NormalizedCalendarEvent
      }
    }
    const externalId = this.predictExternalId(input.idempotencyKey)
    const icalUid = this.capabilities.clientSuppliedIcalUid && input.event.icalUid
      ? input.event.icalUid
      : this.predictIcalUid(input.idempotencyKey)
    const conference = input.requestConference ? this.createConference(externalId) ?? input.event.conference : input.event.conference
    const created: NormalizedCalendarEvent = {
      externalId,
      seriesExternalId: null,
      isSeriesMaster: Boolean(input.event.recurrence?.length),
      icalUid,
      instanceKey: buildInstanceKey({ originalStart: null, allDay: input.event.allDay, timezone: input.event.timezone }),
      version: `v1-${++this.sequence}`,
      updatedAt: new Date().toISOString(),
      status: input.event.status,
      kind: 'default',
      isPrivate: false,
      isBusy: true,
      title: input.event.title,
      description: input.event.description,
      location: input.event.location,
      start: input.event.start,
      end: input.event.end,
      allDay: input.event.allDay,
      timezone: input.event.timezone,
      recurrence: input.event.recurrence,
      organizer: input.event.organizer ?? { email: 'owner@example.com', name: 'Owner', self: true },
      attendees: input.event.attendees,
      conference,
      htmlLink: `https://calendar.fake.example/event/${externalId}`,
      crmInteractionId: input.event.crmInteractionId,
    }
    this.idempotencyIndex.set(input.idempotencyKey, externalId)
    this.seedEvent(created)
    return created
  }

  async patchEvent(
    _ctx: unknown,
    input: {
      externalId: string
      expectedVersion: string
      event: OutboundCalendarEvent
      requestConference?: boolean
      notifyAttendees: boolean
    },
  ): Promise<NormalizedCalendarEvent> {
    const existingRaw = this.events.get(input.externalId)
    if (!existingRaw || ('minimal' in existingRaw && existingRaw.minimal === true)) {
      throw new CalendarVersionConflictError('Event not found or minimal')
    }
    const existing = existingRaw as NormalizedCalendarEvent
    if (existing.version !== input.expectedVersion) {
      throw new CalendarVersionConflictError(`Expected version ${input.expectedVersion}, got ${existing.version}`)
    }
    const updated: NormalizedCalendarEvent = {
      ...existing,
      title: input.event.title,
      description: input.event.description,
      location: input.event.location,
      start: input.event.start,
      end: input.event.end,
      allDay: input.event.allDay,
      timezone: input.event.timezone,
      status: input.event.status,
      attendees: input.event.attendees,
      conference: input.event.conference ?? existing.conference ?? (input.requestConference ? this.createConference(input.externalId) : null),
      crmInteractionId: input.event.crmInteractionId ?? existing.crmInteractionId,
      version: `v${++this.sequence}`,
      updatedAt: new Date().toISOString(),
    }
    this.seedEvent(updated)
    return updated
  }

  async cancelEvent(
    _ctx: unknown,
    input: { externalId: string; notifyAttendees: boolean },
  ): Promise<NormalizedCalendarEvent | null> {
    const existingRaw = this.events.get(input.externalId)
    if (!existingRaw || ('minimal' in existingRaw && existingRaw.minimal === true)) {
      return null
    }
    const existing = existingRaw as NormalizedCalendarEvent
    const cancelled: NormalizedCalendarEvent = {
      ...existing,
      status: 'cancelled',
      version: `v${++this.sequence}`,
      updatedAt: new Date().toISOString(),
    }
    this.seedEvent(cancelled)
    return cancelled
  }

  async deleteEvent(
    _ctx: unknown,
    input: { externalId: string; notifyAttendees: boolean },
  ): Promise<void> {
    this.markDeleted(input.externalId)
  }

  parseNotification(request: { headers: Headers; body: string; query: URLSearchParams }) {
    const state = request.headers.get('x-fake-state')
    if (state === 'sync') return { kind: 'sync' as const }
    if (state === 'exists') {
      const channelId = request.headers.get('x-fake-channel-id') ?? ''
      const token = request.headers.get('x-fake-token') ?? ''
      if (!channelId || !token) return { kind: 'ignore' as const }
      return { kind: 'changes' as const, items: [{ channelId, token }] }
    }
    return { kind: 'ignore' as const }
  }
}
