import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarInteractionStatus,
  CalendarSyncSettings,
} from '../data/entities'
import { applyNormalizedEvent, type ApplyEventDeps } from '../lib/apply-normalized-event'
import { hashAttendeeEmail } from '../lib/content-hash'
import { handleInteractionRestored } from '../lib/demotion'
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
import { createRuntimeApplyDeps, createRuntimeCommandRunner } from '../lib/runtime-deps'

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
      if (key === '$or' && Array.isArray(val)) {
        if (!val.some((branch) => matchesWhere(obj, branch as Record<string, unknown>))) {
          return false
        }
        continue
      }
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
        return store.connections.find((connection) => connection.id === id) ?? Object.assign(new CalendarConnection(), { id })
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

  function addExternalFixture(
    conn: CalendarConnection,
    overrides: { icalUid?: string; isPrivate?: boolean; title?: string; email?: string; isOrganizer?: boolean } = {},
  ) {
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
      isOrganizer: overrides.isOrganizer ?? false,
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
        { eventName: 'customers.person.created', resolve: <T,>(key: string) => (key === 'em' ? em : undefined) as T },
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
        { eventName: 'customers.person.created', resolve: <T,>(key: string) => (key === 'em' ? em : undefined) as T },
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
      const harness = createMockHarness()
      const conn = harness.addConnection(OWNER_ID, false)
      const { link } = harness.addExternalFixture(conn, { icalUid: 'uid-hidden' })
      harness.matchedEmails.set('attendee@external.test', PERSON_ID)
      jest.mocked(createRuntimeApplyDeps).mockReturnValue(harness.deps)

      await promoteWorker(
        { payload: { tenantId: TENANT_ID, organizationId: ORG_ID, meetingKey: 'uid-hidden:', entityId: PERSON_ID, trigger: 'person_created' } } as never,
        { resolve: (key: string) => (key === 'em' ? harness.em : undefined) } as never,
      )

      expect(harness.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')
      expect(link.interactionId).toBeUndefined()
    })

    it('fails closed when shareEventDetails is undefined on the connection object', async () => {
      const harness = createMockHarness()
      const conn = harness.addConnection(OWNER_ID, true)
      ;(conn as unknown as { shareEventDetails?: boolean }).shareEventDetails = undefined
      const { link } = harness.addExternalFixture(conn, { icalUid: 'uid-undef' })
      jest.mocked(createRuntimeApplyDeps).mockReturnValue(harness.deps)

      await promoteWorker(
        { payload: { tenantId: TENANT_ID, organizationId: ORG_ID, meetingKey: 'uid-undef:', entityId: PERSON_ID, trigger: 'person_created' } } as never,
        { resolve: (key: string) => (key === 'em' ? harness.em : undefined) } as never,
      )

      expect(harness.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')
    })

    it('promotes only the sharing-enabled sibling and leaves the hidden sibling external', async () => {
      const harness = createMockHarness()
      const hiddenConn = harness.addConnection(OWNER_ID, false)
      const sharedConn = harness.addConnection(COLLEAGUE_ID, true)
      const { link: hiddenLink, ext: hiddenExt } = harness.addExternalFixture(hiddenConn, { icalUid: 'uid-mixed', title: 'Owner Hidden Title' })
      const { link: sharedLink } = harness.addExternalFixture(sharedConn, { icalUid: 'uid-mixed', title: 'Colleague Shared Title' })
      harness.matchedEmails.set('attendee@external.test', PERSON_ID)
      jest.mocked(createRuntimeApplyDeps).mockReturnValue(harness.deps)

      await promoteWorker(
        { payload: { tenantId: TENANT_ID, organizationId: ORG_ID, meetingKey: 'uid-mixed:', entityId: PERSON_ID, trigger: 'person_created' } } as never,
        { resolve: (key: string) => (key === 'em' ? harness.em : undefined) } as never,
      )

      expect(harness.executedCommands).toHaveLength(1)
      expect(harness.executedCommands[0].commandId).toBe('customers.interactions.create')
      expect(harness.executedCommands[0].input.title).toBe('Colleague Shared Title')
      expect(harness.executedCommands[0].input.ownerUserId).toBe(COLLEAGUE_ID)
      expect(sharedLink.placement).toBe('interaction')
      expect(hiddenLink.placement).toBe('external')
      expect(hiddenExt.deletedAt).toBeUndefined()
    })
  })

  describe('applyNormalizedEvent (newly synced events)', () => {
    it('keeps newly synced events external when shareEventDetails is false even with matching CRM person and autoCreateEnabled', async () => {
      const harness = createMockHarness({ autoCreateEnabled: true })
      const conn = harness.addConnection(OWNER_ID, false)
      harness.matchedEmails.set('client@customer.com', PERSON_ID)

      const outcome = await applyNormalizedEvent(harness.deps, {
        connection: conn,
        rawEvent: makeNormalizedEvent(),
        runMode: 'incremental',
      })

      expect(outcome.action).toBe('external_upserted')
      expect(outcome.interactionId).toBeNull()
      expect(harness.executedCommands).toHaveLength(0)
      expect(harness.matchPeopleByEmails).not.toHaveBeenCalled()
      expect(harness.autoCreatePeople).not.toHaveBeenCalled()
      expect(harness.store.links[0].placement).toBe('external')
      expect(harness.store.externals).toHaveLength(1)
    })

    it('re-checks live DB shareEventDetails during an in-flight sync when in-memory snapshot is stale', async () => {
      const harness = createMockHarness({ autoCreateEnabled: true })
      const liveConn = harness.addConnection(OWNER_ID, false)
      const staleSnapshot = Object.assign(new CalendarConnection(), { ...liveConn, shareEventDetails: true })
      harness.matchedEmails.set('client@customer.com', PERSON_ID)

      const outcome = await applyNormalizedEvent(harness.deps, {
        connection: staleSnapshot,
        rawEvent: makeNormalizedEvent(),
        runMode: 'incremental',
      })

      expect(outcome.action).toBe('external_upserted')
      expect(outcome.interactionId).toBeNull()
      expect(harness.executedCommands).toHaveLength(0)
      expect(harness.autoCreatePeople).not.toHaveBeenCalled()
    })

    it('still auto-promotes newly synced non-private events when shareEventDetails is true (control)', async () => {
      const harness = createMockHarness()
      const conn = harness.addConnection(OWNER_ID, true)
      harness.matchedEmails.set('client@customer.com', PERSON_ID)

      const outcome = await applyNormalizedEvent(harness.deps, {
        connection: conn,
        rawEvent: makeNormalizedEvent(),
        runMode: 'incremental',
      })

      expect(outcome.action).toBe('created_interaction')
      expect(outcome.interactionId).toBeTruthy()
      expect(harness.executedCommands).toHaveLength(1)
      expect(harness.executedCommands[0].commandId).toBe('customers.interactions.create')
    })

    it('keeps private events external even when shareEventDetails is true (control)', async () => {
      const harness = createMockHarness()
      const conn = harness.addConnection(OWNER_ID, true)
      harness.matchedEmails.set('client@customer.com', PERSON_ID)

      const outcome = await applyNormalizedEvent(harness.deps, {
        connection: conn,
        rawEvent: makeNormalizedEvent({ isPrivate: true }),
        runMode: 'incremental',
      })

      expect(outcome.action).toBe('external_upserted')
      expect(harness.executedCommands).toHaveLength(0)
    })

    it('does not attach a private event to a colleague shared interaction when colleague synced first', async () => {
      const harness = createMockHarness()
      const colleagueConn = harness.addConnection(COLLEAGUE_ID, true)
      const ownerConn = harness.addConnection(OWNER_ID, true)
      harness.matchedEmails.set('client@customer.com', PERSON_ID)

      const colleagueOutcome = await applyNormalizedEvent(harness.deps, {
        connection: colleagueConn,
        rawEvent: makeNormalizedEvent({
          externalId: 'colleague-evt',
          title: 'Colleague Shared',
          organizer: { email: 'colleague@acme.com', name: 'Colleague', self: true },
        }),
        runMode: 'incremental',
      })
      expect(colleagueOutcome.action).toBe('created_interaction')

      const privateOwnerOutcome = await applyNormalizedEvent(harness.deps, {
        connection: ownerConn,
        rawEvent: makeNormalizedEvent({
          externalId: 'owner-private-evt',
          title: 'Owner Private Copy',
          isPrivate: true,
        }),
        runMode: 'incremental',
      })

      expect(privateOwnerOutcome.action).toBe('external_upserted')
      expect(privateOwnerOutcome.interactionId).toBeNull()
      const ownerLink = harness.store.links.find((entry) => entry.id === privateOwnerOutcome.linkId)
      expect(ownerLink?.placement).toBe('external')
      expect(harness.executedCommands).toHaveLength(1)
    })

    it('does not attach or overwrite a shared interaction when an organizer syncs with shareEventDetails = false', async () => {
      const harness = createMockHarness()
      const colleagueConn = harness.addConnection(COLLEAGUE_ID, true)
      const ownerConn = harness.addConnection(OWNER_ID, false)
      harness.matchedEmails.set('client@customer.com', PERSON_ID)

      const colleagueOutcome = await applyNormalizedEvent(harness.deps, {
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

      const ownerOutcome = await applyNormalizedEvent(harness.deps, {
        connection: ownerConn,
        rawEvent: makeNormalizedEvent({
          externalId: 'owner-evt',
          title: 'Owner Secret Notes Title',
        }),
        runMode: 'incremental',
      })

      expect(ownerOutcome.action).toBe('external_upserted')
      expect(ownerOutcome.interactionId).toBeNull()
      const interaction = harness.store.interactions.get(colleagueOutcome.interactionId!)
      expect(interaction?.title).toBe('Colleague Title')
    })

    it('does not silently promote an existing hidden external sibling when a sharing colleague creates an interaction', async () => {
      const harness = createMockHarness()
      const ownerConn = harness.addConnection(OWNER_ID, false)
      const colleagueConn = harness.addConnection(COLLEAGUE_ID, true)
      harness.matchedEmails.set('client@customer.com', PERSON_ID)

      const ownerOutcome = await applyNormalizedEvent(harness.deps, {
        connection: ownerConn,
        rawEvent: makeNormalizedEvent({ externalId: 'owner-evt', title: 'Owner Hidden' }),
        runMode: 'incremental',
      })
      expect(ownerOutcome.action).toBe('external_upserted')
      const ownerLink = harness.store.links.find((entry) => entry.id === ownerOutcome.linkId)!
      const ownerExt = harness.store.externals[0]

      const colleagueOutcome = await applyNormalizedEvent(harness.deps, {
        connection: colleagueConn,
        rawEvent: makeNormalizedEvent({ externalId: 'colleague-evt', title: 'Colleague Shared' }),
        runMode: 'incremental',
      })
      expect(colleagueOutcome.action).toBe('created_interaction')

      expect(ownerLink.placement).toBe('external')
      expect(ownerLink.interactionId).toBeUndefined()
      expect(ownerExt.deletedAt).toBeUndefined()
    })
  })

  describe('promote helper defense-in-depth', () => {
    it('no-ops promoteMatchedExternalEvent when shareEventDetails is false', async () => {
      const harness = createMockHarness()
      const conn = harness.addConnection(OWNER_ID, false)
      const { link, ext } = harness.addExternalFixture(conn)

      await promoteMatchedExternalEvent(harness.deps, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        externalEvent: ext,
        link,
        connection: conn,
        personIds: [PERSON_ID],
        trigger: 'person_created',
      })

      expect(harness.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')
    })

    it('aborts promoteMatchedExternalEvent if shareEventDetails turned false concurrently in DB before reservation', async () => {
      const harness = createMockHarness()
      const freshConn = harness.addConnection(OWNER_ID, false)
      const staleConn = Object.assign(new CalendarConnection(), { ...freshConn, shareEventDetails: true })
      const { link, ext } = harness.addExternalFixture(freshConn)

      await promoteMatchedExternalEvent(harness.deps, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        externalEvent: ext,
        link,
        connection: staleConn,
        personIds: [PERSON_ID],
        trigger: 'person_created',
      })

      expect(harness.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')
    })

    it('blocks non-owner (403 details_hidden) and automatic triggers in promoteExternalEvent when shareEventDetails is false, while preserving explicit owner promotion', async () => {
      const harness = createMockHarness()
      const conn = harness.addConnection(OWNER_ID, false)
      const { link, ext } = harness.addExternalFixture(conn)

      await expect(
        promoteExternalEvent(harness.deps, {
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
        promoteExternalEvent(harness.deps, {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          externalEvent: ext,
          link,
          connection: conn,
          personIds: [PERSON_ID],
          trigger: 'manual',
          actorUserId: COLLEAGUE_ID,
        }),
      ).rejects.toMatchObject({
        status: 403,
        body: { code: 'details_hidden' },
      })

      // Also verify concurrent toggle during manual non-owner promote returns CrudHttpError 403
      const staleConn = Object.assign(new CalendarConnection(), { ...conn, shareEventDetails: true })
      await expect(
        promoteExternalEvent(harness.deps, {
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          externalEvent: ext,
          link,
          connection: staleConn,
          personIds: [PERSON_ID],
          trigger: 'manual',
          actorUserId: COLLEAGUE_ID,
        }),
      ).rejects.toBeInstanceOf(CrudHttpError)

      expect(harness.executedCommands).toHaveLength(0)
      expect(link.placement).toBe('external')

      // Explicit owner manual promotion MUST remain allowed
      const ownerResult = await promoteExternalEvent(harness.deps, {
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
      expect(harness.executedCommands).toHaveLength(1)
      expect(link.placement).toBe('interaction')
    })
  })

  describe('interaction restore (demotion.ts)', () => {
    it('does not re-attach a detached link whose connection disabled shareEventDetails before undo-delete', async () => {
      const harness = createMockHarness()
      const hiddenConn = harness.addConnection(OWNER_ID, false)
      const sharedConn = harness.addConnection(COLLEAGUE_ID, true)
      const interactionId = randomUUID()
      harness.store.interactions.set(interactionId, {
        id: interactionId,
        updatedAt: new Date('2026-12-15T12:00:00.000Z'),
        deletedAt: null,
      })

      const { link: hiddenLink, ext: hiddenExt } = harness.addExternalFixture(hiddenConn, {
        icalUid: 'uid-restore',
        isOrganizer: true,
      })
      hiddenLink.detachedFromInteractionId = interactionId
      hiddenLink.statusAtDetach = 'confirmed'

      const { link: sharedLink } = harness.addExternalFixture(sharedConn, {
        icalUid: 'uid-restore',
        isOrganizer: false,
      })
      sharedLink.detachedFromInteractionId = interactionId
      sharedLink.statusAtDetach = 'confirmed'

      const result = await handleInteractionRestored(harness.deps, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        interactionId,
      })

      expect(result.restored).toBe(true)
      expect(result.restoredLinkIds).toEqual([sharedLink.id])
      expect(sharedLink.placement).toBe('interaction')
      expect(sharedLink.isPrimary).toBe(true)
      expect(hiddenLink.placement).toBe('external')
      expect(hiddenLink.interactionId).toBeUndefined()
      expect(hiddenLink.detachedFromInteractionId).toBeNull()
      expect(hiddenExt.deletedAt).toBeUndefined()
    })
  })

  describe('runtime command runner container forwarding', () => {
    it('passes resolver.container to CommandBus.execute when invoked from a queue worker context', async () => {
      const execute = jest.fn(async () => ({ result: { interactionId: 'int-1' } }))
      const realContainer = {
        resolve: jest.fn((key: string) => (key === 'commandBus' ? { execute } : undefined)),
        hasRegistration: jest.fn(() => true),
      }
      const workerContext = {
        resolve: realContainer.resolve,
        container: realContainer,
      }

      const runner = createRuntimeCommandRunner(workerContext)
      await runner.execute('customers.interactions.create', { title: 'Test' }, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })

      expect(execute).toHaveBeenCalledWith(
        'customers.interactions.create',
        expect.objectContaining({
          ctx: expect.objectContaining({ container: realContainer }),
        }),
      )
    })
  })
})
