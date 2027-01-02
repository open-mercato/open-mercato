import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createEventBus } from '@open-mercato/events'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '../../data/entities'
import userDeactivatedPause, { metadata as pauseMeta } from '../../subscribers/user-deactivated-pause'
import pollTick from '../poll-tick'
import pollChannel from '../poll-channel'

const enqueueMock = jest.fn(async () => 'job-id')
jest.mock('../../lib/queue', () => {
  const actual = jest.requireActual('../../lib/queue')
  return {
    ...actual,
    getCommunicationChannelsQueue: jest.fn(() => ({ enqueue: enqueueMock })),
  }
})

const emitChannelEventMock = jest.fn(async () => undefined)
jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: (...args: unknown[]) => emitChannelEventMock(...args),
}))

describe('Deactivated user channel sync integration (#13938)', () => {
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const deactivatedUserId = randomUUID()
  const activeUserId = randomUUID()

  beforeEach(() => {
    jest.clearAllMocks()
  })

  function createInMemoryStore() {
    const users = [
      { id: deactivatedUserId, tenantId, organizationId, isConfirmed: true, deletedAt: null },
      { id: activeUserId, tenantId, organizationId, isConfirmed: true, deletedAt: null },
    ]
    const channels = [
      {
        id: randomUUID(),
        tenantId,
        organizationId,
        userId: deactivatedUserId,
        providerKey: 'imap',
        channelType: 'email',
        status: 'connected',
        isActive: true,
        isPrimary: true,
        credentialsRef: randomUUID(),
        capabilities: { realtimePush: false },
        pollIntervalSeconds: 60,
        lastPolledAt: null as Date | null,
        lastError: null as string | null,
        channelState: null,
        inboundSources: null,
        inboundSourcesUpdatedAt: null,
        lifecycleGeneration: '1',
        deletedAt: null as Date | null,
      },
      {
        id: randomUUID(),
        tenantId,
        organizationId,
        userId: activeUserId,
        providerKey: 'imap',
        channelType: 'email',
        status: 'connected',
        isActive: true,
        isPrimary: true,
        credentialsRef: randomUUID(),
        capabilities: { realtimePush: false },
        pollIntervalSeconds: 60,
        lastPolledAt: null as Date | null,
        lastError: null as string | null,
        channelState: null,
        inboundSources: null,
        inboundSourcesUpdatedAt: null,
        lifecycleGeneration: '1',
        deletedAt: null as Date | null,
      },
      {
        id: randomUUID(),
        tenantId,
        organizationId,
        userId: null as string | null,
        providerKey: 'imap',
        channelType: 'email',
        status: 'connected',
        isActive: true,
        isPrimary: false,
        credentialsRef: randomUUID(),
        capabilities: { realtimePush: false },
        pollIntervalSeconds: 60,
        lastPolledAt: null as Date | null,
        lastError: null as string | null,
        channelState: null,
        inboundSources: null,
        inboundSourcesUpdatedAt: null,
        lifecycleGeneration: '1',
        deletedAt: null as Date | null,
      },
    ]

    const matchWhere = (row: Record<string, unknown>, where: Record<string, unknown>): boolean => {
      for (const [key, val] of Object.entries(where)) {
        if (key === '$or' && Array.isArray(val)) {
          if (!val.some((clause) => matchWhere(row, clause as Record<string, unknown>))) return false
          continue
        }
        const field = row[key]
        if (val === null) {
          if (field !== null && field !== undefined) return false
        } else if (val && typeof val === 'object' && !(val instanceof Date)) {
          const ops = val as Record<string, unknown>
          if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(field)) return false
          if ('$ne' in ops && field === ops.$ne) return false
          if ('$lt' in ops && (!(field instanceof Date) || field.getTime() >= (ops.$lt as Date).getTime())) return false
        } else if (field !== val) {
          return false
        }
      }
      return true
    }

    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
        const list = entity === User ? users : entity === CommunicationChannel ? channels : []
        return list.filter((row) => matchWhere(row as unknown as Record<string, unknown>, where))
      }),
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown> = {}) => {
        const list = entity === User ? users : entity === CommunicationChannel ? channels : []
        return list.find((row) => matchWhere(row as unknown as Record<string, unknown>, where)) ?? null
      }),
      flush: jest.fn(async () => undefined),
      fork: jest.fn(),
      transactional: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(em)),
    }
    em.fork.mockReturnValue(em)
    return { em: em as unknown as EntityManager, users, channels }
  }

  it('stops polling immediately on deactivation even before the subscriber runs, and pauses only personal channels once auth.user.updated is dispatched', async () => {
    const { em, users, channels } = createInMemoryStore()
    const [deactivatedChannel, activeChannel, sharedChannel] = channels
    const fetchHistory = jest.fn(async () => ({ messages: [], hasMore: false }))
    const resolve = <T,>(name: string): T => {
      if (name === 'em') return em as unknown as T
      if (name === 'channelAdapterRegistry') return { get: () => ({ fetchHistory }) } as unknown as T
      if (name === 'commandBus') return { execute: jest.fn(async () => ({ result: {} })) } as unknown as T
      return null as unknown as T
    }

    // 1. Deactivate the user (simulating PUT /api/auth/users { isConfirmed: false } or SCIM deactivation)
    users[0].isConfirmed = false

    // 2. Race window BEFORE auth.user.updated subscriber runs:
    //    channel row still has isActive=true, yet poll-tick and poll-channel must skip it
    await pollTick(
      { id: 'tick-1', createdAt: new Date().toISOString(), payload: { scope: { tenantId, organizationId } } },
      { jobId: 'tick-1', attemptNumber: 1, queueName: 'communication-channels-poll-tick', resolve },
    )
    expect(enqueueMock.mock.calls.map((c) => (c[0] as { channelId: string }).channelId).sort()).toEqual(
      [activeChannel.id, sharedChannel.id].sort(),
    )

    // Direct poll-channel job for deactivated user's channel must not call provider
    await pollChannel(
      {
        id: 'poll-deactivated',
        createdAt: new Date().toISOString(),
        payload: { channelId: deactivatedChannel.id, scope: { tenantId, organizationId }, attempt: 1 },
      },
      { jobId: 'poll-deactivated', attemptNumber: 1, queueName: 'communication-channels-poll', resolve },
    )
    expect(fetchHistory).not.toHaveBeenCalled()

    // Direct poll-channel job for active user and shared channel must continue normally
    await pollChannel(
      {
        id: 'poll-active',
        createdAt: new Date().toISOString(),
        payload: { channelId: activeChannel.id, scope: { tenantId, organizationId }, attempt: 1 },
      },
      { jobId: 'poll-active', attemptNumber: 1, queueName: 'communication-channels-poll', resolve },
    )
    await pollChannel(
      {
        id: 'poll-shared',
        createdAt: new Date().toISOString(),
        payload: { channelId: sharedChannel.id, scope: { tenantId, organizationId }, attempt: 1 },
      },
      { jobId: 'poll-shared', attemptNumber: 1, queueName: 'communication-channels-poll', resolve },
    )
    expect(fetchHistory).toHaveBeenCalledTimes(2)

    // 3. Dispatch auth.user.updated through the real event bus -> pauses personal channel only
    const bus = createEventBus({ resolve })
    bus.on(pauseMeta.event, userDeactivatedPause as never, pauseMeta)
    const dispatchResults = await bus.dispatchQueued!('auth.user.updated', {
      id: deactivatedUserId,
      tenantId,
      organizationId,
    }, { tenantId, organizationId })
    expect(dispatchResults).toHaveLength(1)
    expect(dispatchResults[0].error).toBeUndefined()

    expect(deactivatedChannel.isActive).toBe(false)
    expect(deactivatedChannel.lastError).toBe('user-deactivated')
    expect(activeChannel.isActive).toBe(true)
    expect(sharedChannel.isActive).toBe(true)
    expect(emitChannelEventMock).toHaveBeenCalledWith(
      'communication_channels.channel.disconnected',
      expect.objectContaining({ channelId: deactivatedChannel.id, userId: deactivatedUserId }),
      { persistent: true, tenantId, organizationId },
    )
  })
})
