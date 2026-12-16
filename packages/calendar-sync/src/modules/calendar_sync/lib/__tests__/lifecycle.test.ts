import type { EntityManager } from '@mikro-orm/postgresql'
import {
  deriveDesiredConnectionState,
  deriveSetupState,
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
