import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarInteractionStatus,
} from '../../data/entities'
import enrichers from '../../data/enrichers'
import { hashAttendeeEmail } from '../content-hash'
import { runOutboundSync } from '../outbound-runner'
import { CalendarProviderUnavailableError } from '../provider/errors'
import { FakeCalendarProviderAdapter } from '../provider/fake-adapter'
import { registerCalendarProviderAdapter } from '../provider/registry'
import * as runtimeDeps from '../runtime-deps'
import inboundWork from '../../workers/inbound-work'
import '../../commands/event-link'

jest.mock('../queues', () => ({
  ...jest.requireActual('../queues'),
  enqueueOutbound: jest.fn(async () => {}),
  enqueueInboundWork: jest.fn(async () => {}),
}))

import { enqueueInboundWork, enqueueOutbound } from '../queues'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const INTERACTION_ID = '44444444-4444-4444-8444-444444444444'

function createMockDb(
  conn: CalendarConnection,
  initialLinks: CalendarEventLink[] = [],
  options: { ownerActive?: boolean } = {},
) {
  const store = {
    connections: [conn],
    links: [...initialLinks],
    statuses: [] as CalendarInteractionStatus[],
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
    if (entity === CalendarInteractionStatus) return store.statuses
    if (entity === User) return store.users
    return []
  }
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean => {
    for (const [k, v] of Object.entries(where)) {
      let val = row[k]
      if (k === 'connection' && val && typeof val === 'object' && 'id' in (val as Record<string, unknown>)) {
        val = (val as { id: string }).id
      }
      if (v === null) {
        if (val !== null && val !== undefined) return false
      } else if (v && typeof v === 'object' && !(v instanceof Date)) {
        const ops = v as Record<string, unknown>
        if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(val)) return false
        if ('$nin' in ops && Array.isArray(ops.$nin) && ops.$nin.includes(val)) return false
        if ('$ne' in ops && val === ops.$ne) return false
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
      if (obj instanceof CalendarInteractionStatus && !store.statuses.includes(obj)) store.statuses.push(obj)
    }),
    getReference: jest.fn((_e: unknown, id: string) => store.connections.find((c) => c.id === id) ?? { id }),
    flush: jest.fn(async () => {}),
    fork: jest.fn(),
    transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
  }
  em.fork.mockReturnValue(em)
  return { em: em as unknown as EntityManager, store }
}

describe('calendar_sync.event_link.update command', () => {
  const cmd = commandRegistry.get('calendar_sync.event_link.update')!

  function existingLinkFixture() {
    jest.mocked(enqueueOutbound).mockClear()
    const conn = Object.assign(new CalendarConnection(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'fake_calendar',
      userId: USER_ID,
      status: 'active',
    })
    const link = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      interactionId: INTERACTION_ID,
      origin: 'crm',
      isPrimary: true,
      pushEnabled: true,
      notifyAttendees: false,
      intentUpdatedAt: new Date('2026-12-15T10:00:00.000Z'),
    })
    const { em, store } = createMockDb(conn, [link])
    const ctx: CommandRuntimeContext = {
      container: { resolve: (key: string) => key === 'em' ? em : undefined } as unknown as CommandRuntimeContext['container'],
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: ['admin'] },
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
      request: new Request('http://localhost/test', {
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: link.intentUpdatedAt.toISOString() },
      }),
    }
    const input = { interactionId: INTERACTION_ID, connectionId: conn.id, pushEnabled: true, notifyAttendees: true }
    return { link, em, store, ctx, input }
  }

  it.each([true, false])('saves a matching primary link version with pushEnabled=%s', async (pushEnabled) => {
    const { link, store, ctx, input } = existingLinkFixture()
    const result = await cmd.execute({ ...input, pushEnabled }, ctx)
    expect(result).toMatchObject({ id: link.id, pushEnabled, notifyAttendees: true, queuedOutbound: pushEnabled })
    expect(store.links).toHaveLength(1)
    expect(link).toMatchObject({ pushEnabled, notifyAttendees: true })
    expect(enqueueOutbound).toHaveBeenCalledTimes(pushEnabled ? 1 : 0)
  })

  it('rejects a stale primary link version before changing preferences', async () => {
    const { link, em, ctx, input } = existingLinkFixture()
    link.intentUpdatedAt = new Date('2026-12-15T10:01:00.000Z')
    await expect(cmd.execute(input, ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'optimistic_lock_conflict', currentUpdatedAt: link.intentUpdatedAt.toISOString() },
    })
    expect(link.notifyAttendees).toBe(false)
    expect(em.flush).not.toHaveBeenCalled()
    expect(enqueueOutbound).not.toHaveBeenCalled()
  })

  it.each([true, false])('rejects a deleted link version with pushEnabled=%s without recreating it', async (pushEnabled) => {
    const { link, em, ctx, input } = existingLinkFixture()
    link.deletedAt = new Date()
    await expect(cmd.execute({ ...input, pushEnabled }, ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'optimistic_lock_conflict' },
    })
    expect(em.create).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(enqueueOutbound).not.toHaveBeenCalled()
  })

  it('creates a CRM-origin primary link with icalUid and enqueues outbound', async () => {
    ;(enqueueOutbound as jest.Mock).mockClear()
    const conn = Object.assign(new CalendarConnection(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'fake_calendar',
      userId: USER_ID,
      status: 'active',
      notifyAttendeesDefault: true,
    })
    const { em, store } = createMockDb(conn)
    const ctx: CommandRuntimeContext = {
      container: { resolve: (k: string) => (k === 'em' ? em : undefined) } as unknown as CommandRuntimeContext['container'],
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: ['admin'] },
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    }

    const res = (await cmd.execute(
      {
        interactionId: INTERACTION_ID,
        connectionId: conn.id,
        pushEnabled: true,
        conferenceRequested: true,
        notifyAttendees: true,
      },
      ctx,
    )) as { id: string; queuedOutbound: boolean }

    expect(res.queuedOutbound).toBe(true)
    expect(store.links).toHaveLength(1)
    expect(store.links[0].origin).toBe('crm')
    expect(store.links[0].icalUid).toContain('@open-mercato')
    expect(enqueueOutbound).toHaveBeenCalledTimes(1)
  })

  it('re-enabling after crm_delete bumps insertGeneration and clears old provider identity', async () => {
    const conn = Object.assign(new CalendarConnection(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'fake_calendar',
      userId: USER_ID,
      status: 'active',
    })
    const oldIntent = new Date('2026-12-15T10:00:00.000Z')
    const oldLink = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      providerKey: 'fake_calendar',
      placement: 'interaction',
      isPrimary: false,
      interactionId: INTERACTION_ID,
      origin: 'crm',
      state: 'unlinked',
      unlinkReason: 'crm_delete',
      insertGeneration: 0,
      externalEventId: 'old-ext-1',
      externalVersion: 'v9',
      icalUid: 'old-uid',
      intentUpdatedAt: oldIntent,
    })
    const { em } = createMockDb(conn, [oldLink])
    const ctx: CommandRuntimeContext = {
      container: { resolve: (k: string) => (k === 'em' ? em : undefined) } as unknown as CommandRuntimeContext['container'],
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: ['admin'] },
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
      request: new Request('http://localhost/test', {
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: oldIntent.toISOString() },
      }),
    }

    const input = { interactionId: INTERACTION_ID, connectionId: conn.id, pushEnabled: true }
    const snapshots = await cmd.prepare!(input, ctx)
    const result = await cmd.execute(input, ctx)

    expect(oldLink.insertGeneration).toBe(1)
    expect(oldLink.externalEventId).toBeNull()
    expect(oldLink.externalVersion).toBeNull()
    expect(oldLink.unlinkReason).toBeNull()
    expect(oldLink.state).toBe('linked')
    expect(oldLink.isPrimary).toBe(true)
    const log = await cmd.buildLog!({ input, ctx, result, snapshots })
    await cmd.undo!({ input, ctx, logEntry: { commandPayload: log?.payload } })
    expect(oldLink).toMatchObject({ state: 'unlinked', unlinkReason: 'crm_delete', isPrimary: false })
  })
})

describe('runOutboundSync', () => {
  function outboundHarness() {
    const conn = Object.assign(new CalendarConnection(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'fake_calendar',
      channelId: randomUUID(),
      userId: USER_ID,
      externalCalendarId: 'rep@acme.com',
      status: 'active',
      channelGeneration: '1',
      leaseEpoch: '1',
    })
    const link = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      providerKey: 'fake_calendar',
      placement: 'interaction',
      isPrimary: true,
      interactionId: INTERACTION_ID,
      origin: 'crm',
      isOrganizer: true,
      state: 'linked',
      pushEnabled: true,
      conferenceRequested: true,
      notifyAttendees: true,
      insertGeneration: 0,
      icalUid: 'initial@open-mercato',
      instanceKey: '',
      stateChangedAt: new Date('2026-12-15T12:00:00.000Z'),
    })
    const { em, store } = createMockDb(conn, [link])
    const fake = new FakeCalendarProviderAdapter()

    const interactionRow: Record<string, unknown> = {
      id: INTERACTION_ID,
      title: 'Demo with Acme',
      body: 'Agenda',
      recurrenceRule: 'FREQ=WEEKLY;BYDAY=SU',
      status: 'planned',
      scheduledAt: '2026-12-20T14:00:00.000Z',
      durationMinutes: 45,
      allDay: false,
      timezone: 'UTC',
      participants: [{ email: 'buyer@acme.com', name: 'Buyer', role: 'attendee', rsvpStatus: 'needs_action' }],
      updatedAt: new Date('2026-12-15T12:00:00.000Z'),
      deletedAt: null,
    }

    const commandCalls: Array<{ cmd: string; input: Record<string, unknown> }> = []
    const deps = {
      em,
      getAdapter: () => fake,
      describeInteraction: async () => ({ visible: true, baseKind: 'meeting' }),
      applyDeps: {
        em,
        commands: {
          execute: jest.fn(async (c: string, input: Record<string, unknown>) => {
            commandCalls.push({ cmd: c, input })
            Object.assign(interactionRow, input)
            return { interactionId: INTERACTION_ID }
          }),
        },
        interactions: {
          findById: jest.fn(async () => ({ ...(interactionRow as never) })),
          toStoredSyncedFields: (r: Record<string, unknown>) => r,
        },
        queues: {
          enqueueReplace: jest.fn(async () => {}),
          enqueueOutbound: jest.fn(async () => {}),
          enqueueDemote: jest.fn(async () => {}),
        },
      },
      demotionDeps: {
        em,
        commands: { execute: jest.fn(async () => ({})) },
        interactions: {
          findById: jest.fn(async () => ({ ...(interactionRow as never) })),
          toStoredSyncedFields: (r: Record<string, unknown>) => r,
        },
        queues: {
          enqueueReplace: jest.fn(async () => {}),
          enqueueOutbound: jest.fn(async () => {}),
          enqueueDemote: jest.fn(async () => {}),
        },
      },
    }

    return { deps, em, conn, store, fake, link, interactionRow, commandCalls, sync: () => runOutboundSync(deps, { linkId: link.id, tenantId: TENANT_ID }) }
  }

  it('requests a missing conference on edit and writes back its URL without asking twice', async () => {
    const { link, fake, interactionRow, sync } = outboundHarness()
    link.conferenceRequested = false
    await sync()
    expect(interactionRow.meetingUrl).toBeUndefined()
    const patch = jest.spyOn(fake, 'patchEvent')
    link.conferenceRequested = true
    await sync()
    expect(interactionRow.meetingUrl).toBe(`https://meet.fake.example/${link.externalEventId}`)
    await sync()
    expect(patch.mock.calls.map(([, input]) => input.requestConference)).toEqual([true, false])
  })

  it('does not request another conference while the first is pending', async () => {
    const { link, fake, interactionRow, sync } = outboundHarness()
    link.conferenceRequested = false
    await sync()
    const existing = await fake.getEvent({}, link.externalEventId!)
    if (!existing || 'minimal' in existing) throw new Error('[internal] Missing inserted event')
    const patch = jest.spyOn(fake, 'patchEvent').mockResolvedValueOnce({
      ...existing, conference: { url: null, provider: 'fake_meet', details: null, pending: true },
    })
    link.conferenceRequested = true
    await sync()
    expect(link.conferencePending).toBe(true)
    patch.mockResolvedValueOnce({
      ...existing, conference: { url: 'https://meet.fake.example/ready', provider: 'fake_meet', details: null, pending: false },
    })
    await sync()
    expect(patch.mock.calls.map(([, input]) => input.requestConference)).toEqual([true, false])
    expect(link.conferencePending).toBe(false)
    expect(interactionRow.meetingUrl).toBe('https://meet.fake.example/ready')
  })

  it.each(['ready', 'exhausted'])('polls a pending conference without another edit until %s', async outcome => {
    const { link, fake, em, deps, interactionRow, sync } = outboundHarness()
    interactionRow.recurrenceRule = null
    interactionRow.scheduledAt = new Date(Date.now() + 86_400_000).toISOString()
    link.conferenceRequested = false
    await sync()
    const existing = await fake.getEvent({}, link.externalEventId!)
    if (!existing || 'minimal' in existing) throw new Error('[internal] Missing inserted event')
    const conference = { url: null, provider: 'fake_meet', details: null, pending: true }
    const pending = { ...existing, conference }
    const patch = jest.spyOn(fake, 'patchEvent').mockResolvedValueOnce(pending)
    const getEvent = jest.spyOn(fake, 'getEvent').mockResolvedValue(pending)
    const url = 'https://meet.fake.example/ready'
    if (outcome === 'ready') {
      getEvent.mockResolvedValueOnce(pending).mockResolvedValueOnce({
        ...pending, version: 'v3', conference: { ...conference, url, pending: false },
      })
    }
    const enqueue = jest.mocked(enqueueInboundWork).mockClear()
    const unregister = registerCalendarProviderAdapter(fake)
    const runtime = jest.spyOn(runtimeDeps, 'createRuntimeApplyDeps').mockReturnValue(deps.applyDeps)
    try {
      link.conferenceRequested = true
      await sync()
      expect(link.conferencePending).toBe(true)
      const polls = outcome === 'ready' ? 2 : 5
      for (let index = 0; index < polls; index++) {
        const [payload, options] = enqueue.mock.calls[index]
        expect(payload).toMatchObject({ kind: 'confirm', linkId: link.id, externalId: link.externalEventId, attempt: index + 1 })
        expect(options?.delayMs).toBeGreaterThan(0)
        await inboundWork({ payload } as never, { resolve: (key: string) => key === 'em' ? em : null } as never)
      }
      expect(enqueue).toHaveBeenCalledTimes(polls)
      expect(getEvent).toHaveBeenCalledTimes(polls)
      expect(patch).toHaveBeenCalledTimes(1)
      expect(link.conferencePending).toBe(false)
      if (outcome === 'ready') expect(interactionRow.meetingUrl).toBe(url)
      else expect(link.lastError).toBe('outbound_sync_failed')
    } finally {
      unregister()
      runtime.mockRestore()
    }
  })

  it('does not acknowledge an undo until the provider returns a live meeting', async () => {
    const { link, store, fake, interactionRow, sync } = outboundHarness()
    await sync()
    interactionRow.status = 'canceled'
    await sync()
    const pending = new Date()
    store.statuses[0].statusPushPendingAt = pending
    interactionRow.status = 'planned'
    const cancelled = await fake.getEvent({}, link.externalEventId!)
    if (!cancelled || 'minimal' in cancelled) throw new Error('[internal] Missing cancelled event')
    jest.spyOn(fake, 'patchEvent').mockResolvedValueOnce(cancelled)

    await expect(sync()).rejects.toThrow('cancelled event')
    expect(store.statuses[0]).toMatchObject({ statusBasis: 'cancelled', statusPushPendingAt: pending })
    expect(link).toMatchObject({ externalStatus: 'cancelled', lastError: 'outbound_sync_failed' })

    await sync()
    expect(store.statuses[0]).toMatchObject({ statusBasis: 'live', statusPushPendingAt: null })
    expect(link).toMatchObject({ externalStatus: 'confirmed', lastError: null })
  })

  it.each([false, true])('inserts, patches, cancels and deletes, with concurrent undo = %s', async (undo) => {
    const { deps, em, conn, store, fake, link, interactionRow, commandCalls } = outboundHarness()
    const providerError = new CalendarProviderUnavailableError()
    const insertEvent = jest.spyOn(fake, 'insertEvent').mockRejectedValueOnce(providerError)
    const patchEvent = jest.spyOn(fake, 'patchEvent')
    await expect(runOutboundSync(deps, { linkId: link.id, tenantId: TENANT_ID })).rejects.toBe(providerError)
    expect(link.lastError).toBe('outbound_provider_unavailable')

    // 1. Insert
    const r1 = await runOutboundSync(deps, { linkId: link.id, tenantId: TENANT_ID })
    expect(r1.action).toBe('inserted_provider')
    expect(link.syncedInteractionUpdatedAt).toEqual(interactionRow.updatedAt)
    expect(link.contentHash).toBeTruthy()
    expect(link.attendeeEmailHashes).toEqual([hashAttendeeEmail('buyer@acme.com')])
    const insertHash = link.contentHash
    expect(em.findOne).toHaveBeenCalledWith(
      CommunicationChannel, { id: conn.channelId, tenantId: TENANT_ID }, undefined,
    )
    expect(link.externalEventId).toBeTruthy()
    expect(link.lastError).toBeNull()
    expect(insertEvent).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      event: expect.objectContaining({
        allDay: false,
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=SU'],
        start: '2026-12-20T14:00:00.000Z',
        end: '2026-12-20T14:45:00.000Z',
      }),
    }))
    expect(commandCalls.some((c) => c.cmd === 'customers.interactions.update' && Boolean(c.input.meetingUrl))).toBe(true)

    // 2. Patch
    interactionRow.title = 'Demo with Acme (Updated)'
    interactionRow.participants = [{ email: 'new@acme.com', role: 'attendee' }]
    interactionRow.scheduledAt = '2026-03-28T23:00:00.000Z'
    interactionRow.durationMinutes = null
    interactionRow.timezone = 'Europe/Warsaw'
    interactionRow.allDay = true
    interactionRow.recurrenceRule = 'RRULE:FREQ=WEEKLY;BYDAY=SU'
    const r2 = await runOutboundSync(deps, { linkId: link.id, tenantId: TENANT_ID })
    expect(r2.action).toBe('patched_provider')
    expect(link.contentHash).not.toBe(insertHash)
    expect(link.attendeeEmailHashes).toEqual([hashAttendeeEmail('new@acme.com')])
    expect(link.syncedInteractionUpdatedAt).toEqual(interactionRow.updatedAt)
    expect(patchEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      event: expect.objectContaining({
        allDay: true,
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=SU'],
        start: '2026-03-28T23:00:00.000Z',
        end: '2026-03-29T22:00:00.000Z',
        timezone: 'Europe/Warsaw',
      }),
    }))

    // 3. Cancel after a newer watermark was already committed by another worker
    const newerWatermark = new Date('2026-12-15T13:00:00.000Z')
    link.syncedInteractionUpdatedAt = newerWatermark
    interactionRow.status = 'canceled'
    const r3 = await runOutboundSync(deps, { linkId: link.id, tenantId: TENANT_ID })
    expect(r3.action).toBe('cancelled_provider')
    expect(link.externalStatus).toBe('cancelled')

    expect(link.syncedInteractionUpdatedAt).toEqual(newerWatermark)
    // 4. Delete flow
    const copy = Object.assign(new CalendarEventLink(), link, {
      id: randomUUID(), attendeeEmailHashes: [], isPrimary: false,
    })
    if (undo) {
      jest.spyOn(fake, 'deleteEvent').mockImplementationOnce(async () => {
        link.state = 'linked'
        store.links.push(copy)
      })
    }
    interactionRow.deletedAt = new Date('2026-12-15T13:00:00.000Z')
    link.state = 'deleting'
    const r4 = await runOutboundSync(deps, { linkId: link.id, tenantId: TENANT_ID })
    expect(r4.action).toBe('deleted_provider')
    expect(link.state).toBe('unlinked')
    expect(link.unlinkReason).toBe('crm_delete')
    if (undo) {
      expect(copy).toMatchObject({ placement: 'external', interactionId: null, detachedFromInteractionId: null })
      expect(copy.replaceNextAt).toBeInstanceOf(Date)
      expect(deps.applyDeps.queues.enqueueReplace).toHaveBeenCalledWith(expect.objectContaining({ linkId: copy.id }))
    }
  })

  it.each([
    { visible: false, baseKind: null, action: 'noop' },
    { visible: true, baseKind: null, action: 'skipped_non_syncable_kind' },
    { visible: true, baseKind: 'email', action: 'skipped_non_syncable_kind' },
  ])('does not push an interaction with visibility $visible and base kind $baseKind', async ({ visible, baseKind, action }) => {
    const conn = Object.assign(new CalendarConnection(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'fake_calendar',
      userId: USER_ID,
      status: 'active',
    })
    const link = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      providerKey: 'fake_calendar',
      placement: 'interaction',
      isPrimary: true,
      interactionId: INTERACTION_ID,
      origin: 'crm',
      state: 'linked',
      pushEnabled: true,
    })
    const { em } = createMockDb(conn, [link])
    const adapter = new FakeCalendarProviderAdapter()
    const insertEvent = jest.spyOn(adapter, 'insertEvent')
    const res = await runOutboundSync(
      {
        em,
        getAdapter: () => adapter,
        describeInteraction: async () => ({ visible, baseKind }),
        applyDeps: {
          em,
          commands: { execute: jest.fn() },
          interactions: {
            findById: jest.fn(async () => ({ id: INTERACTION_ID, updatedAt: new Date(), deletedAt: null })),
            toStoredSyncedFields: (r) => r,
          },
          queues: { enqueueReplace: jest.fn(), enqueueOutbound: jest.fn(), enqueueDemote: jest.fn() },
        },
        demotionDeps: {} as never,
      },
      { linkId: link.id, tenantId: TENANT_ID },
    )
    expect(res.action).toBe(action)
    expect(insertEvent).not.toHaveBeenCalled()
  })

  it('returns noop without calling provider when the connection owner is deactivated (#13938)', async () => {
    const conn = Object.assign(new CalendarConnection(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'fake_calendar',
      userId: USER_ID,
      status: 'active',
      leaseEpoch: '1',
      channelGeneration: '1',
    })
    const link = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      providerKey: 'fake_calendar',
      placement: 'interaction',
      isPrimary: true,
      interactionId: INTERACTION_ID,
      state: 'linked',
      pushEnabled: true,
    })
    const { em } = createMockDb(conn, [link], { ownerActive: false })
    const fake = new FakeCalendarProviderAdapter()
    const insertEvent = jest.spyOn(fake, 'insertEvent')

    const res = await runOutboundSync(
      {
        em,
        getAdapter: () => fake,
        applyDeps: {
          em,
          interactions: {
            findById: jest.fn(async () => ({ id: INTERACTION_ID, updatedAt: new Date(), deletedAt: null })),
            toStoredSyncedFields: (r) => r,
          },
          queues: { enqueueReplace: jest.fn(), enqueueOutbound: jest.fn(), enqueueDemote: jest.fn() },
        },
        demotionDeps: {} as never,
      },
      { linkId: link.id, tenantId: TENANT_ID },
    )
    expect(res).toEqual({ action: 'noop' })
    expect(insertEvent).not.toHaveBeenCalled()
  })
})

describe('calendar_sync.interaction-link response enricher', () => {
  it('enriches interactions in one batched query with sharedWith count', async () => {
    const conn = Object.assign(new CalendarConnection(), { id: randomUUID(), userId: USER_ID })
    const l1 = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      providerKey: 'google_calendar',
      placement: 'interaction',
      isPrimary: true,
      isOrganizer: true,
      origin: 'provider',
      interactionId: INTERACTION_ID,
      htmlLink: 'https://calendar.google.com/event/1',
      conferencePending: false,
      state: 'linked',
    })
    const l2 = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      providerKey: 'google_calendar',
      placement: 'interaction',
      isPrimary: false,
      isOrganizer: false,
      origin: 'provider',
      interactionId: INTERACTION_ID,
      state: 'linked',
    })
    const { em } = createMockDb(conn, [l1, l2])
    const enricher = enrichers[0]
    const enriched = await enricher.enrichMany!(
      [{ id: INTERACTION_ID }, { id: '99999999-9999-4999-8999-999999999999' }],
      { em, tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID } as never,
    )
    expect(enriched[0]._calendarSync).toEqual({
      linked: true,
      providerKey: 'google_calendar',
      htmlLink: 'https://calendar.google.com/event/1',
      origin: 'provider',
      isOrganizer: true,
      conferencePending: false,
      sharedWith: 1,
    })
    expect(enriched[1]._calendarSync).toMatchObject({ linked: false, sharedWith: 0 })
    const [colleague] = await enricher.enrichMany!([{ id: INTERACTION_ID }], {
      em, tenantId: TENANT_ID, organizationId: ORG_ID, userId: randomUUID(),
    } as never)
    expect(colleague._calendarSync).toMatchObject({ linked: true, htmlLink: null, isOrganizer: false })
  })
})
