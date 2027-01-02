import { randomUUID } from 'node:crypto'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { CalendarChannelSetup, CalendarConnection, CalendarEventLink, CalendarExternalEvent, CalendarSeriesIdentity } from '../../data/entities'
import { Migration20261227201500_calendar_sync_share_event_details_default } from '../../migrations/Migration20261227201500_calendar_sync_share_event_details_default'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  deriveDesiredConnectionState,
  deriveSetupState,
  reconcileCalendarChannelLifecycle,
  runFencedConnectionCleanup,
  isSetupAttemptEligible,
} from '../lifecycle'
import { buildCalendarProviderAuthContext, type ChannelRowSnapshot } from '../channel-reader'

function makeChannel(overrides: Partial<ChannelRowSnapshot> = {}): ChannelRowSnapshot {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    tenantId: '22222222-2222-4222-8222-222222222222',
    organizationId: '33333333-3333-4333-8333-333333333333',
    userId: '44444444-4444-4444-8444-444444444444',
    providerKey: 'fake_calendar',
    channelType: 'calendar',
    externalIdentifier: 'alice@example.com',
    status: 'connected',
    isActive: true,
    lifecycleGeneration: '1',
    channelState: null,
    updatedAt: null,
    deletedAt: null,
    ...overrides,
  }
}

describe('buildCalendarProviderAuthContext', () => {
  const channel = makeChannel({ credentialsRef: '55555555-5555-4555-8555-555555555555' })
  const em = {} as EntityManager

  it('uses the OAuth grant attached to the channel for calendar discovery', async () => {
    const resolve = jest.fn().mockResolvedValue(null)
    const resolveById = jest.fn().mockResolvedValue({ accessToken: 'test-calendar-token' })
    const { authCtx, cleanup } = await buildCalendarProviderAuthContext({
      em,
      channel,
      credentialsService: { resolve, resolveById },
    })
    try {
      expect(resolveById).toHaveBeenCalledWith(
        channel.credentialsRef,
        'channel_fake_calendar',
        { tenantId: channel.tenantId, organizationId: channel.organizationId, userId: channel.userId },
      )
      expect(resolve).not.toHaveBeenCalled()
      expect(authCtx.accessToken).toBe('test-calendar-token')
    } finally {
      cleanup()
    }
  })

  it('requires reconnect if the user-owned grant cannot be read', async () => {
    const resolve = jest.fn()
    const resolveById = jest.fn().mockResolvedValue(null)
    await expect(buildCalendarProviderAuthContext({
      em,
      channel,
      credentialsService: { resolve, resolveById },
    })).rejects.toMatchObject({ code: 'calendar_auth_error' })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('still uses provider credentials for a tenant-wide channel', async () => {
    const resolve = jest.fn().mockResolvedValue({ accessToken: 'test-tenant-token' })
    const resolveById = jest.fn()
    const tenantChannel = makeChannel({ userId: null, organizationId: null })
    const { authCtx, cleanup } = await buildCalendarProviderAuthContext({
      em,
      channel: tenantChannel,
      credentialsService: { resolve, resolveById },
    })
    try {
      expect(resolve).toHaveBeenCalledWith(
        'channel_fake_calendar',
        { tenantId: tenantChannel.tenantId, organizationId: tenantChannel.tenantId, userId: null },
      )
      expect(resolveById).not.toHaveBeenCalled()
      expect(authCtx.accessToken).toBe('test-tenant-token')
    } finally {
      cleanup()
    }
  })
})

describe('deriveDesiredConnectionState', () => {
  const baseConn = {
    status: 'active' as const,
    pausedReason: null,
    lastError: null,
    organizationId: '33333333-3333-4333-8333-333333333333',
  }

  it('maps deleted or missing channel to paused/channel_deleted', () => {
    expect(deriveDesiredConnectionState(null, baseConn)).toEqual({
      status: 'paused',
      pausedReason: 'channel_deleted',
      lastError: null,
    })
    expect(deriveDesiredConnectionState(makeChannel({ deletedAt: new Date() }), baseConn)).toEqual({
      status: 'paused',
      pausedReason: 'channel_deleted',
      lastError: null,
    })
  })

  it('maps requires_reauth, error, and disconnected channels accurately', () => {
    expect(deriveDesiredConnectionState(makeChannel({ status: 'requires_reauth' }), baseConn)).toEqual({
      status: 'requires_reauth',
      pausedReason: null,
      lastError: 'requires_reauth',
    })
    expect(deriveDesiredConnectionState(makeChannel({ status: 'error' }), baseConn)).toEqual({
      status: 'error',
      pausedReason: null,
      lastError: 'channel_error',
    })
    expect(deriveDesiredConnectionState(makeChannel({ status: 'disconnected' }), baseConn)).toEqual({
      status: 'paused',
      pausedReason: 'disconnect',
      lastError: null,
    })
    expect(deriveDesiredConnectionState(makeChannel({ status: 'connected', isActive: false }), baseConn)).toEqual({
      status: 'paused',
      pausedReason: 'disconnect',
      lastError: null,
    })
    expect(deriveDesiredConnectionState(makeChannel({ status: 'connected' }), baseConn, { ownerActive: false })).toEqual({
      status: 'paused',
      pausedReason: 'disconnect',
      lastError: null,
    })
  })

  it('keeps sticky sync errors on connected channels, but reactivates paused/requires_reauth/channel_error', () => {
    expect(
      deriveDesiredConnectionState(makeChannel({ status: 'connected' }), {
        ...baseConn,
        status: 'error',
        lastError: 'provider_unavailable',
      }),
    ).toEqual({
      status: 'error',
      pausedReason: null,
      lastError: 'provider_unavailable',
    })

    expect(
      deriveDesiredConnectionState(makeChannel({ status: 'connected' }), {
        ...baseConn,
        status: 'error',
        lastError: 'channel_error',
      }),
    ).toEqual({
      status: 'active',
      pausedReason: null,
      lastError: null,
    })

    expect(
      deriveDesiredConnectionState(makeChannel({ status: 'connected' }), {
        ...baseConn,
        status: 'paused',
        pausedReason: 'disconnect',
      }),
    ).toEqual({
      status: 'active',
      pausedReason: null,
      lastError: null,
    })
  })

  it('preserves organization_required invariant across all transitions for org-less connections', () => {
    const orgLess = { ...baseConn, organizationId: null, status: 'error' as const, lastError: 'organization_required' }
    expect(deriveDesiredConnectionState(makeChannel({ status: 'connected' }), orgLess)).toEqual({
      status: 'error',
      pausedReason: null,
      lastError: 'organization_required',
    })
    expect(deriveDesiredConnectionState(makeChannel({ status: 'disconnected' }), orgLess)).toEqual({
      status: 'paused',
      pausedReason: 'disconnect',
      lastError: 'organization_required',
    })
    expect(deriveDesiredConnectionState(makeChannel({ status: 'requires_reauth' }), orgLess)).toEqual({
      status: 'requires_reauth',
      pausedReason: null,
      lastError: 'organization_required',
    })
  })
})

describe('isSetupAttemptEligible', () => {
  const now = new Date('2026-12-15T12:00:00.000Z')
  const config = { discoveryMaxAttempts: 10 }

  it('allows immediate attempt when never attempted and not rate-limited', () => {
    expect(isSetupAttemptEligible({ attempts: 0, lastAttemptAt: null, retryAfterAt: null }, now, config)).toBe(true)
  })

  it('blocks when attempts reached cap or retryAfterAt is in the future', () => {
    expect(isSetupAttemptEligible({ attempts: 10, lastAttemptAt: null, retryAfterAt: null }, now, config)).toBe(false)
    expect(
      isSetupAttemptEligible(
        { attempts: 1, lastAttemptAt: null, retryAfterAt: new Date(now.getTime() + 60_000) },
        now,
        config,
      ),
    ).toBe(false)
  })

  it('enforces exponential backoff starting at 5 minutes', () => {
    // Attempt 1 -> 5 min backoff
    expect(
      isSetupAttemptEligible(
        { attempts: 1, lastAttemptAt: new Date(now.getTime() - 4 * 60_000), retryAfterAt: null },
        now,
        config,
      ),
    ).toBe(false)
    expect(
      isSetupAttemptEligible(
        { attempts: 1, lastAttemptAt: new Date(now.getTime() - 5 * 60_000), retryAfterAt: null },
        now,
        config,
      ),
    ).toBe(true)

    // Attempt 2 -> 10 min backoff
    expect(
      isSetupAttemptEligible(
        { attempts: 2, lastAttemptAt: new Date(now.getTime() - 9 * 60_000), retryAfterAt: null },
        now,
        config,
      ),
    ).toBe(false)
    expect(
      isSetupAttemptEligible(
        { attempts: 2, lastAttemptAt: new Date(now.getTime() - 10 * 60_000), retryAfterAt: null },
        now,
        config,
      ),
    ).toBe(true)
  })
})

describe('deriveSetupState', () => {
  const config = { discoveryMaxAttempts: 10 }

  it('prioritizes channel requires_reauth over everything else', () => {
    expect(
      deriveSetupState(
        { status: 'requires_reauth', lifecycleGeneration: '2' },
        { attempts: 10, lastError: 'provider_error', channelGenerationSeen: '1' },
        config,
      ),
    ).toBe('setup_blocked_reauth')
  })

  it('treats reconnected channel (generation mismatch) as setting_up even when previously capped', () => {
    expect(
      deriveSetupState(
        { status: 'connected', lifecycleGeneration: '3' },
        { attempts: 10, lastError: 'requires_reauth', channelGenerationSeen: '2' },
        config,
      ),
    ).toBe('setting_up')
  })

  it('returns setup_failed when attempts hit cap on unchanged generation', () => {
    expect(
      deriveSetupState(
        { status: 'connected', lifecycleGeneration: '2' },
        { attempts: 10, lastError: 'access_not_configured', channelGenerationSeen: '2' },
        config,
      ),
    ).toBe('setup_failed')
  })
})

describe('connection revocation and cleanup', () => {
  function fixture() {
    const channel = makeChannel({ status: 'disconnected', lifecycleGeneration: '2' })
    const now = new Date('2026-12-16T00:00:00Z')
    const connection = Object.assign(new CalendarConnection(), {
      id: randomUUID(), tenantId: channel.tenantId, organizationId: channel.organizationId,
      channelId: channel.id, providerKey: channel.providerKey, status: 'active', channelGeneration: '1',
      leaseEpoch: '9007199254740992', syncLeaseOwner: randomUUID(), syncLeaseUntil: new Date(now.getTime() + 60_000),
      traversalMode: 'incremental', providerPageState: { cursor: 'old' },
    })
    const scope = { tenantId: channel.tenantId, organizationId: channel.organizationId }
    const primary = Object.assign(new CalendarEventLink(), {
      ...scope, id: randomUUID(), connection, interactionId: randomUUID(), icalUid: 'meeting',
      placement: 'interaction', isPrimary: true, syncedInteractionUpdatedAt: now,
    })
    const sibling = Object.assign(new CalendarEventLink(), {
      ...scope, id: randomUUID(), interactionId: primary.interactionId, icalUid: primary.icalUid,
      placement: 'interaction', isPrimary: false,
    })
    const deleting = Object.assign(new CalendarEventLink(), { ...scope, connection, id: randomUUID(), state: 'deleting' })
    const copies: CalendarEventLink[] = [primary, deleting]
    const lockCounts: number[] = []
    const manager = {
      fork: jest.fn().mockReturnThis(),
      getConnection: () => ({ execute: async () => { lockCounts[lockCounts.length - 1] += 1 } }),
      transactional: jest.fn(async (run: (transaction: unknown) => Promise<unknown>) => {
        lockCounts.push(0)
        return run(manager)
      }),
      count: jest.fn(async () => 1),
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === CommunicationChannel) return channel
        if (entity === CalendarConnection) return connection
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>, options?: { limit?: number }) => {
        if (entity === CalendarConnection) return [connection]
        if (entity !== CalendarEventLink) return []
        if (where.interactionId) return [primary, sibling]
        if (where.state === 'deleting') return [deleting]
        const ids = (where.id as { $in?: string[] } | undefined)?.$in
        const excluded = (where.state as { $nin?: string[] } | undefined)?.$nin
        return copies.filter(link => !excluded?.includes(link.state) && (!ids || ids.includes(link.id))).slice(0, options?.limit)
      }),
      flush: jest.fn(),
      nativeUpdate: jest.fn(),
      nativeDelete: jest.fn(),
    }
    const deps = {
      em: manager as unknown as EntityManager, now: () => now, credentialsService: { resolve: jest.fn() },
      enqueueInbound: jest.fn(), enqueueOutboundJob: jest.fn(), ensurePush: jest.fn(),
    }
    const target = { connectionId: connection.id, tenantId: channel.tenantId }
    const input = { channelId: channel.id, tenantId: channel.tenantId }
    return { deps, manager, connection, channel, target, input, now, primary, sibling, deleting, copies, lockCounts }
  }

  it('revokes an active lease, cleans scoped copies once per epoch and resumes pending deletes on reconnect', async () => {
    const { deps, manager, connection, channel, target, input, now, primary, sibling, deleting } = fixture()
    await reconcileCalendarChannelLifecycle(deps, input)
    expect(connection).toMatchObject({
      status: 'paused', leaseEpoch: '9007199254740993', cleanupEpoch: '9007199254740993', cleanupAttempts: 1,
      syncLeaseOwner: null, syncLeaseUntil: null, providerPageState: null, traversalMode: null, channelGeneration: '2',
    })
    expect(primary).toMatchObject({ state: 'unlinked', unlinkReason: 'disconnect', isPrimary: false })
    expect(sibling).toMatchObject({ isPrimary: true, syncedInteractionUpdatedAt: now })
    expect(deleting.state).toBe('deleting')
    expect(manager.nativeUpdate).toHaveBeenCalledWith(
      CalendarExternalEvent, expect.objectContaining({ ...target, deletedAt: null }), { deletedAt: now },
    )
    expect(manager.nativeDelete).toHaveBeenCalledWith(CalendarSeriesIdentity, expect.objectContaining(target))
    await reconcileCalendarChannelLifecycle(deps, input)
    expect(manager.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(manager.nativeDelete).toHaveBeenCalledTimes(1)
    expect(connection.cleanupAttempts).toBe(1)
    channel.status = 'connected'
    channel.lifecycleGeneration = '3'
    await reconcileCalendarChannelLifecycle(deps, input)
    expect(connection).toMatchObject({
      status: 'active', leaseEpoch: '9007199254740994', cleanupAttempts: 0, fullResyncRequestedAt: now,
    })
    expect(deps.enqueueInbound).toHaveBeenCalledWith(target)
    expect(deps.enqueueOutboundJob).toHaveBeenCalledWith(expect.objectContaining({ ...target, linkId: deleting.id }))
  })

  it('reports a sanitized cleanup failure and leaves cleanup eligible for retry', async () => {
    const { deps, manager, connection, input } = fixture()
    const report = jest.fn()
    const unregister = registerTelemetryErrorReporter(report)
    manager.nativeDelete.mockRejectedValueOnce(new Error('private database detail'))
    try {
      await expect(reconcileCalendarChannelLifecycle(deps, input)).resolves.toEqual({ action: 'reconciled' })
      expect(connection.cleanupEpoch).toBeFalsy()
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.not.stringContaining('private database detail') }),
        { module: 'calendar_sync', code: 'calendar_sync.fenced_cleanup_failed', attributes: { connectionId: connection.id } },
      )
      await reconcileCalendarChannelLifecycle(deps, input)
      expect(connection.cleanupEpoch).toBe(connection.leaseEpoch)
      expect(report).toHaveBeenCalledTimes(1)
    } finally {
      unregister()
    }
  })

  it('limits meeting locks per transaction and commits the epoch only after all batches', async () => {
    const { connection, copies, target, deps, lockCounts, deleting } = fixture()
    connection.status = 'paused'
    for (let index = 0; index < 205; index += 1) {
      copies.push(Object.assign(new CalendarEventLink(), { connection, id: randomUUID(), icalUid: randomUUID() }))
    }
    expect(await runFencedConnectionCleanup(deps, target)).toEqual({ completed: true, capped: false })
    expect(lockCounts).toEqual([0, 100, 100, 6, 0])
    expect(copies.filter(link => link.state !== 'unlinked')).toEqual([deleting])
    expect(connection.cleanupEpoch).toBe(connection.leaseEpoch)
    expect(connection.cleanupAttempts).toBe(1)
  })

  it('stops between batches if the channel reconnects and leaves the epoch unfinished', async () => {
    const { manager, connection, channel, target, deps, primary } = fixture()
    connection.status = 'paused'
    manager.transactional.mockImplementationOnce(async run => run(manager)).mockImplementationOnce(async run => {
      const result = await run(manager)
      channel.status = 'connected'
      return result
    })
    expect(await runFencedConnectionCleanup(deps, target)).toEqual({ completed: false, capped: false })
    expect(primary.state).toBe('unlinked')
    expect(manager.nativeDelete).not.toHaveBeenCalled()
    expect(connection.cleanupEpoch).toBeFalsy()
  })

  it.each(['epoch', 'channel'])('abandons stale cleanup when the %s changes after the precheck', async change => {
    const { deps, manager, connection, target, channel, primary } = fixture()
    connection.status = 'paused'
    manager.transactional.mockImplementationOnce(async run => {
      const result = await run(manager)
      if (change === 'epoch') connection.leaseEpoch = '9007199254740994'
      else channel.status = 'connected'
      return result
    })
    expect(await runFencedConnectionCleanup(deps, target)).toEqual({ completed: false, capped: false })
    expect(manager.nativeUpdate).not.toHaveBeenCalled()
    expect(manager.nativeDelete).not.toHaveBeenCalled()
    expect(primary.isPrimary).toBe(true)
    expect(connection.cleanupEpoch).toBeFalsy()
  })

  it('pauses an active connection when the owning user is deactivated even if the channel is still connected (#13938)', async () => {
    const { deps, manager, connection, channel, input } = fixture()
    channel.status = 'connected'
    channel.isActive = true
    connection.userId = channel.userId!
    const baseFind = manager.find.getMockImplementation()!
    manager.find.mockImplementation(async (entity: unknown, where: Record<string, unknown>, options?: { limit?: number }) => {
      if (entity === User) return []
      return baseFind(entity, where, options)
    })

    await reconcileCalendarChannelLifecycle(deps, input)

    expect(connection.status).toBe('paused')
    expect(connection.pausedReason).toBe('disconnect')
    expect(deps.enqueueInbound).not.toHaveBeenCalled()
  })
})

describe('default shareEventDetails fail-closed behavior (#13880)', () => {
  it('defaults CalendarConnection.shareEventDetails to false on new entity instances', () => {
    const conn = new CalendarConnection()
    expect(conn.shareEventDetails).toBe(false)
  })

  it('creates new discovered connections with shareEventDetails set to false', async () => {
    const channel = makeChannel({
      status: 'connected',
      lifecycleGeneration: '1',
      credentialsRef: '55555555-5555-4555-8555-555555555555',
    })
    const now = new Date('2026-12-27T12:00:00.000Z')
    let setupRow: CalendarChannelSetup | null = null
    let createdConnection: CalendarConnection | null = null

    const manager = {
      fork: jest.fn().mockReturnThis(),
      transactional: jest.fn(async (run: (trx: unknown) => Promise<unknown>) => run(manager)),
      count: jest.fn(async () => 0),
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === CommunicationChannel) return channel
        if (entity === CalendarChannelSetup) return setupRow
        if (entity === CalendarConnection) return createdConnection
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === CalendarConnection && createdConnection) return [createdConnection]
        return []
      }),
      create: jest.fn((EntityCtor: new () => unknown, data: Record<string, unknown>) => {
        const instance = Object.assign(new EntityCtor(), data)
        if (EntityCtor === CalendarChannelSetup) {
          setupRow = instance as CalendarChannelSetup
        } else if (EntityCtor === CalendarConnection) {
          createdConnection = Object.assign(instance as CalendarConnection, { id: randomUUID() })
        }
        return instance
      }),
      persist: jest.fn(),
      remove: jest.fn((entity: unknown) => {
        if (entity === setupRow) setupRow = null
      }),
      flush: jest.fn(),
    }

    const resolvePrimaryCalendar = jest.fn(async () => ({
      externalCalendarId: 'primary',
      timezone: 'UTC',
    }))

    const result = await reconcileCalendarChannelLifecycle(
      {
        em: manager as unknown as EntityManager,
        now: () => now,
        credentialsService: {
          resolve: jest.fn(),
          resolveById: jest.fn().mockResolvedValue({ accessToken: 'tok-13880' }),
        },
        getAdapter: () => ({ resolvePrimaryCalendar } as never),
        enqueueInbound: jest.fn(),
        enqueueOutboundJob: jest.fn(),
        ensurePush: jest.fn(),
      },
      { channelId: channel.id, tenantId: channel.tenantId },
    )

    expect(result).toEqual({ action: 'discovered' })
    expect(resolvePrimaryCalendar).toHaveBeenCalledTimes(1)
    expect(manager.create).toHaveBeenCalledWith(
      CalendarConnection,
      expect.objectContaining({ shareEventDetails: false }),
    )
    expect(createdConnection).not.toBeNull()
    expect(createdConnection?.shareEventDetails).toBe(false)
  })

  it('migration updates only the column default to false without rewriting existing rows', () => {
    const migration = new Migration20261227201500_calendar_sync_share_event_details_default({} as never, {} as never)
    migration.up()
    const upQueries = migration.getQueries().map((q) => (typeof q === 'string' ? q : q.sql))
    expect(upQueries).toEqual([
      'alter table "calendar_sync_connections" alter column "share_event_details" set default false;',
    ])

    const downMigration = new Migration20261227201500_calendar_sync_share_event_details_default({} as never, {} as never)
    downMigration.down()
    const downQueries = downMigration.getQueries().map((q) => (typeof q === 'string' ? q : q.sql))
    expect(downQueries).toEqual([
      'alter table "calendar_sync_connections" alter column "share_event_details" set default true;',
    ])
  })
})
