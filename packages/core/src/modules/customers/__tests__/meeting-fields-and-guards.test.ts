import {
  interactionCreateSchema,
  interactionUpdateSchema,
} from '../data/validators'
import {
  clearInapplicableCoreFields,
  findInapplicableCoreFields,
  omitHiddenCoreClears,
} from '../lib/calendar/interactionApplicability'
import { calendarEventTypes } from '../calendar-event-types'
import { defaultEncryptionMaps } from '../encryption'
import { commandRegistry } from '@open-mercato/shared/lib/commands'
import '../commands/interactions'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const INTERACTION_ID = '33333333-3333-4333-8333-333333333333'

describe('CustomerInteraction meeting fields & validators', () => {
  const baseCreate = {
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    interactionType: 'meeting',
    title: 'Product demo',
  }

  it('accepts valid meetingUrl, meetingProvider, and meetingDetails', () => {
    const parsed = interactionCreateSchema.parse({
      ...baseCreate,
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      meetingProvider: 'google_meet',
      meetingDetails: {
        conferenceId: 'abc-defg-hij',
        entryPoints: [
          { type: 'video', uri: 'https://meet.google.com/abc-defg-hij', label: 'Meet' },
          { type: 'phone', uri: 'tel:+1-555-0100', pin: '1234', regionCode: 'US' },
          { type: 'sip', uri: 'sip:abc@meet.example.com' },
          { type: 'more', uri: 'https://tel.meet/abc-defg-hij' },
        ],
        notes: 'Join 5 minutes early',
      },
    })
    expect(parsed.meetingUrl).toBe('https://meet.google.com/abc-defg-hij')
    expect(parsed.meetingProvider).toBe('google_meet')
    expect(parsed.meetingDetails?.entryPoints).toHaveLength(4)
  })

  it('rejects javascript: and data: meetingUrl and invalid meetingProvider', () => {
    expect(
      interactionCreateSchema.safeParse({ ...baseCreate, meetingUrl: 'javascript:alert(1)' }).success,
    ).toBe(false)
    expect(
      interactionCreateSchema.safeParse({ ...baseCreate, meetingUrl: 'data:text/html,hi' }).success,
    ).toBe(false)
    expect(
      interactionCreateSchema.safeParse({ ...baseCreate, meetingProvider: 'Google Meet' }).success,
    ).toBe(false)
  })

  it('rejects disallowed schemes in meetingDetails.entryPoints and unknown keys', () => {
    expect(
      interactionCreateSchema.safeParse({
        ...baseCreate,
        meetingDetails: {
          entryPoints: [{ type: 'video', uri: 'http://meet.google.com/insecure' }],
        },
      }).success,
    ).toBe(false)
    expect(
      interactionCreateSchema.safeParse({
        ...baseCreate,
        meetingDetails: {
          entryPoints: [{ type: 'phone', uri: 'https://example.com' }],
        },
      }).success,
    ).toBe(false)
    expect(
      interactionCreateSchema.safeParse({
        ...baseCreate,
        meetingDetails: {
          unexpectedKey: 'boom',
        },
      }).success,
    ).toBe(false)
  })

  it('supports updating and clearing meeting fields via interactionUpdateSchema', () => {
    const parsed = interactionUpdateSchema.parse({
      id: INTERACTION_ID,
      meetingUrl: null,
      meetingProvider: null,
      meetingDetails: null,
    })
    expect(parsed.meetingUrl).toBeNull()
    expect(parsed.meetingProvider).toBeNull()
    expect(parsed.meetingDetails).toBeNull()
  })
})

describe('meetingUrl calendar event type applicability', () => {
  const byKey = new Map(calendarEventTypes.map((def) => [def.key, def.behavior]))

  it('allows meetingUrl on meeting and event base kinds', () => {
    expect(findInapplicableCoreFields(byKey.get('meeting')!, { meetingUrl: 'https://meet.google.com/a' })).toEqual([])
    expect(findInapplicableCoreFields(byKey.get('event')!, { meetingUrl: 'https://meet.google.com/a' })).toEqual([])
  })

  it('flags and clears meetingUrl/meetingProvider/meetingDetails on non-meeting kinds', () => {
    const taskBehavior = byKey.get('task')!
    const values = {
      meetingUrl: 'https://meet.google.com/a',
      meetingProvider: 'google_meet',
      meetingDetails: { conferenceId: 'a' },
    }
    expect(findInapplicableCoreFields(taskBehavior, values)).toEqual(['meetingUrl'])
    expect(clearInapplicableCoreFields(taskBehavior, values)).toEqual({
      meetingUrl: null,
      meetingProvider: null,
      meetingDetails: null,
    })
    expect(
      omitHiddenCoreClears(taskBehavior, { meetingUrl: null, meetingProvider: null, meetingDetails: null, title: 'x' }),
    ).toEqual({ title: 'x' })
  })
})

describe('customers:customer_interaction encryption map', () => {
  it('encrypts title, body, meeting_url, meeting_details, and participants', () => {
    const map = defaultEncryptionMaps.find((entry) => entry.entityId === 'customers:customer_interaction')
    expect(map).toBeDefined()
    const fields = map!.fields.map((f) => f.field)
    expect(fields).toEqual(expect.arrayContaining(['title', 'body', 'meeting_url', 'meeting_details', 'participants']))
  })
})

describe('customers.interactions cancel/delete beforeTransactionalWrite support', () => {
  function createTransactionalHarness(interactionRow: Record<string, unknown>) {
    const order: string[] = []
    let inTransaction = false
    const em = {
      isInTransaction: jest.fn(() => inTransaction),
      getTransactionContext: jest.fn(() => null),
      begin: jest.fn(async () => { inTransaction = true; order.push('begin') }),
      commit: jest.fn(async () => { inTransaction = false; order.push('commit') }),
      rollback: jest.fn(async () => { inTransaction = false; order.push('rollback') }),
      flush: jest.fn(async () => { order.push('flush') }),
      findOne: jest.fn(async () => interactionRow),
      find: jest.fn(async () => []),
      execute: jest.fn(async () => [{ entity_id: null, updated_at: interactionRow.updatedAt }]),
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)
    const dataEngine = {
      emitOrmEntityEvent: jest.fn(async () => { order.push('side-effect') }),
      markOrmEntityChange: jest.fn(),
      flushOrmEntityChanges: jest.fn(async () => { order.push('side-effect') }),
    }
    const eventBus = {
      emitEvent: jest.fn(async () => { order.push('event') }),
    }
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return dataEngine
        if (name === 'eventBus') return eventBus
        throw new Error(`unexpected resolve: ${name}`)
      }),
    }
    return { em, order, container }
  }

  it('invokes beforeTransactionalWrite inside the cancel transaction before flush and commit', async () => {
    const row: Record<string, unknown> = {
      id: INTERACTION_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      interactionType: 'meeting',
      status: 'planned',
      entity: null,
      updatedAt: new Date(),
      deletedAt: null,
    }
    const { order, container } = createTransactionalHarness(row)
    const cmd = commandRegistry.get('customers.interactions.cancel')
    expect(cmd).toBeDefined()

    await cmd!.execute(
      { id: INTERACTION_ID },
      {
        container: container as never,
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID } as never,
        organizationScope: { tenantId: TENANT_ID, selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID] } as never,
        selectedOrganizationId: ORG_ID,
        organizationIds: [ORG_ID],
        beforeTransactionalWrite: async () => { order.push('beforeTransactionalWrite') },
      },
    )

    expect(order.indexOf('begin')).toBeLessThan(order.indexOf('beforeTransactionalWrite'))
    expect(order.indexOf('beforeTransactionalWrite')).toBeLessThan(order.indexOf('flush'))
    expect(order.indexOf('flush')).toBeLessThan(order.indexOf('commit'))
    expect(order.indexOf('commit')).toBeLessThan(order.indexOf('event'))
  })

  it('rolls back delete transaction and skips side effects when beforeTransactionalWrite throws', async () => {
    const row: Record<string, unknown> = {
      id: INTERACTION_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      interactionType: 'meeting',
      status: 'planned',
      entity: null,
      updatedAt: new Date(),
      deletedAt: null,
    }
    const { order, container } = createTransactionalHarness(row)
    const cmd = commandRegistry.get('customers.interactions.delete')
    expect(cmd).toBeDefined()

    await expect(
      cmd!.execute(
        { id: INTERACTION_ID },
        {
          container: container as never,
          auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID } as never,
          organizationScope: { tenantId: TENANT_ID, selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID] } as never,
          selectedOrganizationId: ORG_ID,
          organizationIds: [ORG_ID],
          beforeTransactionalWrite: async () => {
            order.push('beforeTransactionalWrite')
            throw new Error('fence_lost')
          },
        },
      ),
    ).rejects.toThrow('fence_lost')

    expect(order).toEqual(['begin', 'beforeTransactionalWrite', 'rollback'])
    expect(row.deletedAt).toBeNull()
  })
})
