import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarInteractionStatus,
} from '../../data/entities'
import { createAutoCreatePeopleHandler, parseAttendeePersonName } from '../auto-create-people'
import { hashAttendeeEmail } from '../content-hash'
import '../../commands/promote'
import personChangedHandler from '../../subscribers/person-changed'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OWNER_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'
const PERSON_ID = '55555555-5555-4555-8555-555555555555'

jest.mock('../queues', () => ({
  ...jest.requireActual('../queues'),
  enqueuePromote: jest.fn(async () => {}),
  enqueueInboundWork: jest.fn(async () => {}),
}))

import { enqueuePromote, enqueueInboundWork } from '../queues'

describe('parseAttendeePersonName & autoCreatePeople', () => {
  it('splits multi-token display name on last space and falls back to email local part', () => {
    expect(parseAttendeePersonName('Mary Jane Watson', 'mj@acme.com')).toEqual({
      displayName: 'Mary Jane Watson',
      firstName: 'Mary Jane',
      lastName: 'Watson',
    })
    expect(parseAttendeePersonName(null, 'prospect@client.io')).toEqual({
      displayName: 'prospect',
      firstName: 'prospect',
    })
  })

  it('locks per attendee in ascending hash order and creates only unmatched people', async () => {
    const lockOrder: string[] = []
    const createdPayloads: Array<Record<string, unknown>> = []
    const em = {
      fork: jest.fn(),
      transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
      getConnection: jest.fn(() => ({
        execute: jest.fn(async (_sql: string, params: unknown[]) => {
          if (params?.[0]) lockOrder.push(String(params[0]))
          return []
        }),
      })),
    }
    em.fork.mockReturnValue(em)

    const handler = createAutoCreatePeopleHandler({
      em: em as unknown as EntityManager,
      personMatcher: {
        matchPeopleByEmails: jest.fn(async ({ emails }) => {
          if (emails[0] === 'existing@client.io') return new Map([['existing@client.io', PERSON_ID]])
          return new Map()
        }),
      },
      commands: {
        execute: jest.fn(async (_cmd, input, options) => {
          await options.beforeTransactionalWrite(em)
          createdPayloads.push(input)
          return { entityId: randomUUID() }
        }),
      },
    })

    const ids = await handler({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'google_calendar',
      eligibleAttendees: [
        { email: 'new@client.io', name: 'Alex Rivera', status: 'accepted', self: false, resource: false, organizer: false },
        { email: 'existing@client.io', name: 'Existing', status: 'accepted', self: false, resource: false, organizer: false },
      ],
    })

    expect(ids).toHaveLength(2)
    expect(ids).toContain(PERSON_ID)
    expect(createdPayloads).toHaveLength(1)
    expect(createdPayloads[0]).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      displayName: 'Alex Rivera',
      firstName: 'Alex',
      lastName: 'Rivera',
      primaryEmail: 'new@client.io',
      source: 'calendar_sync:google_calendar',
      syncOrigin: 'calendar_sync',
    })
    // Verify hashes locked in ascending sorted order
    const expectedHashes = [
      `calendar_sync:attendee:${ORG_ID}:${hashAttendeeEmail('new@client.io')}`,
    ].sort()
    expect(lockOrder).toEqual(expectedHashes)
  })
})

describe('calendar_sync.external_event.promote command', () => {
  const promoteCmd = commandRegistry.get('calendar_sync.external_event.promote')!

  function setupPromoteFixture(opts: {
    isPrivate?: boolean
    kind?: 'meeting' | 'focus_time' | 'out_of_office'
    shareEventDetails?: boolean
    viewerUserId?: string
    onCreate?: (id: string) => void
    description?: string | null
  }) {
    const conn = Object.assign(new CalendarConnection(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'google_calendar',
      userId: OWNER_ID,
      status: 'active',
      shareEventDetails: opts.shareEventDetails ?? true,
      importInteractionType: 'meeting',
    })
    const link = Object.assign(new CalendarEventLink(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      connection: conn,
      providerKey: 'google_calendar',
      placement: 'external',
      isPrimary: false,
      icalUid: 'promote-uid',
      instanceKey: '',
      origin: 'provider',
      state: 'linked',
      attendeeEmailHashes: [hashAttendeeEmail('client@acme.com')],
    })
    const ext = Object.assign(new CalendarExternalEvent(), {
      id: randomUUID(),
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      link,
      connectionId: conn.id,
      ownerUserId: OWNER_ID,
      providerKey: 'google_calendar',
      kind: opts.kind ?? 'meeting',
      isPrivate: opts.isPrivate ?? false,
      isBusy: true,
      allDay: false,
      startsAt: new Date('2026-12-16T10:00:00.000Z'),
      endsAt: new Date('2026-12-16T11:00:00.000Z'),
      title: 'Customer Sync',
      description: opts.description ?? null,
      attendees: [{ email: 'client@acme.com', name: 'Client', status: 'accepted', isOrganizer: false, isResource: false }],
    })

    const store = {
      connections: [conn],
      links: [link],
      externals: [ext],
      statuses: [] as CalendarInteractionStatus[],
    }
    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
        const list =
          entity === CalendarEventLink
            ? store.links
            : entity === CalendarExternalEvent
              ? store.externals
              : []
        return list.filter((row: unknown) => {
          const r = row as Record<string, unknown>
          if (where.interactionId && r.interactionId !== where.interactionId) return false
          if (where.placement && r.placement !== where.placement) return false
          if (where.deletedAt === null && r.deletedAt != null) return false
          return true
        })
      }),
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
        if (entity === CalendarExternalEvent) {
          return store.externals.find((e) => !where.id || e.id === where.id) ?? null
        }
        if (entity === CalendarConnection) return conn
        if (entity === CalendarEventLink) {
          if (where.isPrimary === true) return store.links.find((l) => l.isPrimary) ?? null
          return store.links.find((l) => !where.id || l.id === where.id) ?? null
        }
        if (entity === CalendarInteractionStatus) return store.statuses[0] ?? null
        return null
      }),
      create: jest.fn((entity: new () => Record<string, unknown>, data: Record<string, unknown>) =>
        Object.assign(new entity(), { id: randomUUID(), ...data }),
      ),
      persist: jest.fn((obj: unknown) => {
        if (obj instanceof CalendarInteractionStatus) store.statuses.push(obj)
      }),
      flush: jest.fn(async () => {}),
      fork: jest.fn(),
      transactional: jest.fn(async (fn: (trx: unknown) => Promise<unknown>) => fn(em)),
    }
    em.fork.mockReturnValue(em)

    const executed: string[] = []
    const executedInputs: Array<{ cmdId: string; input: Record<string, unknown> }> = []
    const ctx: CommandRuntimeContext = {
      container: {
        resolve: (key: string) => {
          if (key === 'em') return em
          if (key === 'customerInteractionAccess') return {
            readSyncSnapshot: async () => null,
            resolvePersonLabels: async () => ({ [PERSON_ID]: 'CRM attendee' }),
          }
          if (key === 'commandBus') {
            return {
              execute: jest.fn(async (cmdId: string, payload: { input: Record<string, unknown> & { id?: string } }) => {
                executed.push(cmdId)
                if (cmdId === 'customers.interactions.create' && payload.input.id) opts.onCreate?.(payload.input.id)
                executedInputs.push({ cmdId, input: payload.input })
                return { result: { interactionId: payload.input.id ?? randomUUID() } }
              }),
            }
          }
          return undefined
        },
      } as unknown as CommandRuntimeContext['container'],
      auth: {
        sub: opts.viewerUserId ?? OWNER_ID,
        tenantId: TENANT_ID,
        orgId: ORG_ID,
        roles: ['admin'],
      },
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    }

    return { conn, link, ext, ctx, executed, executedInputs, store }
  }

  it('rejects non-owner on private/unshared event with 403 details_hidden', async () => {
    const f = setupPromoteFixture({ isPrivate: true, viewerUserId: OTHER_USER_ID })
    await expect(
      promoteCmd.execute({ externalEventId: f.ext.id, entityId: PERSON_ID }, f.ctx),
    ).rejects.toMatchObject({ status: 403, body: { code: 'details_hidden' } })
  })

  it('rejects focus_time/out_of_office with 409 kind_not_promotable', async () => {
    const f = setupPromoteFixture({ kind: 'focus_time' })
    await expect(
      promoteCmd.execute({ externalEventId: f.ext.id, entityId: PERSON_ID }, f.ctx),
    ).rejects.toMatchObject({ status: 409, body: { code: 'kind_not_promotable' } })
  })

  it('requires confirmSharePrivate when owner promotes their own private event', async () => {
    const f = setupPromoteFixture({ isPrivate: true })
    await expect(
      promoteCmd.execute({ externalEventId: f.ext.id, entityId: PERSON_ID }, f.ctx),
    ).rejects.toMatchObject({ status: 409, body: { code: 'confirmation_required' } })
  })

  it('rejects a person outside the connection scope before reservation', async () => {
    const fixture = setupPromoteFixture({})
    await expect(promoteCmd.execute({
      externalEventId: fixture.ext.id, entityId: randomUUID(),
    }, fixture.ctx)).rejects.toMatchObject({ status: 404 })
    expect(fixture.link.placement).toBe('external')
    expect(fixture.executed).toEqual([])
  })

  it('releases the entire reservation when CRM creation fails with a sibling attached', async () => {
    const failure = new Error('CRM rejected the meeting')
    const siblingId = randomUUID()
    const f = setupPromoteFixture({
      onCreate(id) {
        f.store.links.push(Object.assign(new CalendarEventLink(), f.link, {
          id: siblingId, interactionId: id, isPrimary: false, state: 'linked',
        }))
        throw failure
      },
    })
    await expect(promoteCmd.execute({ externalEventId: f.ext.id, entityId: PERSON_ID }, f.ctx)).rejects.toThrow(failure)
    expect(f.store.links).toHaveLength(2)
    for (const link of f.store.links) {
      expect(link).toMatchObject({ state: 'linked', placement: 'external', isPrimary: false, interactionId: null })
    }
    expect(f.store.links[1].replaceNextAt).toBeInstanceOf(Date)
    expect(enqueueInboundWork).toHaveBeenCalledWith(expect.objectContaining({ kind: 'replace', linkId: siblingId }))
  })

  it('undoes only the attached copy when a promotion joined a shared meeting', async () => {
    const fixture = setupPromoteFixture({})
    const interactionId = randomUUID()
    Object.assign(fixture.link, { placement: 'interaction', interactionId, isPrimary: false })
    await promoteCmd.undo!({
      input: { externalEventId: fixture.ext.id },
      ctx: fixture.ctx,
      logEntry: {
        commandPayload: {
          undo: {
            after: {
              interactionId, created: false, attachedLinkId: fixture.link.id,
              tenantId: TENANT_ID, organizationId: ORG_ID,
            },
          },
        },
      },
    })
    expect(fixture.executed).not.toContain('customers.interactions.delete')
    expect(fixture.link).toMatchObject({ placement: 'external', interactionId: null })
  })

  it('promotes with entityId and sets sticky auto_promote_suppressed_at on undo', async () => {
    const f = setupPromoteFixture({ isPrivate: true })
    const res = (await promoteCmd.execute(
      { externalEventId: f.ext.id, entityId: PERSON_ID, confirmSharePrivate: true },
      f.ctx,
    )) as { interactionId: string; created: boolean }

    expect(res.created).toBe(true)
    expect(f.link.placement).toBe('interaction')
    expect(f.link.interactionId).toBe(res.interactionId)

    await promoteCmd.undo!({
      input: { externalEventId: f.ext.id },
      ctx: f.ctx,
      logEntry: {
        commandPayload: {
          undo: {
            after: {
              interactionId: res.interactionId,
              tenantId: TENANT_ID,
              organizationId: ORG_ID,
              created: true,
            },
          },
        },
      },
    })

    expect(f.executed).toContain('customers.interactions.delete')
    expect(f.link.placement).toBe('external')
    expect(f.link.autoPromoteSuppressedAt).toBeInstanceOf(Date)
  })

  it('sets bodyFormat to text when promoting an external event containing HTML-like text', async () => {
    const description = 'Agenda\n<div id="marker" title="scan">m</div>'
    const f = setupPromoteFixture({ description })
    const res = (await promoteCmd.execute(
      { externalEventId: f.ext.id, entityId: PERSON_ID },
      f.ctx,
    )) as { interactionId: string; created: boolean }

    expect(res.created).toBe(true)
    const createCall = f.executedInputs.find((entry) => entry.cmdId === 'customers.interactions.create')
    expect(createCall).toBeDefined()
    expect(createCall!.input).toMatchObject({
      body: description,
      bodyFormat: 'text',
    })
  })
})

describe('person-changed subscriber', () => {
  it('enqueues promote for matching non-private external links', async () => {
    ;(enqueuePromote as jest.Mock).mockClear()
    const execute = jest.fn(async () => [
      {
        id: 'link-1',
        ical_uid: 'uid-match',
        instance_key: '',
        placement: 'external',
        is_primary: false,
        managed_person_ids: null,
      },
    ])
    const em = {
      fork: jest.fn(),
      getConnection: jest.fn(() => ({ execute })),
    }
    em.fork.mockReturnValue(em)

    await personChangedHandler(
      {
        entityId: PERSON_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        primaryEmail: 'client@acme.com',
      },
      {
        eventName: 'customers.person.created',
        resolve: <T,>(key: string) => (key === 'em' ? em : undefined) as T,
      },
    )

    expect(enqueuePromote).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      meetingKey: 'uid-match:',
      icalUid: 'uid-match',
      instanceKey: '',
      entityId: PERSON_ID,
      trigger: 'person_created',
    })
  })
})
