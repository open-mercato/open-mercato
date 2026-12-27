import {
  CalendarAuthError,
  CalendarExpansionRestartRequiredError,
  CalendarRateLimitError,
  CalendarProviderUnavailableError,
  runCalendarProviderConformanceSuite,
  type CalendarProviderContext,
  type CalendarProviderTransport,
} from '@open-mercato/calendar-sync/modules/calendar_sync/lib/provider'
import { getGoogleOAuthClient } from '@open-mercato/google-auth'
import { createGoogleCalendarProviderAdapter } from '../calendar-adapter'
import { createGoogleCalendarChannelAdapter } from '../channel-adapter'
import { GOOGLE_CALENDAR_SCOPES, readGoogleCalendarConfig } from '../config'
import { GoogleCalendarApiError, GoogleCalendarClient, mapGoogleHttpError } from '../google-calendar-client'
import { buildGoogleEventBody, normalizeGoogleEvent, type GoogleCalendarRawEvent } from '../normalize'
import { ensureGoogleCalendarAdaptersRegistered } from '../../setup'

// Enable enterprise gate for conformance & unit tests (explicitly tested disabled below)
process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'

function createFakeGoogleTransport(): CalendarProviderTransport {
  const events = new Map<string, GoogleCalendarRawEvent>()
  let seq = 1

  events.set('cancelled-full', {
    id: 'cancelled-full',
    etag: '"etag-cancelled"',
    status: 'cancelled',
    iCalUID: 'cancelled-full@google.com',
    updated: '2026-12-15T10:00:00.000Z',
    summary: 'Cancelled Meeting',
    start: { dateTime: '2026-12-16T10:00:00.000Z', timeZone: 'UTC' },
    end: { dateTime: '2026-12-16T11:00:00.000Z', timeZone: 'UTC' },
  })

  events.set('minimal-cancelled-exc', {
    id: 'minimal-cancelled-exc',
    etag: '"etag-min-cancel"',
    status: 'cancelled',
    recurringEventId: 'series-1',
    originalStartTime: { dateTime: '2026-12-18T10:00:00.000Z', timeZone: 'UTC' },
  })

  const seriesInstances: GoogleCalendarRawEvent[] = [
    {
      id: 'series-1_20261216',
      etag: '"inst-1"',
      status: 'confirmed',
      iCalUID: 'series-1@google.com',
      recurringEventId: 'series-1',
      originalStartTime: { dateTime: '2026-12-16T10:00:00.000Z', timeZone: 'UTC' },
      updated: '2026-12-15T09:00:00.000Z',
      summary: 'Weekly Sync',
      start: { dateTime: '2026-12-16T10:00:00.000Z', timeZone: 'UTC' },
      end: { dateTime: '2026-12-16T10:30:00.000Z', timeZone: 'UTC' },
    },
    {
      id: 'series-1_20270120',
      etag: '"inst-2"',
      status: 'confirmed',
      iCalUID: 'series-1@google.com',
      recurringEventId: 'series-1',
      originalStartTime: { dateTime: '2027-01-20T10:00:00.000Z', timeZone: 'UTC' },
      updated: '2026-12-15T09:00:00.000Z',
      summary: 'Weekly Sync',
      start: { dateTime: '2027-01-20T10:00:00.000Z', timeZone: 'UTC' },
      end: { dateTime: '2027-01-20T10:30:00.000Z', timeZone: 'UTC' },
    },
  ]

  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const path = url.pathname

    // GET /calendars/{calId}/events/{eventId}/instances
    const instMatch = /\/calendars\/[^/]+\/events\/([^/]+)\/instances$/.exec(path)
    if (instMatch && method === 'GET') {
      const timeMin = url.searchParams.get('timeMin')
      const timeMax = url.searchParams.get('timeMax')
      const minMs = timeMin ? new Date(timeMin).getTime() : 0
      const maxMs = timeMax ? new Date(timeMax).getTime() : Number.MAX_SAFE_INTEGER
      const spanMs = maxMs - minMs
      // Force multi-page slice path when full window > 45 days is requested so conformance tests slice stability
      if (spanMs > 45 * 24 * 60 * 60 * 1000) {
        return new Response(
          JSON.stringify({ items: [seriesInstances[0]], nextPageToken: 'trigger-slice-fallback' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const inWindow = seriesInstances.filter((e) => {
        const s = new Date(e.start!.dateTime!).getTime()
        return s >= minMs && s < maxMs
      })
      return new Response(JSON.stringify({ items: inWindow }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    // GET /calendars/{calId}/events/{eventId}
    const singleMatch = /\/calendars\/[^/]+\/events\/([^/]+)$/.exec(path)
    if (singleMatch) {
      const eventId = decodeURIComponent(singleMatch[1])
      if (method === 'GET') {
        const found = events.get(eventId)
        if (!found) {
          return new Response('{"error":{"code":404}}', { status: 404 })
        }
        return new Response(JSON.stringify(found), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (method === 'PATCH') {
        const found = events.get(eventId)
        if (!found) return new Response('{"error":{"code":404}}', { status: 404 })
        const ifMatch = (init?.headers as Record<string, string> | undefined)?.['If-Match']
        if (ifMatch && found.etag && ifMatch !== found.etag) {
          return new Response('{"error":{"code":412}}', { status: 412 })
        }
        const patch = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        const updated: GoogleCalendarRawEvent = {
          ...found,
          ...patch,
          etag: `"etag-${++seq}"`,
          updated: new Date().toISOString(),
        }
        events.set(eventId, updated)
        return new Response(JSON.stringify(updated), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (method === 'DELETE') {
        if (!events.has(eventId)) return new Response('', { status: 404 })
        events.delete(eventId)
        return new Response(null, { status: 204 })
      }
    }

    // GET / POST /calendars/{calId}/events
    if (/\/calendars\/[^/]+\/events$/.test(path)) {
      if (method === 'GET') {
        const syncToken = url.searchParams.get('syncToken')
        if (syncToken === 'expired-sync-token') {
          return new Response('{"error":{"code":410}}', { status: 410 })
        }
        return new Response(
          JSON.stringify({
            timeZone: 'UTC',
            items: [...events.values()],
            nextSyncToken: `sync-tok-${seq}`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        const id = typeof body.id === 'string' && body.id ? body.id : `ev-${++seq}`
        if (events.has(id)) {
          return new Response('{"error":{"code":409}}', { status: 409 })
        }
        const requestConf = Boolean(body.conferenceData)
        const created: GoogleCalendarRawEvent = {
          id,
          etag: `"etag-${++seq}"`,
          status: 'confirmed',
          iCalUID: `${id}@google.com`,
          updated: new Date().toISOString(),
          summary: String(body.summary ?? ''),
          description: typeof body.description === 'string' ? body.description : undefined,
          location: typeof body.location === 'string' ? body.location : undefined,
          start: body.start as GoogleCalendarRawEvent['start'],
          end: body.end as GoogleCalendarRawEvent['end'],
          attendees: (body.attendees as GoogleCalendarRawEvent['attendees']) ?? [],
          extendedProperties: body.extendedProperties as GoogleCalendarRawEvent['extendedProperties'],
          ...(requestConf
            ? {
                hangoutLink: 'https://meet.google.com/abc-defg-hij',
                conferenceData: {
                  conferenceId: 'abc-defg-hij',
                  conferenceSolution: { key: { type: 'hangoutsMeet' }, name: 'Google Meet' },
                  entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }],
                },
              }
            : {}),
        }
        events.set(id, created)
        return new Response(JSON.stringify(created), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
    }

    return new Response('{"error":{"code":404}}', { status: 404 })
  }
}

runCalendarProviderConformanceSuite(
  'GoogleCalendarProviderAdapter',
  (opts) => createGoogleCalendarProviderAdapter(opts),
  {
    usesHttpTransport: true,
    baseTransport: createFakeGoogleTransport(),
    authContext: {
      accessToken: 'test-google-token',
      credentials: { accessToken: 'test-google-token' },
      accountIdentifier: 'rep@acme.com',
    },
    externalCalendarId: 'rep@acme.com',
    sampleOutboundEvent: {
      icalUid: null,
      status: 'confirmed',
      title: 'Enterprise Demo',
      description: { format: 'text', value: 'Walkthrough' },
      location: 'Online',
      start: '2026-12-20T14:00:00.000Z',
      end: '2026-12-20T14:45:00.000Z',
      allDay: false,
      timezone: 'UTC',
      recurrence: null,
      organizer: null,
      attendees: [
        { email: 'buyer@client.com', name: 'Buyer', status: 'needs_action', self: false, resource: false, organizer: false },
      ],
      conference: null,
      crmInteractionId: 'link-1:0',
    },
    unknownExternalId: 'does-not-exist-999',
    cancelledExternalId: 'cancelled-full',
    minimalCancelledExternalId: 'minimal-cancelled-exc',
    staleVersion: '"etag-stale"',
    staleCursorState: { syncToken: 'expired-sync-token' },
    seriesFixture: {
      seriesExternalId: 'series-1',
      from: new Date('2026-12-10T00:00:00.000Z'),
      to: new Date('2027-02-01T00:00:00.000Z'),
      shiftedFromWithinCell: new Date('2026-12-12T00:00:00.000Z'),
      expectedInstanceIds: ['series-1_20261216', 'series-1_20270120'],
      stalePageState: { bogus: true },
    },
    notificationFixtures: {
      changes: {
        headers: {
          'x-goog-channel-id': 'chan-1.rand',
          'x-goog-channel-token': 'tok-1',
          'x-goog-resource-state': 'exists',
        },
        body: '',
        expectedChannelId: 'chan-1.rand',
        expectedToken: 'tok-1',
      },
      sync: {
        headers: { 'x-goog-resource-state': 'sync' },
        body: '',
      },
      ignore: {
        headers: {},
        body: '',
      },
    },
  },
)

describe('Enterprise fail-closed runtime gate', () => {
  const original = process.env.OM_ENABLE_ENTERPRISE_MODULES

  afterEach(() => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = original
  })

  it('refuses adapter creation and skips registration when OM_ENABLE_ENTERPRISE_MODULES is not true', () => {
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    expect(() => createGoogleCalendarProviderAdapter()).toThrow(/OM_ENABLE_ENTERPRISE_MODULES=true/)
    expect(() => createGoogleCalendarChannelAdapter()).toThrow(/OM_ENABLE_ENTERPRISE_MODULES=true/)
    expect(ensureGoogleCalendarAdaptersRegistered()).toBe(false)
  })
})

describe('Google Calendar edge cases (403 mapping, effT deadline, slicing, normalization, OAuth)', () => {
  function makeCtx(deadlineMsFromNow = 30_000): CalendarProviderContext {
    return {
      accessToken: 'tok',
      credentials: { accessToken: 'tok' },
      accountIdentifier: 'rep@acme.com',
      externalCalendarId: 'rep@acme.com',
      signal: new AbortController().signal,
      deadline: Date.now() + deadlineMsFromNow,
    }
  }

  it('restores a cancelled event and requests a conference in the Google patch', async () => {
    const transport = jest.fn(createFakeGoogleTransport())
    const adapter = createGoogleCalendarProviderAdapter({ transport })
    const event = {
      icalUid: null, status: 'confirmed' as const, title: 'Planning', description: null, location: null,
      start: '2026-03-28T10:00:00.000Z', end: '2026-03-28T11:00:00.000Z',
      allDay: false, timezone: 'UTC', recurrence: null, organizer: null, attendees: [], conference: null,
      crmInteractionId: 'planning-1',
    }
    const created = await adapter.insertEvent(makeCtx(), {
      event, idempotencyKey: 'planning', requestConference: false, notifyAttendees: false,
    })
    const externalId = created.externalId
    const cancelled = await adapter.cancelEvent(makeCtx(), { externalId, notifyAttendees: false })
    expect(cancelled?.status).toBe('cancelled')
    const restored = await adapter.patchEvent(makeCtx(), {
      event, externalId, expectedVersion: cancelled!.version, requestConference: true, notifyAttendees: false,
    })
    expect(restored.status).toBe('confirmed')
    const [url, options] = transport.mock.calls[2]
    expect(String(url)).toContain('conferenceDataVersion=1')
    expect(JSON.parse(String(options?.body))).toMatchObject({
      status: 'confirmed',
      conferenceData: { createRequest: { requestId: `${externalId}-conf`, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
    })
  })

  function interruptedResponse(status = 200) {
    return new Response(new ReadableStream({ start(controller) { controller.error(new Error('stream interrupted')) } }), { status })
  }

  it('retains the response status when an HTTP error body cannot be read', async () => {
    const transport = jest.fn(async () => interruptedResponse(401))
    const client = new GoogleCalendarClient({ transport, sleep: async () => {} })
    await expect(client.request({ ...makeCtx(), path: '/events' })).rejects.toBeInstanceOf(CalendarAuthError)
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('preserves the rate limit and Retry-After when the error body times out', async () => {
    const transport = jest.fn(async () => new Response(new ReadableStream(), {
      status: 429, headers: { 'Retry-After': '60' },
    }))
    const sleep = jest.fn(async () => {})
    const client = new GoogleCalendarClient({ transport, sleep, requestTimeoutMs: 20 })
    await expect(client.request({ ...makeCtx(), path: '/events' }))
      .rejects.toMatchObject({ name: 'CalendarRateLimitError', retryAfter: 60 })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('accepts a gone event after an interrupted DELETE committed', async () => {
    const transport = jest.fn<ReturnType<CalendarProviderTransport>, Parameters<CalendarProviderTransport>>()
      .mockRejectedValueOnce(new DOMException('Response timed out', 'TimeoutError'))
      .mockResolvedValueOnce(new Response(null, { status: 410 }))
    const adapter = createGoogleCalendarProviderAdapter({ transport, sleep: async () => {} })
    await expect(adapter.deleteEvent(makeCtx(), { externalId: 'event-1', notifyAttendees: false }))
      .resolves.toBeUndefined()
    expect(transport.mock.calls.map(([, options]) => options?.method)).toEqual(['DELETE', 'DELETE'])
  })

  it('retries interrupted reads within the deadline and maps exhaustion to a provider outage', async () => {
    const transport = jest.fn(async () => interruptedResponse())
      .mockResolvedValueOnce(interruptedResponse())
      .mockResolvedValueOnce(Response.json({ ready: true }))
    const client = new GoogleCalendarClient({ transport, sleep: async () => {} })
    await expect(client.request({ ...makeCtx(), path: '/events' })).resolves.toEqual({ ready: true })
    expect(transport).toHaveBeenCalledTimes(2)
    transport.mockClear()
    await expect(client.request({ ...makeCtx(), path: '/events' })).rejects.toBeInstanceOf(CalendarProviderUnavailableError)
    expect(transport).toHaveBeenCalledTimes(3)
    transport.mockClear()
    await expect(client.request({ ...makeCtx(200), path: '/events' })).rejects.toBeInstanceOf(CalendarProviderUnavailableError)
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('does not repeat uncertain writes or retry malformed JSON', async () => {
    const transport = jest.fn(async () => interruptedResponse())
    const client = new GoogleCalendarClient({ transport, sleep: async () => {} })
    await expect(client.request({ ...makeCtx(), path: '/events', method: 'PATCH' })).rejects.toBeInstanceOf(CalendarProviderUnavailableError)
    expect(transport).toHaveBeenCalledTimes(1)
    transport.mockResolvedValueOnce(new Response('{'))
    await expect(client.request({ ...makeCtx(), path: '/events' })).rejects.toBeInstanceOf(SyntaxError)
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('stops an interrupted body read on caller cancellation without retrying', async () => {
    const controller = new AbortController()
    const transport = jest.fn(async () => {
      const response = new Response()
      jest.spyOn(response, 'text').mockImplementation(() => {
        controller.abort()
        return new Promise<string>(() => {})
      })
      return response
    })
    const client = new GoogleCalendarClient({ transport, sleep: async () => {} })
    await expect(client.request({ ...makeCtx(), signal: controller.signal, path: '/events' }))
      .rejects.toBeInstanceOf(CalendarProviderUnavailableError)
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('prefixes only bare recurrence rules and preserves existing recurrence lines', () => {
    const body = buildGoogleEventBody({
      icalUid: null,
      status: 'confirmed',
      title: 'All-day meeting',
      description: null,
      location: null,
      start: '2026-03-28T23:00:00.000Z',
      end: '2026-03-29T22:00:00.000Z',
      allDay: true,
      timezone: 'Europe/Warsaw',
      recurrence: ['FREQ=WEEKLY', 'RRULE:FREQ=MONTHLY', 'EXDATE:20260329'],
      organizer: null,
      attendees: [],
      conference: null,
      crmInteractionId: null,
    }, { patch: true })
    expect(body.recurrence).toEqual(['RRULE:FREQ=WEEKLY', 'RRULE:FREQ=MONTHLY', 'EXDATE:20260329'])
  })

  it('serializes an all-day event as local dates with an exclusive end across a DST change', () => {
    const body = buildGoogleEventBody({
      icalUid: null,
      status: 'confirmed',
      title: 'All-day meeting',
      description: null,
      location: null,
      start: '2026-03-28T23:00:00.000Z',
      end: '2026-03-29T22:00:00.000Z',
      allDay: true,
      timezone: 'Europe/Warsaw',
      recurrence: null,
      organizer: null,
      attendees: [],
      conference: null,
      crmInteractionId: null,
    }, { patch: true })
    expect(body).toMatchObject({ description: '', location: '', recurrence: [] })
    expect(body.start).toEqual({ date: '2026-03-29' })
    expect(body.end).toEqual({ date: '2026-03-30' })
  })

  it('maps 403 rateLimitExceeded -> CalendarRateLimitError, insufficientPermissions -> CalendarAuthError, accessNotConfigured -> GoogleCalendarApiError', async () => {
    const rateLimitAdapter = createGoogleCalendarProviderAdapter({
      sleep: async () => {},
      transport: async () =>
        new Response('{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}', {
          status: 403,
          headers: { 'retry-after': '12' },
        }),
    })
    await expect(
      rateLimitAdapter.getEvent(makeCtx(), 'e1'),
    ).rejects.toBeInstanceOf(CalendarRateLimitError)

    const scopeAdapter = createGoogleCalendarProviderAdapter({
      sleep: async () => {},
      transport: async () =>
        new Response('{"error":{"details":[{"reason":"ACCESS_TOKEN_SCOPE_INSUFFICIENT"}]}}', {
          status: 403,
        }),
    })
    await expect(
      scopeAdapter.getEvent(makeCtx(), 'e1'),
    ).rejects.toBeInstanceOf(CalendarAuthError)

    const disabledApiAdapter = createGoogleCalendarProviderAdapter({
      sleep: async () => {},
      transport: async () =>
        new Response('{"error":{"errors":[{"reason":"accessNotConfigured"}]}}', { status: 403 }),
    })
    await expect(
      disabledApiAdapter.getEvent(makeCtx(), 'e1'),
    ).rejects.toMatchObject({ name: GoogleCalendarApiError.name, code: 'google_calendar_api_disabled' })
  })

  it.each([
    ['{"error":{"details":[{"reason":"SERVICE_DISABLED"}]}}', 'google_calendar_api_disabled'],
    ['{"error":{"errors":[{"reason":"forbidden"}]}}', 'google_calendar_forbidden'],
  ])('keeps actionable Calendar API reasons for a 403 response', (body, code) => {
    expect(mapGoogleHttpError(403, body, new Headers(), '/calendars/primary/events')).toMatchObject({ code })
  })

  it('rethrows CalendarRateLimitError (never outage) when 429 short Retry-After cannot fit before deadline (effT 45s & 120s)', async () => {
    for (const reqTimeout of [45_000, 120_000]) {
      const adapter = createGoogleCalendarProviderAdapter({
        requestTimeoutMs: reqTimeout,
        sleep: async () => {},
        transport: async () =>
          new Response('{"error":{"code":429}}', {
            status: 429,
            headers: { 'retry-after': '2' },
          }),
      })
      // Deadline is only 100ms away -> cannot fit effT + 2000ms retry sleep -> must rethrow CalendarRateLimitError
      await expect(
        adapter.getEvent(makeCtx(100), 'e1'),
      ).rejects.toMatchObject({
        name: 'CalendarRateLimitError',
        retryAfter: 2,
      })
    }
  })

  it.each(['full', 'incremental'] as const)('preserves %s list filters across pages', async (mode) => {
    const queries: Record<string, string>[] = []
    const adapter = createGoogleCalendarProviderAdapter({
      transport: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input)
        queries.push(Object.fromEntries(url.searchParams))
        return Response.json(queries.length === 1 ? { nextPageToken: 'page-2' } : { nextSyncToken: 'next' })
      },
    })
    const horizon = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2027-01-01T00:00:00Z') }
    const state = mode === 'full' ? null : { syncToken: 'original' }
    const first = await adapter.listChanges(makeCtx(), { mode, state, horizon, pageState: null })
    const last = await adapter.listChanges(makeCtx(), { mode, state, horizon, pageState: first.nextPageState })

    const filters = mode === 'full' ? { timeMin: horizon.from.toISOString() } : { syncToken: 'original' }
    const query = { singleEvents: 'false', showDeleted: 'true', maxResults: '250', ...filters }
    expect(queries).toEqual([query, { ...query, pageToken: 'page-2' }])
    expect(last.nextState).toEqual({ syncToken: 'next' })
  })

  it('halves dense first slice (>=1250), follows sparse pageToken without halving, restarts stale slice token, and rejects malformed state', async () => {
    // 1. Dense first page -> halves sliceMs from 30d to 15d
    const denseItems: GoogleCalendarRawEvent[] = Array.from({ length: 1250 }, (_, i) => ({
      id: `ev-${i}`,
      etag: `"e-${i}"`,
      status: 'confirmed',
      updated: '2026-12-15T00:00:00.000Z',
      start: { dateTime: '2026-12-16T10:00:00.000Z' },
      end: { dateTime: '2026-12-16T10:30:00.000Z' },
    }))
    const denseAdapter = createGoogleCalendarProviderAdapter({
      sleep: async () => {},
      transport: async () =>
        new Response(JSON.stringify({ items: denseItems, nextPageToken: 'p2' }), { status: 200 }),
    })
    const halved = await denseAdapter.listInstances(makeCtx(), {
      seriesExternalId: 's1',
      from: new Date('2026-12-15T00:00:00.000Z'),
      to: new Date('2027-02-01T00:00:00.000Z'),
      pageState: { sliceStart: '2026-12-15T00:00:00.000Z', sliceMs: 30 * 86_400_000, pageToken: null },
    })
    expect(halved.instances).toHaveLength(0)
    expect((halved.nextPageState as { sliceMs: number }).sliceMs).toBe(15 * 86_400_000)

    // 2. Sparse page with nextPageToken -> keeps sliceMs and persists pageToken
    const sparseAdapter = createGoogleCalendarProviderAdapter({
      sleep: async () => {},
      transport: async () =>
        new Response(JSON.stringify({ items: denseItems.slice(0, 5), nextPageToken: 'tok-next' }), { status: 200 }),
    })
    const sparse = await sparseAdapter.listInstances(makeCtx(), {
      seriesExternalId: 's1',
      from: new Date('2026-12-15T00:00:00.000Z'),
      to: new Date('2027-02-01T00:00:00.000Z'),
      pageState: { sliceStart: '2026-12-15T00:00:00.000Z', sliceMs: 30 * 86_400_000, pageToken: null },
    })
    expect(sparse.instances).toHaveLength(5)
    expect(sparse.nextPageState).toMatchObject({ sliceMs: 30 * 86_400_000, pageToken: 'tok-next' })

    // 3. Stale slice token (400 invalid pageToken) -> restarts slice cleanly
    const staleTokAdapter = createGoogleCalendarProviderAdapter({
      sleep: async () => {},
      transport: async () =>
        new Response('{"error":{"message":"Invalid pageToken"}}', { status: 400 }),
    })
    const restarted = await staleTokAdapter.listInstances(makeCtx(), {
      seriesExternalId: 's1',
      from: new Date('2026-12-15T00:00:00.000Z'),
      to: new Date('2027-02-01T00:00:00.000Z'),
      pageState: { sliceStart: '2026-12-15T00:00:00.000Z', sliceMs: 30 * 86_400_000, pageToken: 'stale' },
    })
    expect(restarted.restartedSlice).toBe(true)
    expect((restarted.nextPageState as { pageToken: null }).pageToken).toBeNull()

    // 4. Malformed continuation -> CalendarExpansionRestartRequiredError
    await expect(
      sparseAdapter.listInstances(makeCtx(), {
        seriesExternalId: 's1',
        from: new Date('2026-12-15T00:00:00.000Z'),
        to: new Date('2027-02-01T00:00:00.000Z'),
        pageState: { legacy: 'bad' },
      }),
    ).rejects.toBeInstanceOf(CalendarExpansionRestartRequiredError)
  })

  it('trims trailing slashes while preserving the provider path', () => {
    const config = readGoogleCalendarConfig({ OM_GOOGLE_CALENDAR_API_BASE_URL: ' https://example.org/v3/// ' })
    expect(config.apiBaseUrl).toBe('https://example.org/v3')
  })

  it.each([
    ['before <B\nclass="note">after', 'html'],
    ['before > after <b', 'text'],
    ['<a'.repeat(10000), 'text'],
  ])('classifies event descriptions (case %#)', (description, format) => {
    const result = normalizeGoogleEvent({
      id: 'description',
      description,
      start: { dateTime: '2026-12-16T10:00:00.000Z' },
      end: { dateTime: '2026-12-16T11:00:00.000Z' },
    })
    expect(result).toMatchObject({ kind: 'event', event: { description: { format, value: description } } })
  })

  it.each([400, 404])('does not resync on unrelated %i errors for a calendar ID containing 410', async (status) => {
    const adapter = createGoogleCalendarProviderAdapter({
      transport: async () => new Response('{"error":{"message":"Invalid calendar"}}', { status }),
    })
    await expect(adapter.listChanges({ ...makeCtx(), externalCalendarId: 'room410' }, {
      mode: 'incremental', state: { syncToken: 'original' }, pageState: null,
      horizon: { from: new Date(0), to: new Date() },
    })).rejects.toThrow()
  })

  it('bounds conference data and normalizes provider keys for CRM writes', () => {
    const result = normalizeGoogleEvent({
      id: 'meeting',
      start: { dateTime: '2026-12-16T10:00:00.000Z' },
      end: { dateTime: '2026-12-16T11:00:00.000Z' },
      conferenceData: {
        conferenceSolution: { key: { type: 'eventNamedHangout' } },
        notes: 'a'.repeat(2100),
        entryPoints: Array.from({ length: 11 }, () => ({
          entryPointType: 'video', uri: 'https://meet.google.com/valid-room-id', label: 'l'.repeat(300),
        })),
      },
    })
    expect(result.kind).toBe('event')
    if (result.kind !== 'event') return
    expect(result.event.conference?.provider).toBe('event_named_hangout')
    expect(result.event.conference?.details?.notes).toHaveLength(2000)
    expect(result.event.conference?.details?.entryPoints).toHaveLength(10)
    expect(result.event.conference?.details?.entryPoints?.[0].label).toHaveLength(200)
  })

  it('drops disallowed meeting entry point URIs during normalization', () => {
    const res = normalizeGoogleEvent({
      id: 'e-xss',
      etag: '"1"',
      status: 'confirmed',
      updated: '2026-12-15T00:00:00.000Z',
      start: { dateTime: '2026-12-16T10:00:00.000Z' },
      end: { dateTime: '2026-12-16T11:00:00.000Z' },
      conferenceData: {
        conferenceSolution: { key: { type: 'hangoutsMeet' } },
        entryPoints: [
          { entryPointType: 'video', uri: 'javascript:alert(1)' },
          { entryPointType: 'video', uri: 'data:text/html,<script>alert(1)</script>' },
          { entryPointType: 'video', uri: 'vbscript:msgbox(1)' },
          { entryPointType: 'video', uri: 'https://meet.google.com/valid-room-id' },
          { entryPointType: 'phone', uri: 'tel:+1-555-123-4567' },
        ],
      },
    })
    expect(res.kind).toBe('event')
    if (res.kind === 'event') {
      expect(res.event.conference?.url).toBe('https://meet.google.com/valid-room-id')
      expect(res.event.conference?.details?.entryPoints?.map((entry) => entry.uri)).toEqual([
        'https://meet.google.com/valid-room-id',
        'tel:+1-555-123-4567',
      ])
    }
  })

  it('persists granted Google scopes even when consent covers only a subset', async () => {
    const exchange = jest.spyOn(getGoogleOAuthClient(), 'exchangeCode').mockResolvedValue({
      access_token: 'fixture', scope: 'granted.first granted.second',
    })
    try {
      const adapter = createGoogleCalendarChannelAdapter({
        transport: async () => Response.json({ email: 'rep@example.com', sub: 'account' }),
      })
      const result = await adapter.exchangeOAuthCode({
        code: 'code', credentials: { clientId: 'cid', clientSecret: 'csec' },
        redirectUri: 'https://app.example.com/cb', scope: { tenantId: 't1', organizationId: 'o1' },
      })
      expect(result.credentials.scopes).toEqual(['granted.first', 'granted.second'])
    } finally {
      exchange.mockRestore()
    }
  })

  it('exposes exact Google Calendar OAuth scopes, Gmail fallback key, and watch register/unregister', async () => {
    const channelAdapter = createGoogleCalendarChannelAdapter({
      transport: async (input) => {
        const u = String(input)
        if (u.endsWith('/events/watch')) {
          return new Response(
            JSON.stringify({ id: 'ch-1.abc', resourceId: 'res-99', expiration: String(Date.now() + 86_400_000) }),
            { status: 200 },
          )
        }
        return new Response(null, { status: 204 })
      },
    })

    expect(channelAdapter.oauthClientFallbackProviderKeys).toEqual(['gmail'])
    const authRes = await channelAdapter.buildOAuthAuthorizeUrl({
      credentials: { clientId: 'cid', clientSecret: 'csec' },
      redirectUri: 'https://app.example.com/cb',
      state: 'st',
      scope: { tenantId: 't1', organizationId: 'o1' },
    })
    const authUrl = new URL(authRes.authorizeUrl)
    expect(authUrl.searchParams.get('scope')?.split(' ')).toEqual([...GOOGLE_CALENDAR_SCOPES])

    const reg = await channelAdapter.registerPush({
      channelId: 'ch-1',
      credentials: { accessToken: 'tok' },
      scope: { tenantId: 't1', organizationId: 'o1' },
      notificationUrl: 'https://app.example.com/api/calendar_sync/webhook/google_calendar',
    })
    expect(reg.status).toBe('active')
    expect(reg.channelStatePatch.pushTokenHash).toMatch(/^[a-f0-9]{64}$/)
    expect(reg.channelStatePatch.watchExpirationMs).toBe(Date.parse(String(reg.channelStatePatch.pushExpiresAt)))
    expect(reg.channelStatePatch.watchResourceId).toBe('res-99')

    await expect(channelAdapter.sendMessage()).rejects.toThrow('[internal]')
  })
})
