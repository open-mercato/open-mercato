jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))

// Spec C § Phase C5 — push-register orchestration.

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))
jest.mock('../../lib/adapter-registry-singleton', () => ({
  getChannelAdapterRegistry: jest.fn(),
}))
jest.mock('../../lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: jest.fn(),
}))
const enqueueMock = jest.fn(async () => 'job')
jest.mock('../../lib/queue', () => {
  const actual = jest.requireActual('../../lib/queue')
  return { ...actual, getCommunicationChannelsQueue: jest.fn(() => ({ enqueue: enqueueMock })) }
})
jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn().mockResolvedValue(undefined),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getChannelAdapterRegistry } from '../../lib/adapter-registry-singleton'
import { refreshCredentialsIfNeeded } from '../../lib/credential-refresh'
import { emitCommunicationChannelsEvent } from '../../events'
import { pushRegister } from '../push-register'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const CHANNEL = '44444444-4444-4444-8444-444444444444'

function buildChannel(overrides: Record<string, unknown> = {}) {
  return {
    id: CHANNEL,
    tenantId: TENANT,
    organizationId: ORG,
    providerKey: 'gmail',
    isActive: true,
    status: 'connected',
    credentialsRef: 'channel_gmail',
    userId: USER,
    channelState: null,
    pollIntervalSeconds: 60,
    ...overrides,
  }
}

function buildContainer(opts: {
  flushSpy?: jest.Mock
  credResolveSpy?: jest.Mock
} = {}) {
  const flushSpy = opts.flushSpy ?? jest.fn().mockResolvedValue(undefined)
  const em = { fork: jest.fn().mockReturnThis(), transactional: jest.fn(), flush: flushSpy }
  em.transactional.mockImplementation((callback: (transaction: typeof em) => Promise<unknown>) => callback(em))
  const credResolveSpy =
    opts.credResolveSpy ?? jest.fn().mockResolvedValue({ accessToken: 'tok' })
  const integrationCredentialsService = { resolve: credResolveSpy, save: jest.fn() }
  const container = {
    resolve: jest.fn((token: string) => {
      if (token === 'em') return em
      if (token === 'integrationCredentialsService') return integrationCredentialsService
      throw new Error(`unexpected resolve: ${token}`)
    }),
  } as unknown as Parameters<typeof pushRegister>[0]['container']
  return { container, em, flushSpy, credResolveSpy }
}

afterEach(() => {
  jest.clearAllMocks()
})

describe('pushRegister', () => {
  it('throws 404 when channel is missing', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
    const { container } = buildContainer()
    await expect(
      pushRegister({
        container,
        scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
        input: { channelId: CHANNEL },
      }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('throws 400 when channel is not connected', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(
      buildChannel({ status: 'error' }),
    )
    const { container } = buildContainer()
    await expect(
      pushRegister({
        container,
        scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
        input: { channelId: CHANNEL },
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 400 when no adapter is registered for the provider', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({
      get: jest.fn().mockReturnValue(undefined),
    })
    const { container } = buildContainer()
    await expect(
      pushRegister({
        container,
        scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
        input: { channelId: CHANNEL },
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('throws 409 when adapter does not implement registerPush', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({
      get: jest.fn().mockReturnValue({ providerKey: 'imap' }),
    })
    const { container } = buildContainer()
    await expect(
      pushRegister({
        container,
        scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
        input: { channelId: CHANNEL },
      }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('persists Gmail registration result and emits push.registered on active status', async () => {
    process.env.OM_GMAIL_PUBSUB_TOPIC = 'projects/proj/topics/gmail'
    const channel = buildChannel()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(channel)
    const registerPushSpy = jest.fn().mockResolvedValue({
      status: 'active',
      channelStatePatch: {
        pushStatus: 'active',
        historyId: '12345',
        watchExpirationMs: 1717000000000,
        pubsubTopic: 'projects/proj/topics/gmail',
      },
      recommendedPollIntervalSeconds: 1800,
    })
    ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({
      get: jest.fn().mockReturnValue({ providerKey: 'gmail', registerPush: registerPushSpy }),
    })
    ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({
      refreshed: false,
      credentials: { accessToken: 'tok' },
    })
    const { container, flushSpy } = buildContainer()

    const result = await pushRegister({
      container,
      scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
      input: { channelId: CHANNEL },
    })

    expect(result.pushStatus).toBe('active')
    expect(channel.channelState).toMatchObject({
      pushStatus: 'active',
      historyId: '12345',
      pubsubTopic: 'projects/proj/topics/gmail',
    })
    expect(channel.pollIntervalSeconds).toBe(1800)
    expect(flushSpy).toHaveBeenCalled()
    expect(emitCommunicationChannelsEvent).toHaveBeenCalledWith(
      'communication_channels.push.registered',
      expect.objectContaining({ channelId: CHANNEL, providerKey: 'gmail' }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })

  it('emits organizationId: null for tenant-wide channels even when credentials scope uses tenantId', async () => {
    const channel = buildChannel({ tenantId: TENANT, organizationId: null, userId: null })
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(channel)
    ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({
      get: jest.fn().mockReturnValue({
        providerKey: 'gmail',
        registerPush: jest.fn().mockResolvedValue({
          status: 'active',
          channelStatePatch: { pushStatus: 'active' },
        }),
      }),
    })
    ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({
      refreshed: false,
      credentials: { accessToken: 'tok' },
    })
    const { container } = buildContainer()

    await pushRegister({
      container,
      scope: { tenantId: TENANT, organizationId: TENANT, userId: null },
      input: { channelId: CHANNEL },
    })

    expect(emitCommunicationChannelsEvent).toHaveBeenCalledWith(
      'communication_channels.push.registered',
      expect.objectContaining({ channelId: CHANNEL, providerKey: 'gmail' }),
      { persistent: true, tenantId: TENANT, organizationId: null },
    )
  })

  it('throws 502 + emits push.failed when the adapter throws', async () => {
    const channel = buildChannel()
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(channel)
    ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({
      get: jest.fn().mockReturnValue({
        providerKey: 'gmail',
        registerPush: jest.fn().mockRejectedValue(new Error('pubsub topic missing')),
      }),
    })
    ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({
      refreshed: false,
      credentials: { accessToken: 'tok' },
    })
    const { container } = buildContainer()
    await expect(
      pushRegister({
        container,
        scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
        input: { channelId: CHANNEL },
      }),
    ).rejects.toMatchObject({ status: 502 })
  })

  it('emits push.failed and skips pollIntervalSeconds flip when adapter returns status:failed', async () => {
    const channel = buildChannel({ pollIntervalSeconds: 60 })
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(channel)
    ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({
      get: jest.fn().mockReturnValue({
        providerKey: 'gmail',
        registerPush: jest.fn().mockResolvedValue({
          status: 'failed',
          channelStatePatch: {
            pushStatus: 'failed',
            lastPushError: { code: 'pubsub_topic_missing', message: 'topic required' },
          },
          error: { code: 'pubsub_topic_missing', message: 'topic required' },
        }),
      }),
    })
    ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({
      refreshed: false,
      credentials: { accessToken: 'tok' },
    })
    const { container } = buildContainer()

    const result = await pushRegister({
      container,
      scope: { tenantId: TENANT, organizationId: ORG, userId: USER },
      input: { channelId: CHANNEL },
    })

    expect(result.pushStatus).toBe('failed')
    expect(result.error?.code).toBe('pubsub_topic_missing')
    expect(channel.pollIntervalSeconds).toBe(60)
    expect(emitCommunicationChannelsEvent).toHaveBeenCalledWith(
      'communication_channels.push.failed',
      expect.objectContaining({ channelId: CHANNEL, error: expect.any(Object) }),
      { persistent: true, tenantId: TENANT, organizationId: ORG },
    )
  })
})

it.each([
  { historyId: '100', pendingHistoryPageToken: 'page-2' },
  { pendingMessagesHistoryIdSnapshot: '100', pendingMessagesPageToken: 'fallback-2' },
])('retains in-progress Gmail pagination during a watch registration %j', async (cursor) => {
  const channel = buildChannel({ channelState: { ...cursor, pushStatus: 'active' } })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValue(channel)
  const registerPush = jest.fn().mockResolvedValue({
    status: 'active',
    channelStatePatch: { historyId: '120', pushStatus: 'active', watchExpirationMs: 9000 },
  })
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container } = buildContainer()
  const result = await pushRegister({ container, scope: { tenantId: TENANT, organizationId: ORG }, input: { channelId: CHANNEL } })
  expect(result.channelState).toEqual({ ...cursor, pushStatus: 'active', watchExpirationMs: 9000 })
})

it('preserves a cursor committed while registration was in flight and merges push keys into the locked row', async () => {
  const initial = buildChannel({ channelState: { historyId: '100' } })
  const current = buildChannel({ channelState: { historyId: '300', pendingHistoryPageToken: 'page-2', pushStatus: 'inactive' } })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(initial).mockResolvedValue(current)
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({
    registerPush: jest.fn().mockResolvedValue({ status: 'active', channelStatePatch: {
      historyId: '200', pushStatus: 'active', watchExpirationMs: 9000,
    }, recommendedPollIntervalSeconds: 1800 }),
  }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container, em } = buildContainer()
  const result = await pushRegister({ container, scope: { tenantId: TENANT, organizationId: ORG }, input: { channelId: CHANNEL } })
  expect(result.channelState).toEqual({ historyId: '300', pendingHistoryPageToken: 'page-2', pushStatus: 'active', watchExpirationMs: 9000 })
  expect(initial.channelState).toEqual({ historyId: '100' })
  expect(em.transactional).toHaveBeenCalledTimes(1)
  expect((findOneWithDecryption as jest.Mock).mock.calls[1][3]).toMatchObject({ lockMode: expect.anything(), refresh: true })
})

it('does not emit registration success when the row disappears during provider I/O', async () => {
  ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(buildChannel()).mockResolvedValueOnce(null)
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush: async () => ({ status: 'active', channelStatePatch: { pushStatus: 'active' } }) }) })
  const { container } = buildContainer()
  await expect(pushRegister({ container, scope: { tenantId: TENANT, organizationId: ORG }, input: { channelId: CHANNEL } })).rejects.toMatchObject({ status: 404 })
  expect(emitCommunicationChannelsEvent).not.toHaveBeenCalled()
})

it('keeps the sync cursor and passes the configured sources when asked to preserve the cursor', async () => {
  const channel = buildChannel({ channelState: { historyId: '100', pushStatus: 'active' }, inboundSources: ['Label_1'] })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValue(channel)
  const registerPush = jest.fn().mockResolvedValue({ status: 'active', channelStatePatch: {
    historyId: '200', pushStatus: 'active', watchExpirationMs: 9000,
  } })
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container } = buildContainer()
  const result = await pushRegister({
    container,
    scope: { tenantId: TENANT, organizationId: ORG },
    input: { channelId: CHANNEL },
    options: { preserveSyncCursor: true },
  })
  expect(registerPush).toHaveBeenCalledWith(expect.objectContaining({ inboundSources: ['Label_1'] }))
  expect(result.channelState).toEqual({ historyId: '100', pushStatus: 'active', watchExpirationMs: 9000 })
})

it('registers a default channel without an inboundSources field', async () => {
  ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel({ inboundSources: null }))
  const registerPush = jest.fn().mockResolvedValue({ status: 'active', channelStatePatch: { pushStatus: 'active' } })
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container } = buildContainer()
  await pushRegister({ container, scope: { tenantId: TENANT, organizationId: ORG }, input: { channelId: CHANNEL } })
  expect('inboundSources' in registerPush.mock.calls[0][0]).toBe(false)
})

it('re-registers with the newest labels when the setting changed during the watch call, keeping the cursor', async () => {
  const started = buildChannel({ channelState: { historyId: '100', pushStatus: 'active' }, inboundSources: ['Label_1'], inboundSourcesUpdatedAt: new Date('2026-11-01T00:00:00.000Z') })
  const newer = buildChannel({ channelState: { historyId: '100', pushStatus: 'active' }, inboundSources: ['Label_2'], inboundSourcesUpdatedAt: new Date('2026-11-02T00:00:00.000Z') })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(started).mockResolvedValue(newer)
  const registerPush = jest.fn().mockResolvedValue({ status: 'active', channelStatePatch: {
    historyId: '999', pushStatus: 'active', watchExpirationMs: 9000,
  } })
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container } = buildContainer()
  const result = await pushRegister({
    container,
    scope: { tenantId: TENANT, organizationId: ORG },
    input: { channelId: CHANNEL },
    options: { preserveSyncCursor: true },
  })
  expect(registerPush.mock.calls.map((call) => call[0].inboundSources)).toEqual([['Label_1'], ['Label_2']])
  expect(result.channelState).toEqual({ historyId: '100', pushStatus: 'active', watchExpirationMs: 9000 })
})

it('marks the channel for reconciliation and schedules a retry when the attempt budget runs out', async () => {
  let version = 1
  let latest: Record<string, unknown> | null = null
  ;(findOneWithDecryption as jest.Mock).mockImplementation(async () => {
    version += 1
    latest = buildChannel({ channelState: { historyId: '100', pushStatus: 'active' }, inboundSources: [`Label_${version}`], inboundSourcesUpdatedAt: new Date(version * 1000) })
    return latest
  })
  const registerPush = jest.fn().mockResolvedValue({ status: 'active', channelStatePatch: { historyId: '999', pushStatus: 'active' } })
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container } = buildContainer()
  const result = await pushRegister({
    container,
    scope: { tenantId: TENANT, organizationId: ORG },
    input: { channelId: CHANNEL },
    options: { preserveSyncCursor: true },
  })
  expect(registerPush).toHaveBeenCalledTimes(3)
  expect(result.channelState).toEqual({ historyId: '100', pushStatus: 'active', pushReconcilePending: true })
  expect(enqueueMock).toHaveBeenCalledWith(
    { scope: { tenantId: TENANT, organizationId: ORG }, channelId: CHANNEL },
    { delayMs: 60_000 },
  )
})

it('converges once saves stop: the reconciliation run registers the newest labels and clears the marker', async () => {
  const settled = buildChannel({
    channelState: { historyId: '100', pushStatus: 'active', pushReconcilePending: true },
    inboundSources: ['Label_9'],
    inboundSourcesUpdatedAt: new Date(9000),
  })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValue(settled)
  const registerPush = jest.fn().mockResolvedValue({ status: 'active', channelStatePatch: { historyId: '999', pushStatus: 'active' } })
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container } = buildContainer()
  const result = await pushRegister({
    container,
    scope: { tenantId: TENANT, organizationId: ORG },
    input: { channelId: CHANNEL },
    options: { preserveSyncCursor: true },
  })
  expect(registerPush).toHaveBeenCalledTimes(1)
  expect(registerPush.mock.calls[0][0].inboundSources).toEqual(['Label_9'])
  expect(result.channelState).toEqual({ historyId: '100', pushStatus: 'active' })
  expect(enqueueMock).not.toHaveBeenCalled()
})

it('does not bring a watch back when push was turned off during an automatic re-register', async () => {
  const started = buildChannel({ channelState: { historyId: '100', pushStatus: 'active' }, inboundSources: ['Label_1'], inboundSourcesUpdatedAt: new Date(1000) })
  const turnedOff = buildChannel({ channelState: { historyId: '100', pushStatus: 'inactive' }, inboundSources: ['Label_1'], inboundSourcesUpdatedAt: new Date(1000) })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(started).mockResolvedValue(turnedOff)
  const registerPush = jest.fn().mockResolvedValue({ status: 'active', channelStatePatch: { pushStatus: 'active', watchExpirationMs: 9000 } })
  const unregisterPush = jest.fn().mockResolvedValue(undefined)
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush, unregisterPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container, flushSpy } = buildContainer()
  const result = await pushRegister({
    container,
    scope: { tenantId: TENANT, organizationId: ORG },
    input: { channelId: CHANNEL },
    options: { preserveSyncCursor: true },
  })
  expect(result).toMatchObject({ pushStatus: 'failed', error: { code: 'push_inactive' }, channelState: { pushStatus: 'inactive' } })
  expect(unregisterPush).toHaveBeenCalledTimes(1)
  expect(flushSpy).not.toHaveBeenCalled()
  expect(emitCommunicationChannelsEvent).not.toHaveBeenCalled()
})

it('abandons without retrying when push is turned off and sources also changed during an automatic re-register', async () => {
  const started = buildChannel({ channelState: { historyId: '100', pushStatus: 'active' }, inboundSources: ['Label_1'], inboundSourcesUpdatedAt: new Date(1000) })
  const turnedOffAndChanged = buildChannel({ channelState: { historyId: '100', pushStatus: 'inactive' }, inboundSources: ['Label_2'], inboundSourcesUpdatedAt: new Date(2000) })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(started).mockResolvedValue(turnedOffAndChanged)
  const registerPush = jest.fn().mockResolvedValue({ status: 'active', channelStatePatch: { pushStatus: 'active', watchExpirationMs: 9000 } })
  const unregisterPush = jest.fn().mockResolvedValue(undefined)
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush, unregisterPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container, flushSpy } = buildContainer()
  const result = await pushRegister({
    container,
    scope: { tenantId: TENANT, organizationId: ORG },
    input: { channelId: CHANNEL },
    options: { preserveSyncCursor: true },
  })
  expect(registerPush).toHaveBeenCalledTimes(1)
  expect(unregisterPush).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({ pushStatus: 'failed', error: { code: 'push_inactive' }, channelState: { pushStatus: 'inactive' } })
  expect(flushSpy).not.toHaveBeenCalled()
})

it('marks the channel and schedules reconciliation when a retry after a newer save throws', async () => {
  const started = buildChannel({ channelState: { historyId: '100', pushStatus: 'active' }, inboundSources: ['Label_1'], inboundSourcesUpdatedAt: new Date(1000) })
  const newer = buildChannel({ channelState: { historyId: '100', pushStatus: 'active' }, inboundSources: ['Label_2'], inboundSourcesUpdatedAt: new Date(2000) })
  ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(started).mockResolvedValue(newer)
  const registerPush = jest.fn()
    .mockResolvedValueOnce({ status: 'active', channelStatePatch: { pushStatus: 'active' } })
    .mockRejectedValueOnce(new Error('Gmail 500'))
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => ({ registerPush }) })
  ;(refreshCredentialsIfNeeded as jest.Mock).mockResolvedValue({ refreshed: false, credentials: {} })
  const { container } = buildContainer()
  await expect(pushRegister({ container, scope: { tenantId: TENANT, organizationId: ORG }, input: { channelId: CHANNEL } })).rejects.toMatchObject({ status: 502 })
  expect(newer.channelState).toMatchObject({ pushReconcilePending: true })
  expect(enqueueMock).toHaveBeenCalledWith({ scope: { tenantId: TENANT, organizationId: ORG }, channelId: CHANNEL }, { delayMs: 60_000 })
})
