import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarInteractionStatus,
  CalendarSeriesIdentity,
  CalendarSyncSettings,
} from '../../data/entities'
import type { ApplyEventDeps } from '../apply-normalized-event'
import inboundWork from '../../workers/inbound-work'
import { registerCalendarProviderAdapter } from '../provider/registry'
import type { NormalizedCalendarEvent } from '../provider/types'
import { enqueueInboundWork, enqueueLifecycleReconcile } from '../queues'
import { runInboundSync, type InboundRunDeps } from '../inbound-runner'
import { FakeCalendarProviderAdapter } from '../provider/fake-adapter'
import { CalendarAuthError, CalendarRateLimitError } from '../provider/errors'
import { isExternalEventRedactedForViewer, serializeExternalEventListItem } from '../redaction'

jest.mock('../queues', () => ({
  CALENDAR_SYNC_QUEUES: {},
  enqueueInboundWork: jest.fn(),
  enqueueLifecycleReconcile: jest.fn(),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'

function createMockEm(conn: CalendarConnection, options: { ownerActive?: boolean } = {}) {
  const store = {
    connections: [conn],
    links: [] as CalendarEventLink[],
    identities: [] as CalendarSeriesIdentity[],
    externals: [] as CalendarExternalEvent[],
    statuses: [] as CalendarInteractionStatus[],
    settings: [] as CalendarSyncSettings[],
    users: [
      {
        id: conn.userId,
        tenantId: conn.tenantId,
        organizationId: conn.organizationId,
        isConfirmed: options.ownerActive !== false,
        deletedAt: null,
      },
    ],
  }
  const listFor = (entity: unknown): unknown[] => {
    if (entity === CalendarConnection) return store.connections
    if (entity === CalendarEventLink) return store.links
    if (entity === CalendarSeriesIdentity) return store.identities
    if (entity === CalendarExternalEvent) return store.externals
    if (entity === CalendarInteractionStatus) return store.statuses
    if (entity === CalendarSyncSettings) return store.settings
    if (entity === User) return store.users
    return []
  }
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean => {
    for (const [k, v] of Object.entries(where)) {
      let val = row[k]
      if ((k === 'connection' || k === 'link') && val && typeof val === 'object' && 'id' in (val as Record<string, unknown>)) {
        val = (val as { id: string }).id
      }
      if (v === null) {
        if (val !== null && val !== undefined) return false
      } else if (v && typeof v === 'object' && !(v instanceof Date)) {
        const ops = v as Record<string, unknown>
        if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(val)) return false
        if ('$nin' in ops && Array.isArray(ops.$nin) && ops.$nin.includes(val)) return false
        if ('$ne' in ops && val === ops.$ne) return false
        if ('$lt' in ops && (!(val instanceof Date) || val.getTime() >= (ops.$lt as Date).getTime())) return false
      } else if (val !== v) {
        return false
      }
    }
    return true
  }

  const em = {
    find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
      listFor(entity).filter((r) => matches(r as Record<string, unknown>, where)),
    ),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
      listFor(entity).find((r) => matches(r as Record<string, unknown>, where)) ?? null,
    ),
    create: jest.fn((entity: new () => Record<string, unknown>, data: Record<string, unknown>) => {
      const obj = Object.assign(new entity(), data)
      if (!obj.id) obj.id = randomUUID()
      if (!obj.createdAt) obj.createdAt = new Date('2026-12-15T12:00:00.000Z')
      if (!obj.updatedAt) obj.updatedAt = new Date('2026-12-15T12:00:00.000Z')
      return obj
    }),
    persist: jest.fn((obj: unknown) => {
      if (obj instanceof CalendarEventLink && !store.links.includes(obj)) store.links.push(obj)
      if (obj instanceof CalendarExternalEvent && !store.externals.includes(obj)) store.externals.push(obj)
    }),
    getReference: jest.fn((_e: unknown, id: string) => store.connections.find((c) => c.id === id) ?? { id }),
    flush: jest.fn(async () => {}),
    nativeUpdate: jest.fn(async () => 0),
    nativeDelete: jest.fn(async () => 1),
    refresh: jest.fn(async () => {}),
    fork: jest.fn(),
    transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
  }
  em.fork.mockReturnValue(em)
  return { em: em as unknown as EntityManager, store }
}

function createConnection(): CalendarConnection {
  return Object.assign(new CalendarConnection(), {
    id: randomUUID(),
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    providerKey: 'fake',
    channelId: randomUUID(),
    userId: OWNER_ID,
    externalCalendarId: 'owner@acme.com',
    status: 'active',
    channelGeneration: '1',
    leaseEpoch: '0',
    shareEventDetails: true,
    fullResyncProgressJobId: randomUUID(),
  })
}

function sampleEvent(): NormalizedCalendarEvent {
  return {
    externalId: 'fake-1',
    seriesExternalId: null,
    isSeriesMaster: false,
    icalUid: 'fake-uid-1',
    instanceKey: '',
    version: 'v1',
    updatedAt: '2026-12-15T11:00:00.000Z',
    status: 'confirmed',
    kind: 'default',
    isPrivate: false,
    isBusy: true,
    title: 'Team Standup',
    description: null,
    location: null,
    start: '2026-12-16T09:00:00.000Z',
    end: '2026-12-16T09:30:00.000Z',
    allDay: false,
    timezone: 'UTC',
    recurrence: null,
    organizer: { email: 'owner@acme.com', name: 'Owner', self: true },
    attendees: [],
    conference: null,
    htmlLink: null,
    crmInteractionId: null,
  }
}

describe('runInboundSync', () => {
  it.each([
    [new CalendarRateLimitError('429', { retryAfter: 30 }), 'rate_limited'],
    [new CalendarAuthError('revoked'), 'requires_reauth'],
  ] as const)('does not commit listing progress after a failed expansion (%s)', async (error, outcome) => {
    const conn = createConnection()
    const { em } = createMockEm(conn)
    const fake = new FakeCalendarProviderAdapter()
    fake.seedEvent({ ...sampleEvent(), isSeriesMaster: true })
    const expand = jest.spyOn(fake, 'listInstances').mockRejectedValueOnce(error)
    const enqueueWork = jest.fn()
    const result = await runInboundSync({
      em, applyDeps: { em } as ApplyEventDeps, getAdapter: () => fake, enqueueWork, enqueueInbound: jest.fn(),
    }, { connectionId: conn.id, tenantId: TENANT_ID })
    expect(expand).toHaveBeenCalledTimes(1)
    expect(result.outcome).toBe(outcome)
    expect(conn.providerState).toBeFalsy()
    expect(enqueueWork).not.toHaveBeenCalled()
  })

  it('charges only the failing series and advances the listing cursor', async () => {
    const conn = createConnection()
    const { em, store } = createMockEm(conn)
    const fake = new FakeCalendarProviderAdapter()
    fake.seedEvent({ ...sampleEvent(), isSeriesMaster: true })
    jest.spyOn(fake, 'listInstances').mockRejectedValueOnce(new Error('Series unavailable'))
    const enqueueWork = jest.fn()
    const result = await runInboundSync({
      em, applyDeps: { em } as ApplyEventDeps, getAdapter: () => fake, enqueueWork,
    }, { connectionId: conn.id, tenantId: TENANT_ID })
    expect(result).toMatchObject({ outcome: 'completed', pagesProcessed: 2 })
    expect(conn.providerState).toBeTruthy()
    expect(store.links[0]).toMatchObject({ expansionAttempts: 1, expansionNextAt: expect.any(Date) })
    expect(enqueueWork).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'expand', linkId: store.links[0].id }), { delayMs: expect.any(Number) },
    )
  })

  it('queues a malformed instance separately and continues expanding the master', async () => {
    const conn = createConnection()
    const { em, store } = createMockEm(conn)
    const fake = new FakeCalendarProviderAdapter()
    fake.seedEvent({ ...sampleEvent(), isSeriesMaster: true })
    jest.spyOn(fake, 'listInstances').mockResolvedValueOnce({
      instances: [
        { ...sampleEvent(), externalId: 'broken', start: '' },
        { ...sampleEvent(), externalId: 'next', kind: 'birthday' },
      ],
      nextPageState: null, coveredUntil: new Date(),
    })
    const enqueueWork = jest.fn()
    const result = await runInboundSync({
      em, applyDeps: { em } as ApplyEventDeps, getAdapter: () => fake, enqueueWork,
    }, { connectionId: conn.id, tenantId: TENANT_ID })
    expect(result).toMatchObject({ outcome: 'completed', eventsApplied: 2 })
    expect(store.links[0].expansionAttempts).toBe(0)
    expect(enqueueWork).toHaveBeenCalledWith(expect.objectContaining({ kind: 'apply', externalId: 'broken' }))
  })

  it('recovers overdue intents and excludes failed rechecks', async () => {
    const conn = createConnection()
    const { em, store } = createMockEm(conn)
    const due = new Date(0)
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID, connection: conn }
    for (const fields of [
      { recheckNextAt: due, cancelledKeptSince: due, recheckVersion: 4 },
      { recheckNextAt: due, cancelledKeptSince: due, recheckVersion: 5, recheckFailedAt: due },
      { expansionNextAt: due, expansionRequestedAt: due },
      { retireNextAt: due, retiredAt: due },
      { replaceNextAt: due, replaceRequestedAt: due },
    ]) {
      store.links.push(Object.assign(new CalendarEventLink(), scope, fields, { id: randomUUID() }))
    }
    const enqueueWork = jest.fn()
    const result = await runInboundSync({
      em, applyDeps: { em } as ApplyEventDeps, getAdapter: () => new FakeCalendarProviderAdapter(), enqueueWork,
    }, { connectionId: conn.id, tenantId: TENANT_ID })
    expect(result.outcome).toBe('completed')
    expect(enqueueWork).toHaveBeenCalledWith(expect.objectContaining({ kind: 'recheck', recheckVersion: 4 }))
    expect(enqueueWork).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'recheck', recheckVersion: 5 }))
    for (const kind of ['expand', 'retire', 'replace']) {
      expect(enqueueWork).toHaveBeenCalledWith(expect.objectContaining({ kind, connectionId: conn.id }))
    }
    expect(em.nativeUpdate).toHaveBeenCalledWith(CalendarExternalEvent,
      expect.objectContaining({ connectionId: conn.id, tenantId: TENANT_ID, organizationId: ORG_ID }),
      expect.objectContaining({ deletedAt: expect.any(Date) }))
  })

  it('retires a missing master without requeueing the identity', async () => {
    jest.mocked(enqueueInboundWork).mockClear()
    const conn = createConnection()
    const { em, store } = createMockEm(conn)
    const seriesExternalId = 'removed-series'
    store.identities.push(Object.assign(new CalendarSeriesIdentity(), {
      tenantId: TENANT_ID, organizationId: ORG_ID, connectionId: conn.id, seriesExternalId, nextAt: new Date(),
    }))
    const fake = new FakeCalendarProviderAdapter({ providerKey: conn.providerKey })
    const unregister = registerCalendarProviderAdapter(fake)
    const payload = { kind: 'identity', connectionId: conn.id, tenantId: TENANT_ID, seriesExternalId }
    try {
      await inboundWork({ payload } as never, { resolve: (key: string) => key === 'em' ? em : null } as never)
      expect(em.nativeDelete).toHaveBeenCalledWith(CalendarSeriesIdentity, expect.objectContaining({
        tenantId: TENANT_ID, organizationId: ORG_ID, connectionId: conn.id, seriesExternalId, icalUid: null,
      }))
      expect(enqueueInboundWork).not.toHaveBeenCalled()
    } finally {
      unregister()
    }
  })

  it.each(['disabled', 'paused'])('resumes overdue conference checks after a %s connection returns', async mode => {
    const conn = createConnection()
    const { em, store } = createMockEm(conn)
    const link = Object.assign(new CalendarEventLink(), {
      id: randomUUID(), connection: conn, tenantId: TENANT_ID, organizationId: ORG_ID,
      externalEventId: 'pending', conferencePending: true, lastSyncedAt: new Date(0),
    })
    store.links.push(link)
    const payload = {
      connectionId: conn.id, tenantId: TENANT_ID, kind: 'confirm', conferencePoll: true,
      linkId: link.id, externalId: 'pending', attempt: 5,
    }
    if (mode === 'paused') conn.status = 'paused'
    const services = { em, integrationStateService: { isEnabled: async () => false } }
    await inboundWork({ payload } as never, { resolve: (key: keyof typeof services) => services[key] } as never)
    expect(link.conferencePending).toBe(true)
    conn.status = 'active'
    const enqueueWork = jest.fn()
    await runInboundSync({
      em, applyDeps: { em } as ApplyEventDeps, getAdapter: () => new FakeCalendarProviderAdapter(), enqueueWork,
    }, { connectionId: conn.id, tenantId: TENANT_ID })
    expect(enqueueWork).toHaveBeenCalledWith({ ...payload, attempt: 1 })
  })

  it('hands off a resolved identity to a durable expansion', async () => {
    const conn = createConnection()
    const { em, store } = createMockEm(conn)
    const seriesExternalId = 'series'
    const identity = Object.assign(new CalendarSeriesIdentity(), {
      tenantId: TENANT_ID, organizationId: ORG_ID, connectionId: conn.id, seriesExternalId, nextAt: new Date(),
    })
    store.identities.push(identity)
    const fake = new FakeCalendarProviderAdapter({ providerKey: conn.providerKey })
    fake.seedEvent({ ...sampleEvent(), externalId: seriesExternalId, isSeriesMaster: true })
    const unregister = registerCalendarProviderAdapter(fake)
    const payload = { kind: 'identity', connectionId: conn.id, tenantId: TENANT_ID, seriesExternalId }
    try {
      await inboundWork({ payload } as never, { resolve: (key: string) => key === 'em' ? em : null } as never)
      expect(identity.icalUid).toEqual(sampleEvent().icalUid)
      expect(identity.nextAt).toBeNull()
      expect(store.links[0].expansionNextAt).toBeInstanceOf(Date)
      expect(enqueueInboundWork).toHaveBeenCalledWith({
        kind: 'expand', connectionId: conn.id, tenantId: TENANT_ID, linkId: store.links[0].id,
      })
    } finally {
      unregister()
    }
  })

  it('stops retrying inactive connections once the configured limit is reached', async () => {
    jest.mocked(enqueueInboundWork).mockClear()
    const conn = createConnection()
    conn.status = 'error'
    const { em } = createMockEm(conn)
    const payload = { kind: 'confirm', connectionId: conn.id, tenantId: TENANT_ID, linkId: randomUUID(), attempt: 100 }
    await inboundWork({ payload } as never, { resolve: () => em } as never)
    expect(enqueueInboundWork).not.toHaveBeenCalled()
  })

  it('expands a fresh horizon window instead of reusing the completed range', async () => {
    const conn = createConnection()
    const { em, store } = createMockEm(conn)
    const from = new Date('2027-01-01')
    const to = new Date('2027-02-01')
    const master = Object.assign(new CalendarEventLink(), {
      id: randomUUID(), connection: conn, tenantId: TENANT_ID, organizationId: ORG_ID, externalEventId: 'master',
      expandedUntil: from, expansionFrom: new Date('2026-01-01'), expansionTo: from,
      expansionRequestedFrom: from, expansionRequestedTo: to, expansionRequestedAt: new Date(),
    })
    store.links.push(master)
    const fake = new FakeCalendarProviderAdapter({ providerKey: conn.providerKey })
    const unregister = registerCalendarProviderAdapter(fake)
    const list = jest.spyOn(fake, 'listInstances')
    const payload = { kind: 'expand', connectionId: conn.id, tenantId: TENANT_ID, linkId: master.id }
    try {
      await inboundWork({ payload } as never, { resolve: (key: string) => key === 'em' ? em : null } as never)
      expect(list).toHaveBeenCalledWith(expect.anything(), { seriesExternalId: 'master', from, to, pageState: null })
      expect(master.expandedUntil).toEqual(to)
      expect(master.expansionFrom).toBeNull()
      expect(master.expansionRequestedTo).toBeNull()
    } finally {
      unregister()
    }
  })

  it('syncs events from FakeCalendarProviderAdapter, commits cursor, completes progress job, and releases lease', async () => {
    const conn = createConnection()
    const { em, store } = createMockEm(conn)
    const fake = new FakeCalendarProviderAdapter()
    fake.seedEvent(sampleEvent())

    const emit = jest.fn(async () => {})
    const completeJob = jest.fn(async () => {})
    const updateProgress = jest.fn(async () => {})
    const applyDeps: ApplyEventDeps = {
      em,
      events: { emit },
      commands: { execute: jest.fn(async () => ({})) },
      interactions: {
        findById: jest.fn(async () => null),
        toStoredSyncedFields: (r) => r,
      },
      queues: {
        enqueueReplace: jest.fn(async () => {}),
        enqueueOutbound: jest.fn(async () => {}),
        enqueueDemote: jest.fn(async () => {}),
      },
      now: () => new Date('2026-12-15T12:00:00.000Z'),
    }

    const deps: InboundRunDeps = {
      em,
      applyDeps,
      getAdapter: () => fake,
      progressService: { updateProgress, completeJob },
      enqueueInbound: jest.fn(async () => {}),
      enqueueWork: jest.fn(async () => {}),
      enqueueReconcile: jest.fn(async () => {}),
      now: () => new Date('2026-12-15T12:00:00.000Z'),
    }

    const result = await runInboundSync(deps, { connectionId: conn.id, tenantId: TENANT_ID })
    expect(result.outcome).toBe('completed')
    expect(result.eventsApplied).toBe(1)
    expect(result.completedTraversal).toBe(true)
    expect(store.externals).toHaveLength(1)
    expect(conn.providerState).toBeTruthy()
    expect(conn.syncLeaseOwner).toBeNull()
    expect(completeJob).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('calendar_sync.connection.synced', {
      connectionId: conn.id, tenantId: TENANT_ID, organizationId: ORG_ID, userId: OWNER_ID,
    })
  })

  it('skips acquisition when provider integration is disabled', async () => {
    const conn = createConnection()
    const { em } = createMockEm(conn)
    const result = await runInboundSync(
      {
        em,
        applyDeps: {} as ApplyEventDeps,
        integrationStateService: { isEnabled: jest.fn(async () => false) },
        getAdapter: () => new FakeCalendarProviderAdapter(),
      },
      { connectionId: conn.id, tenantId: TENANT_ID },
    )
    expect(result.outcome).toBe('integration_disabled')
    expect(result.acquired).toBe(false)
  })

  it('records a stable failure reason and fails the progress job when the threshold is reached', async () => {
    const conn = createConnection()
    conn.consecutiveFailures = 100
    const jobId = randomUUID()
    conn.fullResyncProgressJobId = jobId
    const { em } = createMockEm(conn)
    const fake = new FakeCalendarProviderAdapter()
    jest.spyOn(fake, 'listChanges').mockRejectedValueOnce(new Error('provider supplied private detail'))
    const emit = jest.fn()
    const failJob = jest.fn(async () => {})
    const result = await runInboundSync({
      em, getAdapter: () => fake, progressService: { failJob },
      applyDeps: {
        em, commands: { execute: jest.fn() },
        interactions: { findById: jest.fn(), toStoredSyncedFields: (r) => r },
        events: { emit },
        queues: { enqueueReplace: jest.fn(), enqueueOutbound: jest.fn(), enqueueDemote: jest.fn() },
      },
    }, { connectionId: conn.id, tenantId: TENANT_ID })
    expect(result.outcome).toBe('error')
    expect(conn).toMatchObject({ status: 'error', lastError: 'sync_failed', fullResyncProgressJobId: null })
    expect(emit).toHaveBeenCalledWith('calendar_sync.connection.failed', expect.objectContaining({ reason: 'sync_failed' }))
    expect(failJob).toHaveBeenCalledWith(jobId, { errorMessage: 'sync_failed' }, { tenantId: TENANT_ID, organizationId: ORG_ID, userId: OWNER_ID })
  })

  it('routes CalendarAuthError to requires_reauth and marks channel', async () => {
    const conn = createConnection()
    const { em } = createMockEm(conn)
    const fake = new FakeCalendarProviderAdapter()
    jest.spyOn(fake, 'listChanges').mockRejectedValueOnce(new CalendarAuthError('Token revoked'))
    const emitAfterCommit = jest.fn(async () => {})
    const markReauth = jest.fn(async () => ({ emitAfterCommit }))
    const emit = jest.fn(async () => {})

    const result = await runInboundSync(
      {
        em,
        applyDeps: {
          em,
          commands: { execute: jest.fn() },
          interactions: { findById: jest.fn(), toStoredSyncedFields: (r) => r },
          events: { emit },
          queues: { enqueueReplace: jest.fn(), enqueueOutbound: jest.fn(), enqueueDemote: jest.fn() },
        },
        getAdapter: () => fake,
        markChannelRequiresReauth: markReauth,
      },
      { connectionId: conn.id, tenantId: TENANT_ID },
    )
    expect(result.outcome).toBe('requires_reauth')
    expect(conn.status).toBe('requires_reauth')
    expect(markReauth).toHaveBeenCalledTimes(1)
    expect(emitAfterCommit).toHaveBeenCalledTimes(1)
    expect(emit).not.toHaveBeenCalledWith('communication_channels.channel.requires_reauth', expect.any(Object))
  })

  it('backs off on CalendarRateLimitError without incrementing consecutiveFailures', async () => {
    const conn = createConnection()
    const { em } = createMockEm(conn)
    const fake = new FakeCalendarProviderAdapter()
    jest.spyOn(fake, 'listChanges').mockRejectedValueOnce(new CalendarRateLimitError('429', { retryAfter: 30 }))
    const enqueueInbound = jest.fn(async () => {})

    const result = await runInboundSync(
      {
        em,
        applyDeps: {} as ApplyEventDeps,
        getAdapter: () => fake,
        enqueueInbound,
      },
      { connectionId: conn.id, tenantId: TENANT_ID },
    )
    expect(result.outcome).toBe('rate_limited')
    expect(conn.consecutiveFailures).toBe(0)
    expect(enqueueInbound).toHaveBeenCalledWith(
      { connectionId: conn.id, tenantId: TENANT_ID },
      { delayMs: 30_000 },
    )
  })
})

describe('server-side external event redaction', () => {
  function makeExternal(overrides: Partial<CalendarExternalEvent> = {}): CalendarExternalEvent {
    return Object.assign(new CalendarExternalEvent(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connectionId: randomUUID(),
      ownerUserId: OWNER_ID,
      providerKey: 'google_calendar',
      kind: 'meeting',
      isPrivate: false,
      isBusy: true,
      allDay: false,
      startsAt: new Date('2026-12-16T10:00:00.000Z'),
      endsAt: new Date('2026-12-16T11:00:00.000Z'),
      title: 'Confidential Salary Review',
      location: 'Room 4B',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      meetingProvider: 'google_meet',
      attendeeCount: 2,
      htmlLink: 'https://calendar.google.com/event/1',
      updatedAt: new Date('2026-12-15T12:00:00.000Z'),
      ...overrides,
    })
  }

  it('never leaks private event details to non-owners while showing full details to owner', () => {
    const ev = makeExternal({ isPrivate: true })
    const conn = { shareEventDetails: true }

    expect(isExternalEventRedactedForViewer(ev, conn, OTHER_USER_ID)).toBe(true)
    const otherView = serializeExternalEventListItem(ev, conn, OTHER_USER_ID)
    expect(otherView.redacted).toBe(true)
    expect(otherView.kind).toBe('busy')
    expect(otherView.title).toBeUndefined()
    expect(otherView.location).toBeUndefined()
    expect(otherView.meetingUrl).toBeUndefined()
    expect(otherView.isPrivate).toBeUndefined()

    const ownerView = serializeExternalEventListItem(ev, conn, OWNER_ID)
    expect(ownerView.redacted).toBe(false)
    expect(ownerView.title).toBe('Confidential Salary Review')
    expect(ownerView.isPrivate).toBe(true)
  })

  it('redacts non-owner views without a sharing policy', () => {
    expect(serializeExternalEventListItem(makeExternal(), null, OTHER_USER_ID)).toMatchObject({ redacted: true, kind: 'busy' })
  })

  it('redacts non-private events when owner shareEventDetails is false', () => {
    const ev = makeExternal({ isPrivate: false })
    const otherView = serializeExternalEventListItem(ev, { shareEventDetails: false }, OTHER_USER_ID)
    expect(otherView.redacted).toBe(true)
    expect(otherView.kind).toBe('busy')
    expect(otherView.title).toBeUndefined()
  })

  it('exposes kind and times only for focus_time and out_of_office to non-owners', () => {
    const ev = makeExternal({ kind: 'out_of_office', title: 'Doctor appointment' })
    const otherView = serializeExternalEventListItem(ev, { shareEventDetails: true }, OTHER_USER_ID)
    expect(otherView.redacted).toBe(true)
    expect(otherView.kind).toBe('out_of_office')
    expect(otherView.title).toBeUndefined()
  })
})

describe('deactivated calendar owner guards (#13938)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('skips runInboundSync without calling provider and requests lifecycle reconcile when owner is deactivated', async () => {
    const conn = createConnection()
    const { em } = createMockEm(conn, { ownerActive: false })
    const adapter = new FakeCalendarProviderAdapter()
    const listChanges = jest.spyOn(adapter, 'listChanges')

    const result = await runInboundSync(
      {
        em,
        applyDeps: {} as ApplyEventDeps,
        getAdapter: () => adapter,
      },
      { connectionId: conn.id, tenantId: TENANT_ID },
    )

    expect(result).toMatchObject({ acquired: false, outcome: 'not_acquired', eventsApplied: 0 })
    expect(listChanges).not.toHaveBeenCalled()
    expect(enqueueLifecycleReconcile).toHaveBeenCalledWith({
      channelId: conn.channelId,
      tenantId: TENANT_ID,
    })
  })

  it('skips inbound-work without calling provider when owner is deactivated', async () => {
    const conn = createConnection()
    const { em } = createMockEm(conn, { ownerActive: false })
    const adapter = new FakeCalendarProviderAdapter()
    conn.providerKey = adapter.providerKey
    registerCalendarProviderAdapter(adapter)
    const getEvent = jest.spyOn(adapter, 'getEvent')

    await inboundWork(
      {
        id: 'work-deactivated',
        payload: { kind: 'apply', connectionId: conn.id, tenantId: TENANT_ID, externalId: 'ext-1' },
      } as never,
      {
        resolve: ((name: string) => (name === 'em' ? em : undefined)) as <T>(name: string) => T,
      } as never,
    )

    expect(getEvent).not.toHaveBeenCalled()
  })
})
