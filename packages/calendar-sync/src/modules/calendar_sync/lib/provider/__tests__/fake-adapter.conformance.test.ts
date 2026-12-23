import { FakeCalendarProviderAdapter } from '../fake-adapter'
import { buildInstanceKey } from '../instance-key'
import { runCalendarProviderConformanceSuite } from '../conformance'
import type { MinimalCancelledEvent, NormalizedCalendarEvent } from '../types'

const SERIES_FROM = new Date('2026-12-01T00:00:00.000Z')
const SERIES_TO = new Date('2026-12-31T00:00:00.000Z')

function makeInstance(id: string, startIso: string, endIso: string): NormalizedCalendarEvent {
  return {
    externalId: id,
    seriesExternalId: 'series-master-1',
    isSeriesMaster: false,
    icalUid: 'series-uid-1@fake.calendar',
    instanceKey: buildInstanceKey({ originalStart: startIso, allDay: false, timezone: 'UTC' }),
    version: `v-${id}`,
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

const cancelledEvent: NormalizedCalendarEvent = {
  ...makeInstance('cancelled-evt-1', '2026-12-05T10:00:00.000Z', '2026-12-05T11:00:00.000Z'),
  seriesExternalId: null,
  instanceKey: '',
  status: 'cancelled',
}

const minimalCancelledEvent: MinimalCancelledEvent = {
  minimal: true,
  externalId: 'minimal-cancelled-1',
  seriesExternalId: 'series-master-1',
  instanceKey: '2026-12-08T10:00:00Z',
  status: 'cancelled',
  updatedAt: '2026-12-01T12:00:00.000Z',
  version: 'etag-min-1',
}

runCalendarProviderConformanceSuite(
  'FakeCalendarProviderAdapter',
  () =>
    new FakeCalendarProviderAdapter({
      instancePageSize: 2,
      initialEvents: [cancelledEvent, minimalCancelledEvent],
      seriesInstances: {
        'series-master-1': [
          makeInstance('inst-1', '2026-12-02T10:00:00.000Z', '2026-12-02T11:00:00.000Z'),
          makeInstance('inst-2', '2026-12-09T10:00:00.000Z', '2026-12-09T11:00:00.000Z'),
          makeInstance('inst-3', '2026-12-16T10:00:00.000Z', '2026-12-16T11:00:00.000Z'),
          makeInstance('inst-past-horizon', '2027-01-05T10:00:00.000Z', '2027-01-05T11:00:00.000Z'),
        ],
      },
    }),
  {
    usesHttpTransport: false,
    authContext: {
      accessToken: 'fake-token',
      credentials: {},
      accountIdentifier: 'owner@example.com',
    },
    externalCalendarId: 'owner@example.com',
    sampleOutboundEvent: {
      icalUid: null,
      status: 'confirmed',
      title: 'CRM Demo Call',
      description: { format: 'text', value: 'Agenda' },
      location: 'Room A',
      start: '2026-12-15T14:00:00.000Z',
      end: '2026-12-15T14:45:00.000Z',
      allDay: false,
      timezone: 'UTC',
      recurrence: null,
      organizer: { email: 'owner@example.com', name: 'Owner', self: true },
      attendees: [{ email: 'lead@acme.test', name: 'Lead', status: 'needs_action', self: false, resource: false, organizer: false }],
      conference: null,
      crmInteractionId: '11111111-1111-4111-8111-111111111111:0',
    },
    unknownExternalId: 'does-not-exist',
    cancelledExternalId: 'cancelled-evt-1',
    minimalCancelledExternalId: 'minimal-cancelled-1',
    staleVersion: 'v-stale-999',
    staleCursorState: { cursor: 999999 },
    seriesFixture: {
      seriesExternalId: 'series-master-1',
      from: SERIES_FROM,
      to: SERIES_TO,
      shiftedFromWithinCell: new Date('2026-12-01T12:00:00.000Z'),
      expectedInstanceIds: ['inst-1', 'inst-2', 'inst-3'],
      stalePageState: { offset: 1, token: 'expired-token' },
    },
    notificationFixtures: {
      changes: {
        headers: { 'x-fake-state': 'exists', 'x-fake-channel-id': 'chan-1', 'x-fake-token': 'tok-1' },
        body: '',
        expectedChannelId: 'chan-1',
        expectedToken: 'tok-1',
      },
      sync: {
        headers: { 'x-fake-state': 'sync' },
        body: '',
      },
      ignore: {
        headers: {},
        body: '',
      },
    },
  },
)
