import { z } from 'zod'
import {
  buildCrmIcalUid,
  buildInstanceKey,
  buildSyntheticIcalUid,
  clearCalendarProviderAdaptersForTest,
  getCalendarProviderAdapter,
  hasCalendarProviderAdapter,
  isValidInstanceKey,
  listCalendarProviderAdapters,
  registerCalendarProviderAdapter,
  type CalendarProviderAdapter,
} from '../index'
import { readCalendarSyncConfig, MAX_ADAPTER_CALL_TIMEOUT_MS } from '../../config'

function makeMinimalAdapter(overrides: Partial<CalendarProviderAdapter> = {}): CalendarProviderAdapter {
  return {
    providerKey: 'test_cal',
    labelKey: 'test.label',
    capabilities: {
      changeNotifications: false,
      conference: null,
      eventKinds: [],
      clientSuppliedIds: false,
      clientSuppliedIcalUid: false,
      versionScope: 'event',
    },
    providerStateSchema: z.object({}).passthrough(),
    resolvePrimaryCalendar: async () => ({ externalCalendarId: 'primary', timezone: 'UTC' }),
    listChanges: async () => ({ events: [], deletedExternalIds: [], hasMore: false, nextPageState: null, nextState: {} }),
    listInstances: async (_ctx, input) => ({ instances: [], nextPageState: null, coveredUntil: input.to }),
    getEvent: async () => null,
    insertEvent: async () => { throw new Error('not implemented') },
    patchEvent: async () => { throw new Error('not implemented') },
    cancelEvent: async () => null,
    deleteEvent: async () => {},
    ...overrides,
  }
}

describe('buildInstanceKey & meeting key helpers', () => {
  it('returns empty string for non-recurring events and series masters', () => {
    expect(buildInstanceKey({ originalStart: null, allDay: false, timezone: null })).toBe('')
    expect(buildInstanceKey({ originalStart: '', allDay: true, timezone: null })).toBe('')
  })

  it('normalizes all-day instances to YYYY-MM-DD', () => {
    expect(buildInstanceKey({ originalStart: '2026-12-15', allDay: true, timezone: 'Europe/Warsaw' })).toBe('2026-12-15')
    expect(buildInstanceKey({ originalStart: '2026-12-15T00:00:00Z', allDay: true, timezone: null })).toBe('2026-12-15')
  })

  it('normalizes timed instances with offsets or IANA timezones to UTC second precision', () => {
    expect(
      buildInstanceKey({ originalStart: '2026-12-15T11:30:00+01:00', allDay: false, timezone: null }),
    ).toBe('2026-12-15T10:30:00Z')
    expect(
      buildInstanceKey({ originalStart: '2026-12-15T11:30:00', allDay: false, timezone: 'Europe/Warsaw' }),
    ).toBe('2026-12-15T10:30:00Z')
    expect(isValidInstanceKey('2026-12-15T10:30:00Z')).toBe(true)
    expect(isValidInstanceKey('2026-12-15')).toBe(true)
    expect(isValidInstanceKey('')).toBe(true)
    expect(isValidInstanceKey('2026-12-15T10:30:00+01:00')).toBe(false)
  })

  it('builds connection-scoped synthetic UIDs and deterministic CRM UIDs', () => {
    expect(buildSyntheticIcalUid('google_calendar', 'conn-1', 'evt-1')).toBe('provider:google_calendar:conn-1:evt-1')
    const uid1 = buildCrmIcalUid('link-1:0')
    const uid2 = buildCrmIcalUid('link-1:0')
    const uidGen1 = buildCrmIcalUid('link-1:1')
    expect(uid1).toBe(uid2)
    expect(uid1).not.toBe(uidGen1)
    expect(uid1).toMatch(/^[0-9a-f]{32}@open-mercato$/)
  })
})

describe('calendar provider adapter registry', () => {
  afterEach(() => {
    clearCalendarProviderAdaptersForTest()
  })

  it('registers, queries, prevents duplicates, and unregisters cleanly', () => {
    const adapter = makeMinimalAdapter({ providerKey: 'fake_one' })
    const unregister = registerCalendarProviderAdapter(adapter)

    expect(hasCalendarProviderAdapter('fake_one')).toBe(true)
    expect(getCalendarProviderAdapter('fake_one')).toBe(adapter)
    expect(listCalendarProviderAdapters()).toContain(adapter)

    expect(() => registerCalendarProviderAdapter(adapter)).toThrow(/already registered/)

    unregister()
    expect(hasCalendarProviderAdapter('fake_one')).toBe(false)
    expect(getCalendarProviderAdapter('fake_one')).toBeUndefined()
  })

  it('enforces structural validation between changeNotifications and parseNotification', () => {
    expect(() =>
      registerCalendarProviderAdapter(
        makeMinimalAdapter({
          providerKey: 'bad_push_missing_parse',
          capabilities: {
            changeNotifications: true,
            conference: null,
            eventKinds: [],
            clientSuppliedIds: false,
            clientSuppliedIcalUid: false,
            versionScope: 'event',
          },
        }),
      ),
    ).toThrow(/parseNotification/)

    expect(() =>
      registerCalendarProviderAdapter(
        makeMinimalAdapter({
          providerKey: 'bad_parse_without_cap',
          parseNotification: () => ({ kind: 'ignore' }),
        }),
      ),
    ).toThrow(/parseNotification/)
  })
})

describe('readCalendarSyncConfig', () => {
  it('uses 5m poll default without webhook origin and 15m with https webhook origin', () => {
    expect(readCalendarSyncConfig({}).pollIntervalMs).toBe(5 * 60_000)
    expect(readCalendarSyncConfig({ OM_CALENDAR_SYNC_WEBHOOK_BASE_URL: 'https://crm.example.com/path' }).pollIntervalMs).toBe(15 * 60_000)
    expect(readCalendarSyncConfig({ OM_CALENDAR_SYNC_WEBHOOK_BASE_URL: 'http://insecure.example.com' }).webhookBaseUrl).toBeNull()
  })

  it('rejects adapter call timeout above 50% of the 5-minute lease', () => {
    expect(() =>
      readCalendarSyncConfig({ OM_CALENDAR_SYNC_ADAPTER_CALL_TIMEOUT_MS: String(MAX_ADAPTER_CALL_TIMEOUT_MS + 1) }),
    ).toThrow(/OM_CALENDAR_SYNC_ADAPTER_CALL_TIMEOUT_MS/)
  })
})
