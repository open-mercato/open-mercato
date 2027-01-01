import { recoverInterruptedOperations } from '../recovery'
import { interactionCreateSchema } from '@open-mercato/core/modules/customers/data/validators'
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarInteractionStatus,
  CalendarSyncSettings,
} from '../../data/entities'
import { applyGoneCopyRule, applyNormalizedEvent, executeInteractionUpdateWithWatermark, type ApplyEventDeps } from '../apply-normalized-event'
import { extractMeetingUrlFromText, stripHtmlPreservingLinks } from '../content-hash'
import {
  demoteInteractionToExternal,
  handleInteractionRestored,
  handleUserDeletedInteraction,
  mergeUidCollision,
} from '../demotion'
import { addSiblingParticipants, isEffectivelyPristine, mergePersonLinks, recoverPendingWriteMarker } from '../interaction-status'
import type { InteractionSnapshotRow } from '../interaction-status'
import type { NormalizedCalendarEvent } from '../provider/types'
import { FakeCalendarProviderAdapter } from '../provider/fake-adapter'
import { runOutboundSync } from '../outbound-runner'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_A = '33333333-3333-4333-8333-333333333333'
const USER_B = '44444444-4444-4444-8444-444444444444'
const PERSON_1 = '55555555-5555-4555-8555-555555555555'

type InMemoryStore = {
  users: Array<{ id: string; tenantId: string; organizationId: string | null; isConfirmed: boolean; deletedAt: Date | null }>
  connections: CalendarConnection[]
  links: CalendarEventLink[]
  externals: CalendarExternalEvent[]
  statuses: CalendarInteractionStatus[]
  settings: CalendarSyncSettings[]
  interactions: Map<string, InteractionSnapshotRow>
}

function matchesFilter(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesFilter(row, sub as Record<string, unknown>))) return false
      continue
    }
    let val = row[key]
    if (key === 'connection' && val && typeof val === 'object' && 'id' in (val as Record<string, unknown>)) {
      val = (val as { id: string }).id
    }
    if (key === 'link' && val && typeof val === 'object' && 'id' in (val as Record<string, unknown>)) {
      val = (val as { id: string }).id
    }
    if (cond === null) {
      if (val !== null && val !== undefined) return false
    } else if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const ops = cond as Record<string, unknown>
      if (ops.$lt instanceof Date && (!(val instanceof Date) || val >= ops.$lt)) return false
      if ('$in' in ops && Array.isArray(ops.$in)) {
        if (!ops.$in.includes(val)) return false
      }
      if ('$nin' in ops && Array.isArray(ops.$nin)) {
        if (ops.$nin.includes(val)) return false
      }
      if ('$ne' in ops) {
        if (val === ops.$ne) return false
      }
    } else if (val !== cond) {
      return false
    }
  }
  return true
}

function createInMemoryHarness(nowDate = new Date('2026-12-15T12:00:00.000Z')) {
  const store: InMemoryStore = {
    users: [],
    connections: [],
    links: [],
    externals: [],
    statuses: [],
    settings: [],
    interactions: new Map(),
  }

  function collectionFor(entity: unknown): unknown[] {
    if (entity === User) return store.users
    if (entity === CalendarConnection) return store.connections
    if (entity === CalendarEventLink) return store.links
    if (entity === CalendarExternalEvent) return store.externals
    if (entity === CalendarInteractionStatus) return store.statuses
    if (entity === CalendarSyncSettings) return store.settings
    return []
  }

  const em = {
    find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
      return collectionFor(entity).filter((r) => matchesFilter(r as Record<string, unknown>, where))
    }),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
      return collectionFor(entity).find((r) => matchesFilter(r as Record<string, unknown>, where)) ?? null
    }),
    create: jest.fn((entity: new () => Record<string, unknown>, data: Record<string, unknown>) => {
      const obj = Object.assign(new entity(), data)
      if (!obj.id) obj.id = randomUUID()
      if (!obj.createdAt) obj.createdAt = new Date(nowDate)
      if (!obj.updatedAt) obj.updatedAt = new Date(nowDate)
      return obj
    }),
    persist: jest.fn((obj: unknown) => {
      if (obj instanceof CalendarConnection && !store.connections.includes(obj)) store.connections.push(obj)
      if (obj instanceof CalendarEventLink && !store.links.includes(obj)) store.links.push(obj)
      if (obj instanceof CalendarExternalEvent && !store.externals.includes(obj)) store.externals.push(obj)
      if (obj instanceof CalendarInteractionStatus && !store.statuses.includes(obj)) store.statuses.push(obj)
      if (obj instanceof CalendarSyncSettings && !store.settings.includes(obj)) store.settings.push(obj)
    }),
    remove: jest.fn((obj: unknown) => {
      const idx = store.statuses.indexOf(obj as CalendarInteractionStatus)
      if (idx >= 0) store.statuses.splice(idx, 1)
    }),
    getReference: jest.fn((entity: unknown, id: string) => {
      if (entity === CalendarConnection) {
        return store.connections.find((c) => c.id === id) ?? Object.assign(new CalendarConnection(), { id })
      }
      return { id }
    }),
    flush: jest.fn(async () => {}),
    fork: jest.fn(),
    transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
  }
  em.fork.mockReturnValue(em)

  let clock = new Date(nowDate)
  const emittedEvents: Array<{ event: string; payload: Record<string, unknown> }> = []
  const executedCommands: Array<{ commandId: string; input: Record<string, unknown> }> = []
  const queuedOutbound: Array<Record<string, unknown>> = []
  const queuedReplace: Array<Record<string, unknown>> = []
  const matchedEmails = new Map<string, string>()

  const toStoredSyncedFields = (row: Record<string, unknown>) => ({
    title: typeof row.title === 'string' ? row.title.trim() : null,
    body: row.body ?? null,
    status: row.status ?? 'planned',
    scheduledAt: row.scheduledAt ? new Date(String(row.scheduledAt)).toISOString() : null,
    durationMinutes: row.durationMinutes ?? null,
    allDay: Boolean(row.allDay),
    location: row.location ?? null,
    meetingUrl: row.meetingUrl ?? null,
    participants: row.participants ?? [],
    linkedEntities: row.linkedEntities ?? [],
  })

  const deps: ApplyEventDeps = {
    em: em as unknown as EntityManager,
    now: () => new Date(clock),
    personMatcher: {
      matchPeopleByEmails: jest.fn(async ({ emails }) => {
        const res = new Map<string, string>()
        for (const e of emails) {
          const hit = matchedEmails.get(e.toLowerCase())
          if (hit) res.set(e.toLowerCase(), hit)
        }
        return res
      }),
    },
    interactions: {
      findById: jest.fn(async ({ interactionId, includeDeleted }) => {
        const row = store.interactions.get(interactionId) ?? null
        if (!row) return null
        if (!includeDeleted && row.deletedAt) return null
        return { ...row }
      }),
      resolvePersonLabels: async ({ personIds }) => Object.fromEntries(personIds.map(id => [id, 'CRM attendee'])),
      toStoredSyncedFields,
    },
    commands: {
      execute: jest.fn(async (commandId, input, opts) => {
        executedCommands.push({ commandId, input })
        if (opts?.beforeTransactionalWrite) {
          await opts.beforeTransactionalWrite(em as unknown as EntityManager)
        }
        const id = String(input.id ?? randomUUID())
        if (commandId === 'customers.interactions.create') {
          store.interactions.set(id, {
            ...(input as Record<string, unknown>),
            id,
            updatedAt: new Date(clock),
            deletedAt: null,
          } as InteractionSnapshotRow)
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
        if (commandId === 'customers.interactions.cancel') {
          const cur = store.interactions.get(id)
          if (cur) {
            clock = new Date(clock.getTime() + 1000)
            store.interactions.set(id, { ...cur, status: 'canceled', updatedAt: new Date(clock) })
          }
          return { interactionId: id }
        }
        if (commandId === 'customers.interactions.delete') {
          const cur = store.interactions.get(id)
          if (cur) {
            clock = new Date(clock.getTime() + 1000)
            store.interactions.set(id, { ...cur, deletedAt: new Date(clock), updatedAt: new Date(clock) })
          }
          return { interactionId: id }
        }
        return { id }
      }),
    },
    events: {
      emit: jest.fn(async (event, payload) => {
        emittedEvents.push({ event, payload })
      }),
    },
    queues: {
      enqueueReplace: jest.fn(async (p) => {
        queuedReplace.push(p)
      }),
      enqueueOutbound: jest.fn(async (p) => {
        queuedOutbound.push(p)
      }),
      enqueueDemote: jest.fn(async () => {}),
    },
  }

  function addConnection(userId: string, id = randomUUID()): CalendarConnection {
    if (!store.users.some((user) => user.id === userId && user.tenantId === TENANT_ID)) {
      store.users.push({
        id: userId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        isConfirmed: true,
        deletedAt: null,
      })
    }
    const conn = Object.assign(new CalendarConnection(), {
      id,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'fake',
      channelId: randomUUID(),
      userId,
      externalCalendarId: `${userId}@example.com`,
      status: 'active',
      importInteractionType: 'meeting',
      shareEventDetails: true,
    })
    store.connections.push(conn)
    return conn
  }

  return {
    store,
    deps,
    em,
    emittedEvents,
    executedCommands,
    queuedOutbound,
    queuedReplace,
    matchedEmails,
    addConnection,
    setClock: (d: Date) => {
      clock = d
    },
  }
}

function makeEvent(overrides: Partial<NormalizedCalendarEvent> & { isOrganizer?: boolean } = {}): NormalizedCalendarEvent {
  const { isOrganizer, ...rest } = overrides
  const orgSelf = isOrganizer ?? true
  return {
    externalId: 'evt-1',
    icalUid: 'uid-1@example.com',
    seriesExternalId: null,
    instanceKey: '',
    isSeriesMaster: false,
    title: 'Discovery Call',
    description: { format: 'html', value: '<p>Discuss roadmap at <a href="https://meet.google.com/abc-defg-hij">Meet</a></p>' },
    start: '2026-12-16T10:00:00.000Z',
    end: '2026-12-16T11:00:00.000Z',
    allDay: false,
    timezone: 'UTC',
    location: 'Online',
    conference: null,
    recurrence: null,
    organizer: { email: 'rep@acme.com', name: 'Rep', self: orgSelf },
    attendees: [
      { email: 'rep@acme.com', name: 'Rep', status: 'accepted', organizer: orgSelf, self: true, resource: false },
      { email: 'client@customer.com', name: 'Client', status: 'accepted', organizer: !orgSelf, self: false, resource: false },
    ],
    status: 'confirmed',
    kind: 'default',
    isPrivate: false,
    isBusy: true,
    htmlLink: 'https://calendar.example.com/e/evt-1',
    updatedAt: '2026-12-15T11:00:00.000Z',
    version: 'v1',
    crmInteractionId: null,
    ...rest,
  }
}

describe('watermark conflict retries', () => {
  it('merges people and participants into the current CRM arrays after a conflict', async () => {
    const { addConnection, store, deps, executedCommands } = createInMemoryHarness()
    const expectedRow = { id: randomUUID(), updatedAt: new Date(1) }
    const crmLink = { id: randomUUID(), type: 'company', label: 'Customer' }
    const crmParticipant = { userId: USER_A, role: 'organizer' }
    const person = { type: 'person' as const, id: PERSON_1, label: 'Attendee' }
    store.interactions.set(expectedRow.id, {
      ...expectedRow, updatedAt: new Date(2), linkedEntities: [crmLink], participants: [crmParticipant],
    })
    await executeInteractionUpdateWithWatermark(deps, {
      connection: addConnection(USER_B), interactionId: expectedRow.id, expectedRow,
      updatePatch: current => ({
        ...mergePersonLinks(current, [person]).patch,
        ...addSiblingParticipants(current, [USER_B]),
      }),
    })
    expect(executedCommands).toHaveLength(2)
    expect(store.interactions.get(expectedRow.id)).toMatchObject({
      linkedEntities: [crmLink, person], participants: [crmParticipant, { userId: USER_B }],
    })
  })

  it('skips the retry when the concurrent edit already linked the person', async () => {
    const { addConnection, store, deps, executedCommands } = createInMemoryHarness()
    const expectedRow = { id: randomUUID(), updatedAt: new Date(1) }
    const person = { type: 'person' as const, id: PERSON_1, label: 'Attendee' }
    store.interactions.set(expectedRow.id, { ...expectedRow, updatedAt: new Date(2), linkedEntities: [person] })
    await executeInteractionUpdateWithWatermark(deps, {
      connection: addConnection(USER_A), interactionId: expectedRow.id, expectedRow,
      updatePatch: current => mergePersonLinks(current, [person]).patch,
    })
    expect(executedCommands).toHaveLength(1)
    expect(store.interactions.get(expectedRow.id)?.updatedAt).toEqual(new Date(2))
  })
})

describe('content-hash utilities', () => {
  it('strips HTML tags while preserving anchor URLs and extracts known meeting URLs', () => {
    const clean = stripHtmlPreservingLinks('<p>Join <a href="https://meet.google.com/abc-defg-hij">here</a></p><script>alert(1)</script>')
    expect(clean).toContain('here [https://meet.google.com/abc-defg-hij]')
    expect(clean).not.toContain('alert')
    expect(stripHtmlPreservingLinks('<p>R&amp;D<br>Room&nbsp;1<style>hidden')).toBe('R&D\nRoom 1')
    expect(stripHtmlPreservingLinks('A &amp; B &lt; 4')).toBe('A & B < 4')
    expect(stripHtmlPreservingLinks('<script>unclosed')).toBeNull()
    const found = extractMeetingUrlFromText(null, clean)
    expect(found).toEqual({ url: 'https://meet.google.com/abc-defg-hij', provider: 'google_meet' })
  })
})

describe('applyNormalizedEvent — placement & shared meetings', () => {
  it('updates primary guests before recording the version, then replays and pushes the reconciled list', async () => {
    const { addConnection, store, deps, matchedEmails } = createInMemoryHarness()
    const connection = addConnection(USER_A)
    matchedEmails.set('client@customer.com', PERSON_1)
    const apply = (rawEvent: NormalizedCalendarEvent) => applyNormalizedEvent(deps, { connection, rawEvent, runMode: 'incremental' })
    const first = makeEvent()
    const guest = { ...first.attendees[1], email: 'old@example.org', name: 'Old' }
    const created = await apply({ ...first, attendees: [...first.attendees, guest] })
    const link = store.links.find((candidate) => candidate.id === created.linkId)!
    const interaction = store.interactions.get(created.interactionId!)!
    const colleague = { userId: USER_B, email: 'staff@example.org', role: 'attendee', rsvpStatus: 'declined' }
    const local = { email: 'local@example.org', name: 'Local', status: 'accepted' }
    interaction.participants!.push(colleague, local)
    const updated = makeEvent({
      version: 'v2',
      updatedAt: '2026-12-15T13:00:00.000Z',
      attendees: [
        first.attendees[0],
        { ...first.attendees[1], status: 'tentative' },
        { ...guest, email: 'new@example.org', name: 'New' },
        { ...guest, email: 'NEW@example.org' },
        { ...guest, email: 'staff@example.org' },
        { ...guest, resource: true, email: 'room@example.org' },
      ],
    })
    jest.mocked(deps.commands.execute).mockRejectedValueOnce(new Error('[internal] update failed'))
    await expect(apply(updated)).rejects.toThrow('update failed')
    expect(link.externalVersion).toBe('v1')
    expect((await apply(updated)).action).toBe('updated_interaction')
    expect(link.externalVersion).toBe('v2')
    expect((await apply(updated)).action).toBe('echo_skipped')
    const current = store.interactions.get(interaction.id)!
    expect(current.participants).toEqual(expect.arrayContaining([
      colleague, local,
      expect.objectContaining({ email: 'client@customer.com', rsvpStatus: 'tentative' }),
      expect.objectContaining({ email: 'new@example.org', name: 'New' }),
    ]))
    expect(current.participants).toHaveLength(5)

    current.title = 'Renamed'
    link.pushEnabled = true
    const adapter = new FakeCalendarProviderAdapter()
    adapter.seedEvent(updated)
    const patch = jest.spyOn(adapter, 'patchEvent')
    await runOutboundSync({ em: deps.em, applyDeps: deps, demotionDeps: deps, getAdapter: () => adapter },
      { linkId: link.id, tenantId: TENANT_ID })
    const outbound = patch.mock.calls[0][1].event
    expect(outbound.title).toBe('Renamed')
    expect(outbound.attendees.map((attendee) => attendee.email).sort((left, right) => left.localeCompare(right))).toEqual([
      'client@customer.com', 'local@example.org', 'new@example.org', 'rep@acme.com', 'staff@example.org',
    ])

    const pushed = await adapter.getEvent({}, updated.externalId)
    if (!pushed || !('attendees' in pushed)) throw new Error('[internal] Expected a complete provider event')
    expect((await apply(pushed)).action).toBe('echo_skipped')
    const removed = {
      ...pushed,
      attendees: pushed.attendees.filter((attendee) => attendee.email !== local.email),
      version: 'v4',
      updatedAt: new Date(Date.parse(pushed.updatedAt) + 1000).toISOString(),
    }
    adapter.seedEvent(removed)
    expect((await apply(removed)).action).toBe('updated_interaction')
    const afterRemoval = store.interactions.get(interaction.id)!
    expect(afterRemoval.participants).not.toContainEqual(expect.objectContaining({ email: local.email }))
    afterRemoval.title = 'Renamed again'
    await runOutboundSync({ em: deps.em, applyDeps: deps, demotionDeps: deps, getAdapter: () => adapter },
      { linkId: link.id, tenantId: TENANT_ID })
    expect(patch.mock.calls[1][1].event.attendees).not.toContainEqual(expect.objectContaining({ email: local.email }))
  })

  it.each([
    ['UTC', '2026-12-14T00:00:00.000Z', '2026-12-17T00:00:00.000Z'],
    ['Europe/Warsaw', '2027-03-26T23:00:00.000Z', '2027-03-29T22:00:00.000Z'],
    ['Europe/Warsaw', '2027-10-29T22:00:00.000Z', '2027-11-01T23:00:00.000Z'],
  ])('keeps the exclusive end of a three-day import in %s starting %s', async (timezone, start, end) => {
    const { addConnection, store, deps, matchedEmails } = createInMemoryHarness()
    const connection = addConnection(USER_A)
    matchedEmails.set('client@customer.com', PERSON_1)
    const event = makeEvent({ allDay: true, timezone, start, end })
    const result = await applyNormalizedEvent(deps, { connection, rawEvent: event, runMode: 'incremental' })
    const link = store.links.find((candidate) => candidate.id === result.linkId)!
    link.pushEnabled = true
    const row = store.interactions.get(result.interactionId!)!
    row.title = 'Renamed'
    const adapter = new FakeCalendarProviderAdapter()
    adapter.seedEvent(event)
    const patch = jest.spyOn(adapter, 'patchEvent')
    await runOutboundSync({ em: deps.em, applyDeps: deps, demotionDeps: deps, getAdapter: () => adapter },
      { linkId: link.id, tenantId: TENANT_ID })
    expect(patch.mock.calls[0][1].event).toMatchObject({ title: 'Renamed', allDay: true, timezone, start, end })
  })

  it('skips unsupported kinds, series masters, and before-lookback events', async () => {
    const h = createInMemoryHarness()
    const conn = h.addConnection(USER_A)

    const r1 = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'w1', kind: 'working_location' }),
      runMode: 'incremental',
    })
    expect(r1).toMatchObject({ action: 'skipped', skipReason: 'event_type' })

    const r2 = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'm1', isSeriesMaster: true }),
      runMode: 'incremental',
    })
    expect(r2).toMatchObject({ action: 'skipped', skipReason: 'series_master' })

    const r3 = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({
        externalId: 'old1',
        start: '2025-01-01T10:00:00.000Z',
        end: '2025-01-01T11:00:00.000Z',
      }),
      runMode: 'incremental',
    })
    expect(r3).toMatchObject({ action: 'skipped', skipReason: 'before_lookback' })
  })

  it('places focus_time, private, and unmatched events as external; matched events as interaction', async () => {
    const h = createInMemoryHarness()
    const conn = h.addConnection(USER_A)
    h.matchedEmails.set('client@customer.com', PERSON_1)

    const focus = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'f1', icalUid: 'uid-f1', kind: 'focus_time' }),
      runMode: 'incremental',
    })
    expect(focus.action).toBe('external_upserted')

    const priv = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'p1', icalUid: 'uid-p1', isPrivate: true }),
      runMode: 'incremental',
    })
    expect(priv.action).toBe('external_upserted')

    const matched = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'c1', icalUid: 'uid-c1' }),
      runMode: 'incremental',
    })
    expect(matched.action).toBe('created_interaction')
    expect(matched.interactionId).toBeTruthy()
    expect(h.store.interactions.size).toBe(1)

    // Repeat identical incremental event -> echo_skipped
    const echo = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'c1', icalUid: 'uid-c1' }),
      runMode: 'incremental',
    })
    expect(echo.action).toBe('echo_skipped')
  })

  it('clears the pending flag when the provider delivers the meeting URL', async () => {
    const { addConnection, store, deps, matchedEmails } = createInMemoryHarness()
    const connection = addConnection(USER_A)
    matchedEmails.set('client@customer.com', PERSON_1)
    const rawEvent = makeEvent({ description: null })
    const created = await applyNormalizedEvent(deps, { connection, rawEvent, runMode: 'incremental' })
    const primary = store.links[0]
    primary.conferencePending = true
    const url = 'https://meet.fake.example/ready'
    await applyNormalizedEvent(deps, {
      connection,
      rawEvent: {
        ...rawEvent, version: 'v2', updatedAt: '2026-12-15T12:15:00.000Z',
        conference: { url, provider: 'fake_meet', details: null, pending: false },
      },
      runMode: 'incremental',
    })
    expect(store.interactions.get(created.interactionId!)?.meetingUrl).toBe(url)
    expect(primary.conferencePending).toBe(false)
  })

  it('attaches the organizer as primary without overwriting a CRM edit on first sync', async () => {
    const h = createInMemoryHarness()
    const attendeeConn = h.addConnection(USER_A)
    const organizerConn = h.addConnection(USER_B)
    h.matchedEmails.set('client@customer.com', PERSON_1)

    // Attendee imports first
    const r1 = await applyNormalizedEvent(h.deps, {
      connection: attendeeConn,
      rawEvent: makeEvent({ externalId: 'a-evt', icalUid: 'shared-uid', isOrganizer: false }),
      runMode: 'incremental',
    })
    expect(r1.action).toBe('created_interaction')
    const meeting = h.store.interactions.get(r1.interactionId!)!
    meeting.title = 'Local edit'
    meeting.updatedAt = new Date('2026-12-15T12:15:00Z')

    // Organizer imports second -> attaches to same interaction and wins primary
    const r2 = await applyNormalizedEvent(h.deps, {
      connection: organizerConn,
      rawEvent: makeEvent({ externalId: 'b-evt', icalUid: 'shared-uid', isOrganizer: true, updatedAt: '2026-12-15T13:00:00Z' }),
      runMode: 'incremental',
    })
    expect(r2.action).toBe('attached')
    expect(r2.interactionId).toBe(r1.interactionId)

    const links = h.store.links.filter((l) => l.interactionId === r1.interactionId)
    expect(links).toHaveLength(2)
    expect(links.find((l) => l.id === r2.linkId)?.isPrimary).toBe(true)
    expect(links.find((l) => l.id === r1.linkId)?.isPrimary).toBe(false)
    const current = h.store.interactions.get(r1.interactionId!)!
    expect(current.title).toBe('Local edit')
    expect(current.participants).toContainEqual(expect.objectContaining({ userId: USER_B, role: 'organizer' }))
  })

  it.each([false, true])('applies the organizer guest list before acknowledging the revision (retry: %s)', async (retry) => {
    const { addConnection, store, deps, matchedEmails, executedCommands } = createInMemoryHarness()
    const attendee = addConnection(USER_A)
    const organizer = addConnection(USER_B)
    matchedEmails.set('client@customer.com', PERSON_1)
    const [host, client] = makeEvent().attendees
    const colleague = { ...client, email: 'colleague@example.org', name: 'Colleague' }
    const first = await applyNormalizedEvent(deps, {
      connection: attendee,
      rawEvent: makeEvent({
        externalId: 'attendee-copy', isOrganizer: false,
        attendees: [{ ...host, self: false }, { ...colleague, self: true }, client, { ...client, email: 'old@example.org' }],
      }),
      runMode: 'incremental',
    })
    const updated = makeEvent({
      externalId: 'organizer-copy', version: 'organizer-v2', title: 'Updated meeting',
      attendees: [host, colleague, { ...client, status: 'tentative' }, { ...client, email: 'new@example.org' }],
    })
    const apply = () => applyNormalizedEvent(deps, { connection: organizer, rawEvent: updated, runMode: 'incremental' })
    if (retry) {
      jest.mocked(deps.commands.execute).mockRejectedValueOnce(new Error('[internal] update failed'))
      await expect(apply()).rejects.toThrow('update failed')
      const pending = store.links.find((link) => link.externalEventId === updated.externalId)!
      expect(pending.externalVersion).not.toBe(updated.version)
      expect(pending.contentHash).toBeFalsy()
    }
    const result = await apply()
    expect(result.interactionId).toBe(first.interactionId)
    expect(store.links.find((link) => link.id === result.linkId)).toMatchObject({ isPrimary: true, externalVersion: updated.version })
    const current = store.interactions.get(first.interactionId!)!
    expect(current.title).toBe(updated.title)
    expect(current.participants).toHaveLength(4)
    expect(current.participants).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: USER_A, email: colleague.email }),
      expect.objectContaining({ userId: USER_B, email: host.email, role: 'organizer' }),
      expect.objectContaining({ email: client.email, rsvpStatus: 'tentative' }),
      expect.objectContaining({ email: 'new@example.org' }),
    ]))
    expect((await apply()).action).toBe('echo_skipped')
    expect(executedCommands.filter(({ commandId }) => commandId === 'customers.interactions.update')).toHaveLength(1)
  })

  it('defers an organizer takeover during promotion to the organizer connection', async () => {
    const { addConnection, store, deps, matchedEmails, queuedReplace } = createInMemoryHarness()
    const attendee = addConnection(USER_A)
    const organizer = addConnection(USER_B)
    matchedEmails.set('client@customer.com', PERSON_1)
    const [host, client] = makeEvent().attendees
    const colleague = { ...client, email: 'colleague@example.org' }
    const updated = makeEvent({
      externalId: 'host-copy',
      attendees: [host, colleague, client, { ...client, email: 'new@example.org' }],
    })
    const applyOrganizer = () => applyNormalizedEvent(deps, { connection: organizer, rawEvent: updated, runMode: 'full' })
    // Interleave the organizer only during promotion. The subsequent update
    // also resolves person labels and must use the normal lookup.
    const resolvePersonLabels = deps.interactions.resolvePersonLabels
    deps.interactions.resolvePersonLabels = async () => {
      deps.interactions.resolvePersonLabels = resolvePersonLabels
      const attached = await applyOrganizer()
      const pending = store.links.find((link) => link.id === attached.linkId)!
      expect(pending.externalVersion).toBeNull()
      expect(pending.isPrimary).toBe(false)
      expect(queuedReplace).toEqual([{ linkId: pending.id, tenantId: TENANT_ID, organizationId: ORG_ID, connectionId: organizer.id }])
      await expect(applyOrganizer()).rejects.toMatchObject({ code: 'calendar_sync_hub_conflict' })
      return { [PERSON_1]: 'Client' }
    }
    const first = await applyNormalizedEvent(deps, {
      connection: attendee,
      rawEvent: makeEvent({
        externalId: 'attendee-copy', isOrganizer: false,
        attendees: [{ ...host, self: false }, { ...colleague, self: true }, client, { ...client, email: 'old@example.org' }],
      }),
      runMode: 'incremental',
    })
    expect((await applyOrganizer()).action).toBe('updated_interaction')
    const current = store.interactions.get(first.interactionId!)!
    expect(current.participants).toHaveLength(4)
    expect(current.participants).toContainEqual(expect.objectContaining({ userId: USER_B, email: host.email, role: 'organizer' }))
    expect(current.participants).toContainEqual(expect.objectContaining({ email: 'new@example.org' }))
    expect(current.participants).not.toContainEqual(expect.objectContaining({ email: 'old@example.org' }))
  })

  it('rejects UID collision when start time differs by more than 24h', async () => {
    const h = createInMemoryHarness()
    const connA = h.addConnection(USER_A)
    const connB = h.addConnection(USER_B)
    h.matchedEmails.set('client@customer.com', PERSON_1)

    await applyNormalizedEvent(h.deps, {
      connection: connA,
      rawEvent: makeEvent({ externalId: 'a-1', icalUid: 'reused-uid', start: '2026-12-16T10:00:00Z', end: '2026-12-16T11:00:00Z' }),
      runMode: 'incremental',
    })

    const r2 = await applyNormalizedEvent(h.deps, {
      connection: connB,
      rawEvent: makeEvent({
        externalId: 'b-1',
        icalUid: 'reused-uid',
        start: '2026-12-20T10:00:00Z',
        end: '2026-12-20T11:00:00Z',
        attendees: [],
      }),
      runMode: 'incremental',
    })
    expect(r2.action).toBe('external_upserted')
    const linkB = h.store.links.find((l) => l.id === r2.linkId)!
    expect(linkB.lastError).toBe('uid_collision')
    expect(linkB.icalUid).toContain('provider:fake:')
  })
})

describe('conflict rule, cancel/restore, privacy demotion, and delete/undo', () => {
  it('resolves last-writer-wins conflict keeping newer CRM edit and emits conflict_resolved', async () => {
    const h = createInMemoryHarness(new Date('2026-12-15T12:00:00.000Z'))
    const conn = h.addConnection(USER_A)
    h.matchedEmails.set('client@customer.com', PERSON_1)

    const created = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ updatedAt: '2026-12-15T11:00:00.000Z' }),
      runMode: 'incremental',
    })
    const interaction = h.store.interactions.get(created.interactionId!)!
    // Simulate a CRM user edit at 12:30 (newer than incoming provider update at 12:15)
    interaction.title = 'CRM Edited Title'
    interaction.updatedAt = new Date('2026-12-15T12:30:00.000Z')
    h.store.links.find((l) => l.id === created.linkId)!.pushEnabled = true

    const res = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ title: 'Stale Provider Title', updatedAt: '2026-12-15T12:15:00.000Z' }),
      runMode: 'incremental',
    })
    expect(res.action).toBe('conflict_kept_crm')
    expect(h.store.interactions.get(created.interactionId!)!.title).toBe('CRM Edited Title')
    expect(h.emittedEvents.some((e) => e.event === 'calendar_sync.event_link.conflict_resolved')).toBe(true)
    expect(h.queuedOutbound).toHaveLength(1)
  })

  it('reconciles changed provider attendees and recurrence while preserving the original customer', async () => {
    const h = createInMemoryHarness()
    const connection = h.addConnection(USER_A)
    h.matchedEmails.set('client@customer.com', PERSON_1)
    const original = makeEvent({ updatedAt: '2026-12-15T11:00:00.000Z' })
    const created = await applyNormalizedEvent(h.deps, { connection, rawEvent: original, runMode: 'incremental' })
    const nextPerson = randomUUID()
    h.matchedEmails.set('second@customer.com', nextPerson)
    const rawEvent = makeEvent({
      updatedAt: '2026-12-15T11:10:00.000Z', version: 'v2',
      attendees: [original.attendees[0], { ...original.attendees[1], email: 'second@customer.com', status: 'tentative' }],
      recurrence: ['RRULE:FREQ=WEEKLY;UNTIL=20270101'],
    })
    await applyNormalizedEvent(h.deps, { connection, rawEvent, runMode: 'incremental' })
    const row = h.store.interactions.get(created.interactionId!)!
    expect(row.entityId).toBe(PERSON_1)
    expect(row.linkedEntities).toContainEqual(expect.objectContaining({ id: nextPerson }))
    expect(row.recurrenceRule).toBe('FREQ=WEEKLY;UNTIL=20270101')
    expect(row.participants).toContainEqual(expect.objectContaining({ email: 'second@customer.com', rsvpStatus: 'tentative' }))
    expect(row.participants).not.toContainEqual(expect.objectContaining({ email: 'client@customer.com' }))
  })

  it('cancels interaction when organizer cancels and restores when organizer un-cancels', async () => {
    const h = createInMemoryHarness()
    const conn = h.addConnection(USER_A)
    h.matchedEmails.set('client@customer.com', PERSON_1)

    const created = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ updatedAt: '2026-12-15T11:00:00.000Z' }),
      runMode: 'incremental',
    })

    const cancelled = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ status: 'cancelled', updatedAt: '2026-12-15T11:05:00.000Z' }),
      runMode: 'incremental',
    })
    expect(cancelled.action).toBe('cancelled_interaction')
    const primary = h.store.links.find(link => link.id === created.linkId)!
    const canceledRow = h.store.interactions.get(created.interactionId!)!
    expect(canceledRow.status).toBe('canceled')
    expect(primary.syncedInteractionUpdatedAt).toEqual(canceledRow.updatedAt)
    expect(primary.pendingWriteHash).toBeNull()

    const restored = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ status: 'confirmed', updatedAt: '2026-12-15T11:10:00.000Z' }),
      runMode: 'incremental',
    })
    expect(restored.action).toBe('restored_interaction')
    const restoredRow = h.store.interactions.get(created.interactionId!)!
    expect(restoredRow.status).toBe('planned')
    expect(primary.syncedInteractionUpdatedAt).toEqual(restoredRow.updatedAt)
    expect(primary.pendingWriteHash).toBeNull()
    expect(h.queuedOutbound).toHaveLength(0)
  })

  it('demotes pristine interaction when organizer turns private, keeps non-pristine with privacy_changed_kept', async () => {
    const h = createInMemoryHarness()
    const conn = h.addConnection(USER_A)
    h.matchedEmails.set('client@customer.com', PERSON_1)

    // Case 1: Pristine -> demotes
    const c1 = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'priv-1', icalUid: 'uid-priv-1' }),
      runMode: 'incremental',
    })
    const d1 = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'priv-1', icalUid: 'uid-priv-1', isPrivate: true, updatedAt: '2026-12-15T11:30:00.000Z' }),
      runMode: 'incremental',
    })
    expect(d1.action).toBe('demoted')
    expect(h.store.interactions.get(c1.interactionId!)?.deletedAt).toBeTruthy()
    expect(h.store.links.find((l) => l.id === c1.linkId)?.placement).toBe('external')

    // Case 2: User edited CRM -> keeps interaction & emits privacy_changed_kept
    const c2 = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'priv-2', icalUid: 'uid-priv-2' }),
      runMode: 'incremental',
    })
    const row2 = h.store.interactions.get(c2.interactionId!)!
    row2.title = 'Important notes added'
    row2.updatedAt = new Date('2026-12-15T12:45:00.000Z')

    const d2 = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'priv-2', icalUid: 'uid-priv-2', isPrivate: true, updatedAt: '2026-12-15T12:50:00.000Z' }),
      runMode: 'incremental',
    })
    expect(d2.action).toBe('privacy_kept')
    expect(h.store.links.find((l) => l.id === c2.linkId)?.lastError).toBe('privacy_changed_kept')
    expect(h.emittedEvents.some((e) => e.event === 'calendar_sync.event_link.privacy_changed_kept')).toBe(true)
  })

  it('handles user delete state machine and undo restore cleanly', async () => {
    const h = createInMemoryHarness()
    const connA = h.addConnection(USER_A)
    const connB = h.addConnection(USER_B)
    h.matchedEmails.set('client@customer.com', PERSON_1)

    const c = await applyNormalizedEvent(h.deps, {
      connection: connA,
      rawEvent: makeEvent({ externalId: 'u-a', icalUid: 'uid-del', isOrganizer: true }),
      runMode: 'incremental',
    })
    await applyNormalizedEvent(h.deps, {
      connection: connB,
      rawEvent: makeEvent({ externalId: 'u-b', icalUid: 'uid-del', isOrganizer: false }),
      runMode: 'incremental',
    })
    const primary = h.store.links.find((l) => l.id === c.linkId)!
    primary.pushEnabled = true

    // Simulate CRM soft-delete
    const row = h.store.interactions.get(c.interactionId!)!
    row.deletedAt = new Date('2026-12-15T13:00:00.000Z')

    const del = await handleUserDeletedInteraction(h.deps, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      interactionId: c.interactionId!,
      syncOrigin: null,
    })
    expect(del.handled).toBe(true)
    expect(del.owningLinkId).toBe(primary.id)
    expect(del.detachedLinkIds).toHaveLength(1)
    expect(primary.state).toBe('deleting')
    expect(h.queuedOutbound).toHaveLength(1)

    // Undo before worker finishes -> restores owning link & colleague link
    row.deletedAt = null
    row.updatedAt = new Date('2026-12-15T13:01:00.000Z')
    const restored = await handleInteractionRestored(h.deps, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      interactionId: c.interactionId!,
    })
    expect(restored.restored).toBe(true)
    expect(restored.branch).toBe('deleting')
    expect(primary.state).toBe('linked')
    expect(primary.isPrimary).toBe(true)
  })

  it('applies gone-copy rule unlinking with sweep and handles pending-write recovery', async () => {
    const h = createInMemoryHarness()
    const conn = h.addConnection(USER_A)
    h.matchedEmails.set('client@customer.com', PERSON_1)

    const c = await applyNormalizedEvent(h.deps, {
      connection: conn,
      rawEvent: makeEvent({ externalId: 'g-1', icalUid: 'uid-gone' }),
      runMode: 'incremental',
    })
    const link = h.store.links.find((l) => l.id === c.linkId)!
    const row = h.store.interactions.get(c.interactionId!)!

    // Pending-write marker recovery test
    expect(isEffectivelyPristine(row, link, h.deps.interactions.toStoredSyncedFields)).toBe(true)
    link.pendingWriteHash = 'stale-non-matching'
    link.pendingWriteWasPristine = true
    await recoverPendingWriteMarker(h.em as unknown as EntityManager, row, link, h.deps.interactions.toStoredSyncedFields)
    expect(link.pendingWriteHash).toBeNull()

    // Gone copy unlinks with sweep and cancels organizer interaction
    const gone = await applyGoneCopyRule(h.deps, { connection: conn, link })
    expect(gone.action).toBe('gone_unlinked')
    expect(link.state).toBe('unlinked')
    expect(link.unlinkReason).toBe('sweep')
    expect(h.store.interactions.get(c.interactionId!)!.status).toBe('canceled')

  })

  it('creates a scoped multi-person meeting accepted by the CRM validator and retries a failed reservation', async () => {
    const harness = createInMemoryHarness()
    const connection = harness.addConnection(USER_A)
    const second = randomUUID()
    harness.matchedEmails.set('client@customer.com', PERSON_1)
    harness.matchedEmails.set('other@customer.com', second)
    const event = makeEvent({ title: 'X'.repeat(700), recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=SU'] })
    event.attendees.push({ ...event.attendees[1], email: 'other@customer.com' })
    const input = { connection, rawEvent: event, runMode: 'incremental' as const }
    jest.mocked(harness.deps.commands.execute).mockRejectedValueOnce(new Error('CRM unavailable'))
    await expect(applyNormalizedEvent(harness.deps, input)).rejects.toThrow('CRM unavailable')
    expect(harness.store.links[0]).toMatchObject({ interactionId: null, isPrimary: false, placement: 'external' })
    const result = await applyNormalizedEvent(harness.deps, input)
    expect(result.action).toBe('created_interaction')
    const payload = interactionCreateSchema.parse(harness.executedCommands[0].input)
    expect(payload.title).toHaveLength(500)
    expect(payload.recurrenceRule).toBe('FREQ=WEEKLY;BYDAY=SU')
    expect(payload.linkedEntities).toEqual([{ type: 'person', id: second, label: 'CRM attendee' }])
    expect(payload.participants?.[0]).toHaveProperty('rsvpStatus', 'accepted')
  })

  it('keeps only live person matches when a person disappears before promotion', async () => {
    const harness = createInMemoryHarness()
    const connection = harness.addConnection(USER_A)
    const active = randomUUID()
    harness.matchedEmails.set('client@customer.com', PERSON_1)
    harness.matchedEmails.set('other@customer.com', active)
    harness.deps.interactions.resolvePersonLabels = async () => ({ [active]: 'Active attendee' })
    const event = makeEvent()
    event.attendees.push({ ...event.attendees[1], email: 'other@customer.com' })
    await applyNormalizedEvent(harness.deps, { connection, rawEvent: event, runMode: 'incremental' })
    expect(harness.executedCommands[0].input.entityId).toBe(active)
    expect(harness.store.links[0].managedPersonIds).toEqual([active])
  })

  it('backs off broken recoveries so a full page of stale links cannot starve the next reservation', async () => {
    const harness = createInMemoryHarness()
    const connection = harness.addConnection(USER_A)
    const broken = Array.from({ length: 100 }, () => Object.assign(new CalendarEventLink(), {
      tenantId: TENANT_ID, organizationId: ORG_ID, id: randomUUID(), connection, interactionId: randomUUID(),
      mergedFromInteractionId: randomUUID(), stateChangedAt: new Date(0), state: 'linked' as const,
    }))
    const reservation = Object.assign(new CalendarEventLink(), {
      tenantId: TENANT_ID, organizationId: ORG_ID, id: randomUUID(), connection, interactionId: randomUUID(),
      state: 'promoting' as const, isPrimary: true, stateChangedAt: new Date(1),
    })
    harness.store.links.push(...broken, reservation)
    harness.em.findOne.mockRejectedValueOnce(new Error('Recovery failed'))
    harness.em.find.mockResolvedValueOnce(broken)
    const nativeUpdate = jest.fn(async (_entity, where, patch) => {
      for (const link of broken) {
        if (link.interactionId === where.interactionId) Object.assign(link, patch)
      }
    })
    Object.assign(harness.em, { nativeUpdate })
    await recoverInterruptedOperations(harness.deps, TENANT_ID, ORG_ID)
    expect(nativeUpdate).toHaveBeenCalledTimes(100)
    expect(reservation.state).toBe('promoting')
    await recoverInterruptedOperations(harness.deps, TENANT_ID, ORG_ID)
    expect(reservation.state).toBe('linked')
    expect(nativeUpdate).toHaveBeenCalledTimes(100)
  })

  it('recovers only stale missing reservations and schedules external replacement', async () => {
    const harness = createInMemoryHarness()
    const connection = harness.addConnection(USER_A)
    harness.matchedEmails.set('client@customer.com', PERSON_1)
    const result = await applyNormalizedEvent(harness.deps, { connection, rawEvent: makeEvent(), runMode: 'incremental' })
    const link = harness.store.links[0]
    harness.store.interactions.delete(result.interactionId!)
    link.state = 'promoting'
    await recoverInterruptedOperations(harness.deps, TENANT_ID, ORG_ID)
    expect(link.state).toBe('promoting')
    harness.setClock(new Date('2026-12-17T12:00:00Z'))
    await recoverInterruptedOperations(harness.deps, TENANT_ID, ORG_ID)
    expect(link).toMatchObject({ state: 'linked', isPrimary: false, interactionId: null, placement: 'external' })
    expect(link.replaceNextAt).toBeInstanceOf(Date)
  })

  it('moves duplicate links, deletes the pristine duplicate and demotes the survivor', async () => {
    const harness = createInMemoryHarness()
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    harness.matchedEmails.set('client@customer.com', PERSON_1)
    const create = (userId: string) => applyNormalizedEvent(harness.deps, {
      connection: harness.addConnection(userId),
      rawEvent: makeEvent({ externalId: userId, icalUid: userId }), runMode: 'incremental',
    })
    const first = await create(USER_A)
    const second = await create(USER_B)
    const merged = await mergeUidCollision(harness.deps, {
      ...scope, survivingInteractionId: first.interactionId!, duplicateInteractionId: second.interactionId!,
      survivingPrimaryLinkId: first.linkId!, providerIcalUid: USER_B,
    })
    expect(merged).toEqual({ outcome: 'delete', movedLinkIds: [second.linkId] })
    expect(harness.store.interactions.get(second.interactionId!)?.deletedAt).toBeTruthy()
    expect(harness.store.links.every(link => link.interactionId === first.interactionId)).toBe(true)
    const result = await demoteInteractionToExternal(harness.deps, { ...scope, interactionId: first.interactionId! })
    expect(result.demoted).toBe(true)
    expect(harness.store.links.every(link => link.placement === 'external' && !link.isPrimary)).toBe(true)
  })

  it('sets bodyFormat to text on initial import and subsequent provider description updates', async () => {
    const harness = createInMemoryHarness()
    const connection = harness.addConnection(USER_A)
    harness.matchedEmails.set('client@customer.com', PERSON_1)

    const initial = await applyNormalizedEvent(harness.deps, {
      connection,
      rawEvent: makeEvent({
        externalId: 'evt-html-1',
        icalUid: 'uid-html-1@example.com',
        description: {
          format: 'html',
          value: '<p>Agenda</p>&lt;div id="marker" title="scan"&gt;m&lt;/div&gt;',
        },
      }),
      runMode: 'incremental',
    })
    expect(initial.action).toBe('created_interaction')
    const createCall = harness.executedCommands.find((c) => c.commandId === 'customers.interactions.create')
    expect(createCall).toBeDefined()
    expect(createCall!.input.body).toContain('<div id="marker" title="scan">m</div>')
    expect(createCall!.input.bodyFormat).toBe('text')
    expect(interactionCreateSchema.parse(createCall!.input).bodyFormat).toBe('text')

    const updated = await applyNormalizedEvent(harness.deps, {
      connection,
      rawEvent: makeEvent({
        externalId: 'evt-html-1',
        icalUid: 'uid-html-1@example.com',
        version: 'v2',
        updatedAt: '2026-12-15T13:00:00.000Z',
        description: {
          format: 'html',
          value: '<p>Updated</p>&lt;iframe srcdoc="x"&gt;&lt;/iframe&gt;',
        },
      }),
      runMode: 'incremental',
    })
    expect(updated.action).toBe('updated_interaction')
    const updateCall = harness.executedCommands.find((c) => c.commandId === 'customers.interactions.update')
    expect(updateCall).toBeDefined()
    expect(updateCall!.input.body).toContain('<iframe srcdoc="x"></iframe>')
    expect(updateCall!.input.bodyFormat).toBe('text')
  })
})
