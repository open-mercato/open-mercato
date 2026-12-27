import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarInteractionStatus,
  CalendarSyncSettings,
} from '../data/entities'
import { applyNormalizedEvent, type ApplyEventDeps } from '../lib/apply-normalized-event'
import { hashAttendeeEmail } from '../lib/content-hash'
import type { NormalizedCalendarEvent } from '../lib/provider/types'
import { promoteExternalEvent, promoteMatchedExternalEvent } from '../lib/promote'
import personChangedHandler from '../subscribers/person-changed'
import promoteWorker from '../workers/promote'

jest.mock('../lib/queues', () => ({
  ...jest.requireActual('../lib/queues'),
  enqueuePromote: jest.fn(async () => {}),
}))

jest.mock('../lib/runtime-deps', () => ({
  ...jest.requireActual('../lib/runtime-deps'),
  createRuntimeApplyDeps: jest.fn(),
}))

import { enqueuePromote } from '../lib/queues'
import { createRuntimeApplyDeps } from '../lib/runtime-deps'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'
const COLLEAGUE_ID = '44444444-4444-4444-8444-444444444444'
const PERSON_ID = '55555555-5555-4555-8555-555555555555'

function createMockHarness(options: { autoCreateEnabled?: boolean } = {}) {
  let clock = new Date('2026-12-15T12:00:00.000Z')
  const store = {
    connections: [] as CalendarConnection[],
    links: [] as CalendarEventLink[],
    externals: [] as CalendarExternalEvent[],
    statuses: [] as CalendarInteractionStatus[],
    settings: options.autoCreateEnabled
      ? [
          Object.assign(new CalendarSyncSettings(), {
            id: randomUUID(),
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            autoCreateEnabled: true,
            autoCreateExcludedDomains: [],
            autoCreateMaxAttendees: 10,
          }),
        ]
      : ([] as CalendarSyncSettings[]),
    interactions: new Map<string, Record<string, unknown>>(),
  }

  const executedCommands: Array<{ commandId: string; input: Record<string, unknown> }> = []
  const matchedEmails = new Map<string, string>()

  function matchesWhere(obj: Record<string, unknown>, where: Record<string, unknown>): boolean {
    for (const [key, val] of Object.entries(where)) {
      if (val === undefined) continue
      const actual =
        key === 'connection' && obj.connection && typeof obj.connection === 'object'
          ? (obj.connection as { id: string }).id
          : key === 'link' && obj.link && typeof obj.link === 'object'
            ? (obj.link as { id: string }).id
            : obj[key]
      if (val === null) {
        if (actual != null) return false
      } else if (typeof val === 'object' && val !== null && !Array.isArray(val) && !(val instanceof Date)) {
        const ops = val as Record<string, unknown>
        if ('$ne' in ops && actual === ops.$ne) return false
        if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(actual)) return false
        if ('$nin' in ops && Array.isArray(ops.$nin) && ops.$nin.includes(actual)) return false
      } else if (actual !== val) {
        return false
      }
    }
    return true
  }

  function listFor(entity: unknown): unknown[] {
    if (entity === CalendarConnection) return store.connections
    if (entity === CalendarEventLink) return store.links
    if (entity === CalendarExternalEvent) return store.externals
    if (entity === CalendarInteractionStatus) return store.statuses
    if (entity === CalendarSyncSettings) return store.settings
    return []
  }

  const em = {
    fork: jest.fn(),
    transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
      listFor(entity).filter((row) => matchesWhere(row as Record<string, unknown>, where)),
    ),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) =>
      listFor(entity).find((row) => matchesWhere(row as Record<string, unknown>, where)) ?? null,
    ),
    create: jest.fn((entity: new () => Record<string, unknown>, data: Record<string, unknown>) =>
      Object.assign(new entity(), { id: randomUUID(), createdAt: new Date(clock), updatedAt: new Date(clock), ...data }),
    ),
    persist: jest.fn((obj: unknown) => {
      if (obj instanceof CalendarConnection && !store.connections.includes(obj)) store.connections.push(obj)
      if (obj instanceof CalendarEventLink && !store.links.includes(obj)) store.links.push(obj)
      if (obj instanceof CalendarExternalEvent && !store.externals.includes(obj)) store.externals.push(obj)
      if (obj instanceof CalendarInteractionStatus && !store.statuses.includes(obj)) store.statuses.push(obj)
    }),
    getReference: jest.fn((entity: unknown, id: string) => {
      if (entity === CalendarConnection) {
        return store.connections.find((c) => c.id === id) ?? Object.assign(new CalendarConnection(), { id })
      }
      return { id }
    }),
    flush: jest.fn(async () => {}),
    getConnection: jest.fn(() => ({ execute: jest.fn(async () => []) })),
  }
  em.fork.mockReturnValue(em)

  const autoCreatePeople = jest.fn(async () => [randomUUID()])
  const matchPeopleByEmails = jest.fn(async ({ emails }: { emails: string[] }) => {
    const out = new Map<string, string>()
    for (const email of emails) {
      const id = matchedEmails.get(email.toLowerCase())
      if (id) out.set(email.toLowerCase(), id)
    }
    return out
  })

  const deps: ApplyEventDeps = {
    em: em as unknown as EntityManager,
    now: () => clock,
    personMatcher: { matchPeopleByEmails },
    autoCreatePeople,
    interactions: {
      findById: jest.fn(async ({ interactionId }) => {
        const row = store.interactions.get(interactionId)
        return (row ?? null) as never
      }),
      resolvePersonLabels: jest.fn(async ({ personIds }) =>
        Object.fromEntries(personIds.map((id) => [id, `Person ${id.slice(0, 6)}`])),
      ),
      toStoredSyncedFields: (input) => ({
        title: input.title ?? null,
        body: input.body ?? null,
        scheduledAt: input.scheduledAt ?? null,
        durationMinutes: input.durationMinutes ?? null,
      }),
    },
    commands: {
      execute: jest.fn(async (commandId, input, opts) => {
        executedCommands.push({ commandId, input })
        await opts.beforeTransactionalWrite(em as unknown as EntityManager)
        const id = String(input.id ?? randomUUID())
        if (commandId === 'customers.interactions.create') {
          clock = new Date(clock.getTime() + 1000)
          store.interactions.set(id, { ...input, id, updatedAt: new Date(clock), deletedAt: null })
          return { interactionId: id }
        }
        if (commandId === 'customers.interactions.update') {
          const cur = store.interactions.get(id)
          if (cur) {
            clock = new Date(clock.getTime() + 1000)
            store.interactions.set(id, { ...cur, ...input, updatedAt: new Date(clock) })
          }
          return { interactionId: id }
        }
        return { id }
      }),
    },
    events: { emit: jest.fn(async () => {}) },
    queues: {
      enqueueReplace: jest.fn(async () => {}),
      enqueueOutbound: jest.fn(async () => {}),
      enqueueDemote: jest.fn(async () => {}),
    },
  }

  function addConnection(userId: string, shareEventDetails: boolean): CalendarConnection {
    const conn = Object.assign(new CalendarConnection(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'google_calendar',
      channelId: randomUUID(),
      userId,
      externalCalendarId: `${userId}@example.com`,
      status: 'active',
      importInteractionType: 'meeting',
      shareEventDetails,
    })
    store.connections.push(conn)
    return conn
  }

  function addExternalFixture(conn: CalendarConnection, overrides: { icalUid?: string; isPrivate?: boolean; title?: string; email?: string } = {}) {
    const email = overrides.email ?? 'attendee@external.test'
    const link = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      providerKey: conn.providerKey,
      placement: 'external',
      isPrimary: false,
      icalUid: overrides.icalUid ?? `uid-${randomUUID()}`,
      instanceKey: '',
      origin: 'provider',
      state: 'linked',
      isPrivate: overrides.isPrivate ?? false,
      attendeeEmailHashes: [hashAttendeeEmail(email)],
    })
    const ext = Object.assign(new CalendarExternalEvent(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      link,
      connectionId: conn.id,
      ownerUserId: conn.userId,
      providerKey: conn.providerKey,
      kind: 'meeting',
      isPrivate: overrides.isPrivate ?? false,
      isBusy: true,
      allDay: false,
      startsAt: new Date('2026-12-16T10:00:00.000Z'),
      endsAt: new Date('2026-12-16T11:00:00.000Z'),
      title: overrides.title ?? 'Confidential Board Meeting',
      attendees: [{ email, name: 'External Attendee', status: 'accepted', isOrganizer: false, isResource: false }],
    })
    store.links.push(link)
    store.externals.push(ext)
    return { link, ext }
  }

  return {
    store,
    em,
    deps,
    executedCommands,
    matchedEmails,
    matchPeopleByEmails,
    autoCreatePeople,
    addConnection,
    addExternalFixture,
  }
}

function makeNormalizedEvent(overrides: Partial<NormalizedCalendarEvent> = {}): NormalizedCalendarEvent {
  return {
    externalId: 'evt-hidden-1',
    icalUid: 'uid-hidden-1@example.com',
    seriesExternalId: null,
    instanceKey: '',
    isSeriesMaster: false,
    title: 'Confidential Strategy Sync',
    description: { format: 'text', value: 'Secret notes' },
    start: '2026-12-16T10:00:00.000Z',
    end: '2026-12-16T11:00:00.000Z',
    allDay: false,
    timezone: 'UTC',
    location: 'Room 42',
    conference: null,
    recurrence: null,
    organizer: { email: 'owner@acme.com', name: 'Owner', self: true },
    attendees: [
      { email: 'owner@acme.com', name: 'Owner', status: 'accepted', organizer: true, self: true, resource: false },
      { email: 'client@customer.com', name: 'Client', status: 'accepted', organizer: false, self: false, resource: false },
    ],
    status: 'confirmed',
    kind: 'default',
    isPrivate: false,
    isBusy: true,
    htmlLink: 'https://calendar.example.com/e/evt-hidden-1',
    updatedAt: '2026-12-15T11:00:00.000Z',
    version: 'v1',
    crmInteractionId: null,
    ...overrides,
  }
}

beforeEach(() => jest.clearAllMocks())

describe('issue #13879 — shareEventDetails fail-closed auto-promotion guards', () => {
  describe('person-changed subscriber', () => {
    it('filters external links by connection share_event_details = true and non-paused status in SQL', async () => {
      const execute = jest.fn(async () => [])
      const em = { fork: () => ({ getConnection: () => ({ execute }) }) }

      await personChangedHandler(
        { entityId: PERSON_ID, tenantId: TENANT_ID, organizationId: ORG_ID, primaryEmail: 'client@customer.com' },
        { eventName: 'customers.person.created', resolve: <T,>(k: string) => (k === 'em' ? em : undefined) as T },
      )

      expect(execute).toHaveBeenCalledTimes(1)
      const [sql] = execute.mock.calls[0]
      expect(sql).toContain('inner join calendar_sync_connections c')
      expect(sql).toContain('c.tenant_id = l.tenant_id')
      expect(sql).toContain('c.organization_id = l.organization_id')
      expect(sql).toContain('c.deleted_at is null')
      expect(sql).toContain("l.placement <> 'external' or (c.share_event_details = true and c.status <> 'paused')")
      expect(enqueuePromote).not.toHaveBeenCalled()
    })

    it('still enqueues promote for already-promoted primary interactions so new contacts link', async () => {
      const execute = jest.fn(async () => [
        {
          id: 'link-interaction',
          ical_uid: 'uid-existing',
          instance_key: '',
          placement: 'interaction',
          is_primary: true,
          managed_person_ids: [],
        },
      ])
      const em = { fork: () => ({ getConnection: () => ({ execute }) }) }

      await personChangedHandler(
        { entityId: PERSON_ID, tenantId: TENANT_ID, organizationId: ORG_ID, primaryEmail: 'client@customer.com' },
        { eventName: 'customers.person.created', resolve: <T,>(k: string) => (k === 'em' ? em : undefined) as T },
      )

      expect(enqueuePromote).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        meetingKey: 'uid-existing:',
        entityId: PERSON_ID,
        trigger: 'person_created',
      })
    })
  })

  describe('promote worker', () => {
    it('does not auto-promote an external event when shareEventDetails is false', async () => {
      const h = createMockHarness()
      const conn = h.addConnection(OWNER_ID, false)
      const { link } = h.addExternalFixture(conn, { icalUid: 'uid-hidden' })
      h.matchedEmails.set('attendee@external.test', PERSON_ID)
      jest.mocked(createRuntimeApplyDeps).mockReturnValue(h.deps)

      await promoteWorker(
        { payload: { tenantId: TENANT_ID, organizationId: ORG_ID, meetingKey: 'uid-hidden:', entityId: PERSON_ID, trigger: 'person_created' } } as never,
        { resolve: (k: string) => (k === 'em' ? h.em : undefined) } as never,
      )

      expect(h.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')
      expect(link.interactionId).toBeUndefined()
    })

    it('fails closed when shareEventDetails is undefined on the connection object', async () => {
      const h = createMockHarness()
      const conn = h.addConnection(OWNER_ID, true)
      ;(conn as unknown as { shareEventDetails?: boolean }).shareEventDetails = undefined
      const { link } = h.addExternalFixture(conn, { icalUid: 'uid-undef' })
      jest.mocked(createRuntimeApplyDeps).mockReturnValue(h.deps)

      await promoteWorker(
        { payload: { tenantId: TENANT_ID, organizationId: ORG_ID, meetingKey: 'uid-undef:', entityId: PERSON_ID, trigger: 'person_created' } } as never,
        { resolve: (k: string) => (k === 'em' ? h.em : undefined) } as never,
      )

      expect(h.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')
    })

    it('promotes only the sharing-enabled sibling and leaves the hidden sibling external', async () => {
      const h = createMockHarness()
      const hiddenConn = h.addConnection(OWNER_ID, false)
      const sharedConn = h.addConnection(COLLEAGUE_ID, true)
      const { link: hiddenLink, ext: hiddenExt } = h.addExternalFixture(hiddenConn, { icalUid: 'uid-mixed', title: 'Owner Hidden Title' })
      const { link: sharedLink } = h.addExternalFixture(sharedConn, { icalUid: 'uid-mixed', title: 'Colleague Shared Title' })
      h.matchedEmails.set('attendee@external.test', PERSON_ID)
      jest.mocked(createRuntimeApplyDeps).mockReturnValue(h.deps)

      await promoteWorker(
        { payload: { tenantId: TENANT_ID, organizationId: ORG_ID, meetingKey: 'uid-mixed:', entityId: PERSON_ID, trigger: 'person_created' } } as never,
        { resolve: (k: string) => (k === 'em' ? h.em : undefined) } as never,
      )

      expect(h.executedCommands).toHaveLength(1)
      expect(h.executedCommands[0].commandId).toBe('customers.interactions.create')
      expect(h.executedCommands[0].input.title).toBe('Colleague Shared Title')
      expect(h.executedCommands[0].input.ownerUserId).toBe(COLLEAGUE_ID)
      expect(sharedLink.placement).toBe('interaction')
      expect(hiddenLink.placement).toBe('external')
      expect(hiddenExt.deletedAt).toBeUndefined()
    })
  })

  describe('applyNormalizedEvent (newly synced events)', () => {
    it('keeps newly synced events external when shareEventDetails is false even with matching CRM person and autoCreateEnabled', async () => {
      const h = createMockHarness({ autoCreateEnabled: true })
      const conn = h.addConnection(OWNER_ID, false)
      h.matchedEmails.set('client@customer.com', PERSON_ID)

      const outcome = await applyNormalizedEvent(h.deps, {
        connection: conn,
        rawEvent: makeNormalizedEvent(),
        runMode: 'incremental',
      })

      expect(outcome.action).toBe('external_upserted')
      expect(outcome.interactionId).toBeNull()
      expect(h.executedCommands).toHaveLength(0)
      expect(h.matchPeopleByEmails).not.toHaveBeenCalled()
      expect(h.autoCreatePeople).not.toHaveBeenCalled()
      expect(h.store.links[0].placement).toBe('external')
      expect(h.store.externals).toHaveLength(1)
    })

    it('still auto-promotes newly synced non-private events when shareEventDetails is true (control)', async () => {
      const h = createMockHarness()
      const conn = h.addConnection(OWNER_ID, true)
      h.matchedEmails.set('client@customer.com', PERSON_ID)

      const outcome = await applyNormalizedEvent(h.deps, {
        connection: conn,
        rawEvent: makeNormalizedEvent(),
        runMode: 'incremental',
      })

      expect(outcome.action).toBe('created_interaction')
      expect(outcome.interactionId).toBeTruthy()
      expect(h.executedCommands).toHaveLength(1)
      expect(h.executedCommands[0].commandId).toBe('customers.interactions.create')
    })

    it('keeps private events external even when shareEventDetails is true (control)', async () => {
      const h = createMockHarness()
      const conn = h.addConnection(OWNER_ID, true)
      h.matchedEmails.set('client@customer.com', PERSON_ID)

      const outcome = await applyNormalizedEvent(h.deps, {
        connection: conn,
        rawEvent: makeNormalizedEvent({ isPrivate: true }),
        runMode: 'incremental',
      })

      expect(outcome.action).toBe('external_upserted')
      expect(h.executedCommands).toHaveLength(0)
    })

    it('does not attach or overwrite a shared interaction when an organizer syncs with shareEventDetails = false', async () => {
      const h = createMockHarness()
      const colleagueConn = h.addConnection(COLLEAGUE_ID, true)
      const ownerConn = h.addConnection(OWNER_ID, false)
      h.matchedEmails.set('client@customer.com', PERSON_ID)

      // Colleague (sharing on) creates the interaction as attendee
      const colleagueOutcome = await applyNormalizedEvent(h.deps, {
        connection: colleagueConn,
        rawEvent: makeNormalizedEvent({
          externalId: 'colleague-evt',
          title: 'Colleague Title',
          organizer: { email: 'owner@acme.com', name: 'Owner', self: false },
          attendees: [
            { email: 'owner@acme.com', name: 'Owner', status: 'accepted', organizer: true, self: false, resource: false },
            { email: 'colleague@acme.com', name: 'Colleague', status: 'accepted', organizer: false, self: true, resource: false },
            { email: 'client@customer.com', name: 'Client', status: 'accepted', organizer: false, self: false, resource: false },
          ],
        }),
        runMode: 'incremental',
      })
      expect(colleagueOutcome.action).toBe('created_interaction')

      // Owner (sharing off) syncs the same meeting as organizer with private details
      const ownerOutcome = await applyNormalizedEvent(h.deps, {
        connection: ownerConn,
        rawEvent: makeNormalizedEvent({
          externalId: 'owner-evt',
          title: 'Owner Secret Notes Title',
        }),
        runMode: 'incremental',
      })

      expect(ownerOutcome.action).toBe('external_upserted')
      expect(ownerOutcome.interactionId).toBeNull()
      const interaction = h.store.interactions.get(colleagueOutcome.interactionId!)
      expect(interaction?.title).toBe('Colleague Title')
    })

    it('does not silently promote an existing hidden external sibling when a sharing colleague creates an interaction', async () => {
      const h = createMockHarness()
      const ownerConn = h.addConnection(OWNER_ID, false)
      const colleagueConn = h.addConnection(COLLEAGUE_ID, true)
      h.matchedEmails.set('client@customer.com', PERSON_ID)

      // Owner syncs first (sharing off -> stays external)
      const ownerOutcome = await applyNormalizedEvent(h.deps, {
        connection: ownerConn,
        rawEvent: makeNormalizedEvent({ externalId: 'owner-evt', title: 'Owner Hidden' }),
        runMode: 'incremental',
      })
      expect(ownerOutcome.action).toBe('external_upserted')
      const ownerLink = h.store.links.find((l) => l.id === ownerOutcome.linkId)!
      const ownerExt = h.store.externals[0]

      // Colleague syncs same meeting (sharing on -> creates interaction)
      const colleagueOutcome = await applyNormalizedEvent(h.deps, {
        connection: colleagueConn,
        rawEvent: makeNormalizedEvent({ externalId: 'colleague-evt', title: 'Colleague Shared' }),
        runMode: 'incremental',
      })
      expect(colleagueOutcome.action).toBe('created_interaction')

      // Owner's hidden external link/event must remain untouched
      expect(ownerLink.placement).toBe('external')
      expect(ownerLink.interactionId).toBeUndefined()
      expect(ownerExt.deletedAt).toBeUndefined()
    })
  })

  describe('promote helper defense-in-depth', () => {
    it('no-ops promoteMatchedExternalEvent when shareEventDetails is false', async () => {
      const h = createMockHarness()
      const conn = h.addConnection(OWNER_ID, false)
      const { link, ext } = h.addExternalFixture(conn)

      await promoteMatchedExternalEvent(h.deps, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        externalEvent: ext,
        link,
        connection: conn,
        personIds: [PERSON_ID],
        trigger: 'person_created',
      })

      expect(h.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')
    })

    it('aborts promoteMatchedExternalEvent if shareEventDetails turned false concurrently in DB before reservation', async () => {
      const h = createMockHarness()
      const staleConn = Object.assign(new CalendarConnection(), {
        id: randomUUID(),
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        providerKey: 'google_calendar',
        channelId: randomUUID(),
        userId: OWNER_ID,
        externalCalendarId: 'owner@example.com',
        status: 'active',
        importInteractionType: 'meeting',
        shareEventDetails: true,
      })
      const freshConn = Object.assign(new CalendarConnection(), { ...staleConn, shareEventDetails: false })
      const { link, ext } = h.addExternalFixture(freshConn)

      // Pass staleConn (shareEventDetails: true), while DB link.connection has shareEventDetails: false
      await promoteMatchedExternalEvent(h.deps, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        externalEvent: ext,
        link,
        connection: staleConn,
        personIds: [PERSON_ID],
        trigger: 'person_created',
      })

      expect(h.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')
    })

    it('blocks non-owner and automatic triggers in promoteExternalEvent when shareEventDetails is false, while preserving explicit owner promotion', async () => {
      const h = createMockHarness()
      const conn = h.addConnection(OWNER_ID, false)
      const { link, ext } = h.addExternalFixture(conn)

      await expect(
        promoteExternalEvent(h.deps, {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          externalEvent: ext,
          link,
          connection: conn,
          personIds: [PERSON_ID],
          trigger: 'person_created',
          actorUserId: OWNER_ID,
        }),
      ).rejects.toThrow('Cannot auto-promote hidden or private calendar event')

      await expect(
        promoteExternalEvent(h.deps, {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          externalEvent: ext,
          link,
          connection: conn,
          personIds: [PERSON_ID],
          trigger: 'manual',
          actorUserId: COLLEAGUE_ID,
        }),
      ).rejects.toThrow('Only the calendar owner can promote a hidden or private calendar event')

      expect(h.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')

      // Explicit owner manual promotion MUST remain allowed
      const ownerResult = await promoteExternalEvent(h.deps, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        externalEvent: ext,
        link,
        connection: conn,
        personIds: [PERSON_ID],
        trigger: 'manual',
        actorUserId: OWNER_ID,
      })

      expect(ownerResult.created).toBe(true)
      expect(h.executedCommands).toHaveLength(1)
      expect(link.placement).toBe('interaction')
    })
  })
})
