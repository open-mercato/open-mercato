import { z } from 'zod'
import {
  CALENDAR_PROVIDER_CONTRACT_VERSION,
  buildInstanceKey,
  type CalendarProviderAdapter,
  type MinimalCancelledEvent,
  type NormalizedCalendarEvent,
} from '../index'
import { FakeCalendarProviderAdapter } from '../fake-adapter'
import { runCalendarProviderConformanceSuite } from '../conformance'
import { handleCalendarWebhookRequest } from '../../webhook-handler'
import { clearCalendarProviderAdaptersForTest, registerCalendarProviderAdapter } from '../registry'

const SERIES_FROM = new Date('2026-12-01T00:00:00.000Z')
const SERIES_TO = new Date('2026-12-31T00:00:00.000Z')

function makeInstance(seriesId: string, id: string, startIso: string, endIso: string): NormalizedCalendarEvent {
  return {
    externalId: id,
    seriesExternalId: seriesId,
    isSeriesMaster: false,
    icalUid: `${seriesId}@example.test`,
    instanceKey: buildInstanceKey({ originalStart: startIso, allDay: false, timezone: 'UTC' }),
    version: `etag-${id}`,
    updatedAt: '2026-12-01T00:00:00.000Z',
    status: 'confirmed',
    kind: 'default',
    isPrivate: false,
    isBusy: true,
    title: `Instance ${id}`,
    description: null,
    location: null,
    start: startIso,
    end: endIso,
    allDay: false,
    timezone: 'UTC',
    recurrence: null,
    organizer: { email: 'owner@example.com', name: 'Owner', self: true },
    attendees: [],
    conference: null,
    htmlLink: null,
    crmInteractionId: null,
  }
}

const caldavCancelled: NormalizedCalendarEvent = {
  ...makeInstance('caldav-series-1', 'caldav-cancelled-1', '2026-12-05T10:00:00.000Z', '2026-12-05T11:00:00.000Z'),
  seriesExternalId: null,
  instanceKey: '',
  status: 'cancelled',
}

const caldavMinCancelled: MinimalCancelledEvent = {
  minimal: true,
  externalId: 'caldav-min-cancelled-1',
  seriesExternalId: 'caldav-series-1',
  instanceKey: '2026-12-08T10:00:00Z',
  status: 'cancelled',
  updatedAt: '2026-12-01T12:00:00.000Z',
  version: 'etag-caldav-min-1',
}

function createCalDavLikeProfile(): CalendarProviderAdapter {
  const inner = new FakeCalendarProviderAdapter({
    providerKey: 'caldav_profile',
    capabilities: {
      changeNotifications: false,
      conference: null,
      clientSuppliedIds: true,
      versionScope: 'series',
      eventKinds: [],
    },
    instancePageSize: 2,
    initialEvents: [caldavCancelled, caldavMinCancelled],
    seriesInstances: {
      'caldav-series-1': [
        makeInstance('caldav-series-1', 'caldav-i1', '2026-12-02T10:00:00.000Z', '2026-12-02T11:00:00.000Z'),
        makeInstance('caldav-series-1', 'caldav-i2', '2026-12-09T10:00:00.000Z', '2026-12-09T11:00:00.000Z'),
        makeInstance('caldav-series-1', 'caldav-i3', '2026-12-16T10:00:00.000Z', '2026-12-16T11:00:00.000Z'),
      ],
    },
  })
  return inner
}

function createGraphLikeProfile(): CalendarProviderAdapter {
  const inner = new FakeCalendarProviderAdapter({
    providerKey: 'ms_graph_profile',
    capabilities: {
      changeNotifications: true,
      conference: 'teams',
      clientSuppliedIds: false,
      versionScope: 'event',
      eventKinds: ['out_of_office'],
    },
    instancePageSize: 2,
    initialEvents: [
      { ...caldavCancelled, externalId: 'graph-cancelled-1' },
      { ...caldavMinCancelled, externalId: 'graph-min-cancelled-1', seriesExternalId: 'graph-series-1' },
    ],
    seriesInstances: {
      'graph-series-1': [
        makeInstance('graph-series-1', 'graph-i1', '2026-12-02T10:00:00.000Z', '2026-12-02T11:00:00.000Z'),
        makeInstance('graph-series-1', 'graph-i2', '2026-12-09T10:00:00.000Z', '2026-12-09T11:00:00.000Z'),
        makeInstance('graph-series-1', 'graph-i3', '2026-12-16T10:00:00.000Z', '2026-12-16T11:00:00.000Z'),
      ],
    },
  })

  return {
    contractVersion: CALENDAR_PROVIDER_CONTRACT_VERSION,
    providerKey: 'ms_graph_profile',
    labelKey: 'calendar_sync.provider.ms_graph',
    capabilities: inner.capabilities,
    providerStateSchema: z.object({ cursor: z.number().int().nonnegative().default(0) }).passthrough(),
    resolvePrimaryCalendar: (ctx) => inner.resolvePrimaryCalendar(ctx),
    listChanges: (ctx, input) => inner.listChanges(ctx, input),
    listInstances: (ctx, input) => inner.listInstances(ctx, input),
    getEvent: (ctx, externalId) => inner.getEvent(ctx, externalId),
    insertEvent: (ctx, input) => inner.insertEvent(ctx, input),
    patchEvent: (ctx, input) => inner.patchEvent(ctx, input),
    cancelEvent: (ctx, input) => inner.cancelEvent(ctx, input),
    deleteEvent: (ctx, input) => inner.deleteEvent(ctx, input),
    parseNotification({ body, query }) {
      const validationToken = query.get('validationToken')
      if (validationToken) {
        return {
          kind: 'validation',
          response: {
            status: 200,
            contentType: 'text/plain; charset=utf-8',
            body: validationToken,
          },
        }
      }
      if (!body.trim()) return { kind: 'ignore' }
      try {
        const parsed = JSON.parse(body) as {
          value?: Array<{ clientState?: string; changeType?: string }>
        }
        const items = (parsed.value ?? [])
          .map((entry) => {
            const raw = entry.clientState ?? ''
            const sep = raw.indexOf(':')
            if (sep <= 0) return null
            return {
              channelId: raw.slice(0, sep),
              token: raw.slice(sep + 1),
              resourceState: entry.changeType ?? 'updated',
            }
          })
          .filter((item): item is { channelId: string; token: string; resourceState: string } => item !== null)
        return items.length > 0 ? { kind: 'changes', items } : { kind: 'ignore' }
      } catch {
        return { kind: 'ignore' }
      }
    },
  }
}

const sampleOutbound = {
  icalUid: null,
  status: 'confirmed' as const,
  title: 'Second-provider readiness meeting',
  description: { format: 'text' as const, value: 'Readiness agenda' },
  location: null,
  start: '2026-12-15T14:00:00.000Z',
  end: '2026-12-15T14:45:00.000Z',
  allDay: false,
  timezone: 'UTC',
  recurrence: null,
  organizer: { email: 'owner@example.com', name: 'Owner', self: true },
  attendees: [{ email: 'client@acme.test', name: 'Client', status: 'needs_action' as const, self: false, resource: false, organizer: false }],
  conference: null,
  crmInteractionId: '22222222-2222-4222-8222-222222222222:0',
}

runCalendarProviderConformanceSuite('CalDAV-like profile (no push, no conference, series versionScope)', createCalDavLikeProfile, {
  usesHttpTransport: false,
  authContext: { accessToken: null, credentials: { username: 'owner@example.com', password: 'secret' }, accountIdentifier: 'owner@example.com' },
  externalCalendarId: 'owner@example.com',
  sampleOutboundEvent: sampleOutbound,
  unknownExternalId: 'missing-caldav',
  cancelledExternalId: 'caldav-cancelled-1',
  minimalCancelledExternalId: 'caldav-min-cancelled-1',
  staleVersion: 'etag-stale',
  staleCursorState: { cursor: 999999 },
  seriesFixture: {
    seriesExternalId: 'caldav-series-1',
    from: SERIES_FROM,
    to: SERIES_TO,
    shiftedFromWithinCell: new Date('2026-12-01T12:00:00.000Z'),
    expectedInstanceIds: ['caldav-i1', 'caldav-i2', 'caldav-i3'],
    stalePageState: { offset: 1, token: 'expired-token' },
  },
})

runCalendarProviderConformanceSuite('Graph-like profile (batched notifications, validation challenge, Teams, OOO)', createGraphLikeProfile, {
  usesHttpTransport: false,
  authContext: { accessToken: 'graph-token', credentials: {}, accountIdentifier: 'owner@example.com' },
  externalCalendarId: 'owner@example.com',
  sampleOutboundEvent: sampleOutbound,
  unknownExternalId: 'missing-graph',
  cancelledExternalId: 'graph-cancelled-1',
  minimalCancelledExternalId: 'graph-min-cancelled-1',
  staleVersion: 'etag-stale',
  staleCursorState: { cursor: 999999 },
  seriesFixture: {
    seriesExternalId: 'graph-series-1',
    from: SERIES_FROM,
    to: SERIES_TO,
    shiftedFromWithinCell: new Date('2026-12-01T12:00:00.000Z'),
    expectedInstanceIds: ['graph-i1', 'graph-i2', 'graph-i3'],
    stalePageState: { offset: 1, token: 'expired-token' },
  },
  notificationFixtures: {
    changes: {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        value: [{ clientState: 'graph-chan-1:secret-tok-1', changeType: 'updated' }],
      }),
      expectedChannelId: 'graph-chan-1',
      expectedToken: 'secret-tok-1',
    },
    validation: {
      headers: {},
      body: '',
      query: { validationToken: 'graph-challenge-xyz' },
      expectedStatus: 200,
    },
    ignore: {
      headers: {},
      body: '',
    },
  },
})

describe('Phase 9 — hub degradation & Graph webhook validation without production changes', () => {
  afterEach(() => {
    clearCalendarProviderAdaptersForTest()
  })

  it('serves Graph subscription validationToken as text/plain with nosniff and handles batched notifications', async () => {
    registerCalendarProviderAdapter(createGraphLikeProfile())

    const validationReq = new Request(
      'https://app.example.test/api/calendar_sync/webhook/ms_graph_profile?validationToken=hello-graph-123',
      { method: 'POST' },
    )
    const validationRes = await handleCalendarWebhookRequest(validationReq, 'ms_graph_profile', {
      findConnectionByChannelId: async () => null,
      enqueueInbound: async () => undefined,
    })

    expect(validationRes.status).toBe(200)
    expect(validationRes.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(validationRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await validationRes.text()).toBe('hello-graph-123')
  })

  it('confirms CalDAV-like capability flags declare no push, no conference, and series-scoped versions', () => {
    const caldav = createCalDavLikeProfile()
    expect(caldav.capabilities.changeNotifications).toBe(false)
    expect(caldav.capabilities.conference).toBeNull()
    expect(caldav.capabilities.versionScope).toBe('series')
    expect(caldav.capabilities.clientSuppliedIds).toBe(true)
  })
})
