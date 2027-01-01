import handler, { POLL_CHANNEL_MAX_ATTEMPTS, metadata, type PollChannelJobPayload } from '../poll-channel'
import type { QueuedJob } from '@open-mercato/queue'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ChannelIngestDeadLetter } from '../../data/entities'
import { InboundSourcesChangedError, assertInboundSourcesVersion, withInboundSourcesFence } from '../../lib/inbound-sources-fence'

jest.mock('../../lib/inbound-sources-fence', () => {
  const actual = jest.requireActual('../../lib/inbound-sources-fence')
  return {
    ...actual,
    assertInboundSourcesVersion: jest.fn(async (em: { findOne?: () => Promise<unknown> }, _channel: unknown, version: number | null) => {
      const current = (typeof em?.findOne === 'function' ? await em.findOne() : null) as { inboundSourcesUpdatedAt?: Date | null } | null
      const currentVersion = current?.inboundSourcesUpdatedAt ? new Date(current.inboundSourcesUpdatedAt).getTime() : null
      if (current && currentVersion !== version) throw new actual.InboundSourcesChangedError('changed')
    }),
    readInboundSourcesStaleReason: jest.fn(async (em: { findOne?: () => Promise<unknown> }, _channel: unknown, version: number | null) => {
      const current = (typeof em?.findOne === 'function' ? await em.findOne() : null) as { inboundSourcesUpdatedAt?: Date | null } | null
      const currentVersion = current?.inboundSourcesUpdatedAt ? new Date(current.inboundSourcesUpdatedAt).getTime() : null
      return current && currentVersion !== version ? 'changed' : null
    }),
    withInboundSourcesFence: jest.fn(async (em: { findOne?: () => Promise<unknown> }, _channel: unknown, version: number | null, work: () => Promise<unknown>) => {
      const current = (typeof em?.findOne === 'function' ? await em.findOne() : null) as { inboundSourcesUpdatedAt?: Date | null } | null
      const currentVersion = current?.inboundSourcesUpdatedAt ? new Date(current.inboundSourcesUpdatedAt).getTime() : null
      if (current && currentVersion !== version) return { current: false, reason: 'changed' }
      try {
        return { current: true, value: await work() }
      } catch (error) {
        if (actual.isInboundSourcesChangedError(error)) return { current: false, reason: error.reason }
        throw error
      }
    }),
  }
})
import { encodeCursor } from '../../lib/email-mime'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import {
  createCredentialsService,
  CredentialsEncryptionUnavailableError,
  type CredentialsEncryptionUnavailableReason,
} from '../../../integrations/lib/credentials-service'
import { IntegrationCredentials } from '../../../integrations/data/entities'

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const enqueueMock = jest.fn(async () => 'next-job')
jest.mock('../../lib/queue', () => {
  const actual = jest.requireActual('../../lib/queue')
  return {
    ...actual,
    getCommunicationChannelsQueue: jest.fn(() => ({ enqueue: enqueueMock })),
  }
})

const emitMock = jest.fn(async () => undefined)
jest.mock('../../events', () => {
  return {
    emitCommunicationChannelsEvent: (...args: unknown[]) => emitMock(...args),
    eventsConfig: { emit: (...args: unknown[]) => emitMock(...args) },
  }
})

describe('poll-channel worker metadata', () => {
  it('targets the poll queue with concurrency 10', () => {
    expect(metadata.queue).toBe('communication-channels-poll')
    expect(metadata.id).toBe('communication_channels:poll-channel')
    expect(metadata.concurrency).toBe(10)
  })

  it('exposes max-attempts constant', () => {
    expect(POLL_CHANNEL_MAX_ATTEMPTS).toBe(3)
  })
})

describe('poll-channel worker behaviour', () => {
  beforeEach(() => {
    mockReportError.mockReset()
    enqueueMock.mockClear()
    emitMock.mockClear()
  })

  function makeJob(
    payload: Partial<PollChannelJobPayload> = {},
  ): QueuedJob<PollChannelJobPayload> {
    return {
      id: 'job-1',
      createdAt: new Date().toISOString(),
      payload: {
        channelId: '11111111-1111-1111-1111-111111111111',
        scope: {
          tenantId: '22222222-2222-2222-2222-222222222222',
          organizationId: '33333333-3333-3333-3333-333333333333',
        },
        attempt: 1,
        ...payload,
      },
    }
  }

  function makeCtx(
    channel: any,
    adapter: any,
    fetchHistoryImpl?: () => Promise<any>,
    ingestExecuteImpl?: (...args: any[]) => Promise<any>,
    deadLetterLookup: jest.Mock = jest.fn(async () => null),
  ) {
    const em = {
      // The channel load resolves to `channel`; the dead-letter dedup pre-check
      // (writeIngestDeadLetter → em.findOne(ChannelIngestDeadLetter, ...)) uses
      // the injectable `deadLetterLookup` (defaults to "no existing row").
      findOne: jest.fn(async (entity: unknown) =>
        entity === ChannelIngestDeadLetter ? deadLetterLookup() : channel,
      ),
      flush: jest.fn(async () => undefined),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
      fork: jest.fn((): unknown => em),
      transactional: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(em)),
    }
    em.fork.mockReturnValue(em)
    em.transactional.mockImplementation((callback: (transaction: typeof em) => Promise<unknown>) => callback(em))
    const ctx = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: 'communication-channels-poll',
      resolve: ((name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'channelAdapterRegistry') return { get: () => adapter }
        if (name === 'commandBus')
          return { execute: ingestExecuteImpl ?? jest.fn(async () => ({ result: {}, logEntry: null })) }
        if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
        return null
      }) as <T>(name: string) => T,
    }
    if (adapter && fetchHistoryImpl) {
      adapter.fetchHistory = fetchHistoryImpl
    }
    return { ctx, em, deadLetterLookup }
  }


  it.each(['exhausted', 'retry', 'reauth', 'ingest'] as const)('ignores a stale %s failure after another job recovered the channel', async (failure) => {
    const initial = { id: 'c', isActive: true, status: 'error', lastError: 'old error', providerKey: 'gmail', capabilities: { realtimePush: false }, channelState: { historyId: '100' }, lastPolledAt: new Date(1000) }
    const current = { ...initial, status: 'connected', lastError: null, channelState: { historyId: '300' }, lastPolledAt: new Date(2000) }
    const providerError = failure === 'reauth' ? Object.assign(new Error('Unauthorized'), { status: 401 }) : new Error('connect ETIMEDOUT')
    const { ctx, em } = makeCtx(initial, { providerKey: 'gmail' }, async () => {
      if (failure !== 'ingest') throw providerError
      return { messages: [{ externalMessageId: 'message-1' }] }
    }, async () => { throw new Error('connect ETIMEDOUT') })
    em.findOne.mockResolvedValueOnce(initial).mockResolvedValue(current)
    await handler(makeJob({ attempt: failure === 'retry' ? 1 : POLL_CHANNEL_MAX_ATTEMPTS }), ctx)
    expect(current.status).toBe('connected')
    expect(current.lastError).toBeNull()
    expect(initial.lastError).toBe('old error')
    expect(em.flush).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(emitMock).not.toHaveBeenCalled()
  })


  it.each(['timestamp', 'cursor', 'disconnected', 'inactive'] as const)('preserves concurrent %s progress when a duplicate poll fails', async (progress) => {
    const initial = { id: 'c', isActive: true, status: 'connected', lastError: null, providerKey: 'gmail', capabilities: { realtimePush: false }, channelState: { historyId: '100' }, lastPolledAt: new Date(1000) }
    const current = { ...initial,
      ...(progress === 'timestamp' ? { lastPolledAt: new Date(2000) } : {}),
      ...(progress === 'cursor' ? { channelState: { historyId: '300' } } : {}),
      ...(progress === 'disconnected' ? { status: 'disconnected' } : {}),
      ...(progress === 'inactive' ? { isActive: false } : {}),
    }
    const { ctx, em } = makeCtx(initial, { providerKey: 'gmail' }, async () => { throw new Error('connect ETIMEDOUT') })
    em.findOne.mockResolvedValueOnce(initial).mockResolvedValue(current)
    await handler(makeJob({ attempt: POLL_CHANNEL_MAX_ATTEMPTS }), ctx)
    expect(current.lastError).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('skips when channel is inactive', async () => {
    const channel = { id: 'c', isActive: false, status: 'connected', providerKey: 'imap' }
    const { ctx } = makeCtx(channel, { fetchHistory: jest.fn() })
    await handler(makeJob(), ctx)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('skips when channel.status !== "connected"', async () => {
    const channel = { id: 'c', isActive: true, status: 'requires_reauth', providerKey: 'imap' }
    const { ctx } = makeCtx(channel, { fetchHistory: jest.fn() })
    await handler(makeJob(), ctx)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('skips when adapter has no fetchHistory', async () => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      capabilities: { realtimePush: false },
    }
    const { ctx } = makeCtx(channel, { providerKey: 'imap' }) // no fetchHistory
    await handler(makeJob(), ctx)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('skips push-only providers (realtimePush !== false)', async () => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'slack',
      capabilities: { realtimePush: true },
    }
    const { ctx } = makeCtx(channel, { providerKey: 'slack', fetchHistory: jest.fn() })
    await handler(makeJob(), ctx)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('marks channel requires_reauth + emits event on 401 error', async () => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'gmail',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
    }
    const err = new Error('Unauthorized') as Error & { status?: number }
    err.status = 401
    const { ctx } = makeCtx(channel, { providerKey: 'gmail' }, async () => {
      throw err
    })
    await handler(makeJob(), ctx)
    expect(channel.status).toBe('requires_reauth')
    expect(channel.lastError).toBe('Unauthorized')
    expect(emitMock).toHaveBeenCalledWith(
      'communication_channels.channel.requires_reauth',
      expect.objectContaining({ channelId: 'c' }),
      expect.objectContaining({ persistent: true }),
    )
  })

  it.each([false, true])('recovers a 401 and reports it when telemetry throws=%s', async (telemetryThrows) => {
    if (telemetryThrows) {
      mockReportError.mockImplementation(() => { throw new Error('telemetry unavailable') })
    }
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'msgraph',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: 'previous error',
    }
    const err = new Error('Lifetime validation failed, the token is expired.') as Error & { status?: number }
    err.status = 401
    const refreshCredentials = jest.fn(async () => ({ credentials: { accessToken: 'fresh' } }))
    const fetchHistory = jest
      .fn()
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce({ messages: [] })
    const { ctx } = makeCtx(channel, { providerKey: 'msgraph', refreshCredentials }, fetchHistory)
    await handler(makeJob(), ctx)
    expect(mockReportError).toHaveBeenCalledWith(err, {
      module: 'communication_channels',
      code: 'communication_channels.poll_authentication_failed',
      attributes: { channelId: 'c', providerKey: 'msgraph' },
    })
    expect(refreshCredentials).toHaveBeenCalledTimes(1)
    expect(fetchHistory).toHaveBeenCalledTimes(2)
    expect(fetchHistory.mock.calls[1][0].credentials).toEqual({ accessToken: 'fresh' })
    expect(channel.status).toBe('connected')
    expect(channel.lastError).toBeNull()
    expect(emitMock).not.toHaveBeenCalledWith(
      'communication_channels.channel.requires_reauth',
      expect.anything(),
      expect.anything(),
    )
  })

  it('marks channel requires_reauth when the forced refresh after a 401 is refused', async () => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'msgraph',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
    }
    const err = new Error('Unauthorized') as Error & { status?: number }
    err.status = 401
    const refreshCredentials = jest.fn(async () => {
      throw new Error('AADSTS70000: The provided grant has expired.')
    })
    const fetchHistory = jest.fn(async () => {
      throw err
    })
    const { ctx } = makeCtx(channel, { providerKey: 'msgraph', refreshCredentials }, fetchHistory)
    await handler(makeJob(), ctx)
    expect(refreshCredentials).toHaveBeenCalledTimes(1)
    expect(fetchHistory).toHaveBeenCalledTimes(1)
    expect(channel.status).toBe('requires_reauth')
    expect(channel.lastError).toBe('Unauthorized')
  })

  it('stops after one forced refresh when the retried page also returns 401', async () => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'msgraph',
      capabilities: { realtimePush: false },
      lastError: null,
    }
    const error = Object.assign(new Error('Unauthorized'), { status: 401 })
    const refreshCredentials = jest.fn(async () => ({ credentials: { accessToken: 'fresh' } }))
    const fetchHistory = jest.fn().mockRejectedValue(error)
    const { ctx } = makeCtx(channel, { providerKey: 'msgraph', refreshCredentials }, fetchHistory)

    await handler(makeJob(), ctx)

    expect(refreshCredentials).toHaveBeenCalledTimes(1)
    expect(fetchHistory).toHaveBeenCalledTimes(2)
    expect(fetchHistory.mock.calls[1][0]).toEqual({
      ...fetchHistory.mock.calls[0][0],
      credentials: { accessToken: 'fresh' },
    })
    expect(channel.status).toBe('requires_reauth')
    expect(emitMock.mock.calls.filter(([event]) => event === 'communication_channels.channel.requires_reauth')).toHaveLength(1)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('does not force a credential refresh for a transient provider error', async () => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'msgraph',
      capabilities: { realtimePush: false },
      lastError: null,
    }
    const error = Object.assign(new Error('Unavailable'), { status: 503 })
    const refreshCredentials = jest.fn(async () => ({ credentials: { accessToken: 'fresh' } }))
    const fetchHistory = jest.fn().mockRejectedValue(error)
    const { ctx } = makeCtx(channel, { providerKey: 'msgraph', refreshCredentials }, fetchHistory)

    await handler(makeJob(), ctx)

    expect(refreshCredentials).not.toHaveBeenCalled()
    expect(fetchHistory).toHaveBeenCalledTimes(1)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(channel.status).not.toBe('requires_reauth')
  })

  it('re-enqueues on transient failure when attempts remain', async () => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      capabilities: { realtimePush: false },
      lastError: null,
    }
    const err = new Error('connect ETIMEDOUT')
    const { ctx } = makeCtx(channel, { providerKey: 'imap' }, async () => {
      throw err
    })
    await handler(makeJob({ attempt: 1 }), ctx)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [payload, options] = enqueueMock.mock.calls[0]
    expect((payload as PollChannelJobPayload).attempt).toBe(2)
    expect((options as { delayMs: number })?.delayMs).toBeGreaterThan(0)
    // Status stays 'connected' so the scheduler keeps it in rotation.
    expect(channel.status).toBe('connected')
  })

  it('marks channel status=error on permanent failure', async () => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      capabilities: { realtimePush: false },
      lastError: null,
    }
    const err = new Error('Invalid configuration') as Error & { status?: number }
    err.status = 422
    const { ctx } = makeCtx(channel, { providerKey: 'imap' }, async () => {
      throw err
    })
    await handler(makeJob({ attempt: 1 }), ctx)
    expect(channel.status).toBe('error')
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('updates lastPolledAt + clears lastError on a successful poll', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: any = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastPolledAt: beforePoll,
      lastError: 'previous error',
    }
    const { ctx } = makeCtx(channel, { providerKey: 'imap' }, async () => ({
      messages: [], // no inbound messages this tick
    }))
    await handler(makeJob(), ctx)
    expect(channel.lastError).toBeNull()
    expect(channel.lastPolledAt?.getTime() ?? 0).toBeGreaterThan(beforePoll.getTime())
  })

  it.each([
    {
      providerKey: 'imap',
      startingState: { uidValidity: 7, uidNext: 100 },
      skippedState: { uidValidity: 7, uidNext: 101 },
      endingState: { uidValidity: 7, uidNext: 102 },
    },
    {
      providerKey: 'gmail',
      startingState: { historyId: '100' },
      skippedState: { historyId: '200' },
      endingState: { historyId: '300' },
    },
  ])('consumes an unrelated email and resumes $providerKey at the next cursor', async ({
    providerKey, startingState, skippedState, endingState,
  }) => {
    const channel = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey,
      channelType: 'email',
      capabilities: { realtimePush: false },
      channelState: startingState,
      lastPolledAt: null,
      lastError: null,
    }
    const unrelated = { externalMessageId: 'unrelated' }
    const eligibleReply = { externalMessageId: 'eligible-reply' }
    const laterPage = { messages: [eligibleReply], nextCursor: encodeCursor(endingState) }
    const fetchHistory = jest.fn()
      .mockResolvedValueOnce({ messages: [unrelated], nextCursor: encodeCursor(skippedState) })
      .mockResolvedValue(laterPage)
    const failure = Object.assign(new Error('Email admission lookup failed'), { transient: true })
    const execute = jest.fn()
      .mockResolvedValueOnce({ result: { status: 'skipped' } })
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ result: { status: 'created' } })
    const { ctx, em } = makeCtx(channel, { providerKey, fetchHistory }, undefined, execute)

    await handler(makeJob(), ctx)

    expect(channel.channelState).toEqual(skippedState)
    const lastSuccessfulPoll = channel.lastPolledAt
    expect(lastSuccessfulPoll).toBeInstanceOf(Date)

    await handler(makeJob(), ctx)

    expect(channel.channelState).toEqual(skippedState)
    expect(channel.lastPolledAt).toBe(lastSuccessfulPoll)

    await handler(makeJob({ attempt: 2 }), ctx)

    expect(channel.channelState).toEqual(endingState)
    expect(fetchHistory.mock.calls.map(([input]) => input.channelState)).toEqual([
      startingState, skippedState, skippedState,
    ])
    expect(execute.mock.calls.map(([, { input }]) => input.message)).toEqual([
      unrelated, eligibleReply, eligibleReply,
    ])
    expect(em.create).not.toHaveBeenCalled()
  })

  describe('unreadable credentials (#11679)', () => {
    function setup(resolveError: Error, status: 'connected' | 'error' = 'connected') {
      const channel = {
        id: 'c',
        isActive: true,
        status,
        providerKey: 'imap',
        channelType: 'email',
        credentialsRef: 'ref',
        capabilities: { realtimePush: false },
        lastError: null as string | null,
        lastPolledAt: new Date(1000),
        channelState: { uidNext: 10 },
      }
      const fetchHistory = jest.fn(async () => {
        throw new Error('Invalid IMAP credentials')
      })
      const { ctx } = makeCtx(channel, { providerKey: 'imap', fetchHistory })
      const baseResolve = ctx.resolve
      ctx.resolve = ((name: string) =>
        name === 'integrationCredentialsService'
          ? { resolve: async () => { throw resolveError } }
          : baseResolve(name)) as typeof ctx.resolve
      return { channel, ctx, fetchHistory }
    }

    function unavailable(reason: CredentialsEncryptionUnavailableReason) {
      return new CredentialsEncryptionUnavailableError('tenant', reason)
    }

    it.each(['connected', 'error'] as const)('keeps a %s channel status and cursor during a key outage', async (status) => {
      const error = unavailable('no-dek')
      const { channel, ctx, fetchHistory } = setup(error, status)
      await handler(makeJob(), ctx)
      expect(channel.status).toBe(status)
      expect(channel.lastError).toBe('credentials_unavailable')
      expect(channel.lastPolledAt).toEqual(new Date(1000))
      expect(channel.channelState).toEqual({ uidNext: 10 })
      expect(fetchHistory).not.toHaveBeenCalled()
      expect(enqueueMock).not.toHaveBeenCalled()
      expect(emitMock).not.toHaveBeenCalled()
      expect(mockReportError).toHaveBeenCalledWith(error, expect.objectContaining({
        code: 'communication_channels.poll_credentials_unavailable',
      }))
    })

    it('records credentials_unavailable and keeps the status when the credentials row load hits a key outage (QA F3)', async () => {
      const channel = {
        id: 'c',
        isActive: true,
        status: 'connected',
        providerKey: 'imap',
        channelType: 'email',
        credentialsRef: 'ref',
        capabilities: { realtimePush: false },
        lastError: null as string | null,
        lastPolledAt: new Date(1000),
        channelState: { uidNext: 10 },
      }
      const fetchHistory = jest.fn(async () => {
        throw new Error('Invalid IMAP credentials')
      })
      const { ctx, em } = makeCtx(channel, { providerKey: 'imap', fetchHistory })
      const outage = new EncryptionUnavailableError({ retryAfterSeconds: 5 })
      const loadChannel = em.findOne.getMockImplementation()!
      em.findOne.mockImplementation(async (entity: unknown) => {
        if (entity === IntegrationCredentials) throw outage
        return loadChannel(entity)
      })
      const credentialsService = createCredentialsService(em as never)
      const baseResolve = ctx.resolve
      ctx.resolve = ((name: string) =>
        name === 'integrationCredentialsService' ? credentialsService : baseResolve(name)) as typeof ctx.resolve

      await handler(makeJob(), ctx)

      expect(em.findOne).toHaveBeenCalledWith(IntegrationCredentials, expect.anything(), expect.anything())
      expect(channel.status).toBe('connected')
      expect(channel.lastError).toBe('credentials_unavailable')
      expect(channel.channelState).toEqual({ uidNext: 10 })
      expect(fetchHistory).not.toHaveBeenCalled()
      expect(enqueueMock).not.toHaveBeenCalled()
      expect(mockReportError).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'CREDENTIALS_ENCRYPTION_UNAVAILABLE', reason: 'no-dek' }),
        expect.objectContaining({ code: 'communication_channels.poll_credentials_unavailable' }),
      )
    })

    it.each(['undecryptable', 'sealed-while-disabled'] as const)('requires reauth when credentials are %s', async (reason) => {
      const { channel, ctx, fetchHistory } = setup(unavailable(reason))
      await handler(makeJob(), ctx)
      expect(channel.status).toBe('requires_reauth')
      expect(channel.lastError).toBe('credentials_unreadable')
      expect(channel.lastPolledAt).toEqual(new Date(1000))
      expect(channel.channelState).toEqual({ uidNext: 10 })
      expect(fetchHistory).not.toHaveBeenCalled()
      expect(enqueueMock).not.toHaveBeenCalled()
      expect(mockReportError).toHaveBeenCalledWith(expect.any(CredentialsEncryptionUnavailableError), expect.objectContaining({
        code: 'communication_channels.poll_credentials_unavailable',
      }))
      expect(emitMock).toHaveBeenCalledWith(
        'communication_channels.channel.requires_reauth',
        expect.objectContaining({ channelId: 'c', reason: 'credentials_unreadable' }),
        { persistent: true },
      )
    })

    it.each([
      new Error('database unavailable'),
      Object.assign(new Error('unknown reason'), { code: 'CREDENTIALS_ENCRYPTION_UNAVAILABLE', reason: 'other' }),
    ])('still calls the adapter with empty credentials on another resolve failure: $message', async (error) => {
      const { channel, ctx, fetchHistory } = setup(error)
      await handler(makeJob(), ctx)
      expect(fetchHistory).toHaveBeenCalledWith(expect.objectContaining({ credentials: {} }))
      expect(channel.status).toBe('error')
      expect(channel.lastError).toBe('Invalid IMAP credentials')
    })
  })

  describe('adapter scope (#6331)', () => {
    const tenantId = '22222222-2222-2222-2222-222222222222'
    const organizationId = '33333333-3333-3333-3333-333333333333'

    function makeScopedCtx(channel: Record<string, unknown>) {
      const fetchHistory = jest.fn(async () => ({ messages: [] }))
      const credentialsResolve = jest.fn(async () => ({}))
      const { ctx, em } = makeCtx(channel, { providerKey: 'imap' }, fetchHistory)
      const baseResolve = ctx.resolve
      ctx.resolve = (<T>(name: string): T =>
        name === 'integrationCredentialsService'
          ? ({ resolve: credentialsResolve } as T)
          : baseResolve<T>(name)) as typeof ctx.resolve
      return { ctx, em, fetchHistory, credentialsResolve }
    }

    function makeChannel(channelOrganizationId: string | null) {
      return {
        id: 'c',
        isActive: true,
        status: 'connected',
        providerKey: 'imap',
        channelType: 'email',
        capabilities: { realtimePush: false },
        credentialsRef: 'cred-ref',
        organizationId: channelOrganizationId,
        userId: null,
      }
    }

    it('passes organizationId: null to fetchHistory for a channel with no organization', async () => {
      const { ctx, em, fetchHistory } = makeScopedCtx(makeChannel(null))
      await handler(makeJob({ scope: { tenantId, organizationId: null } }), ctx)
      expect(em.findOne.mock.calls[0][1]).toMatchObject({ tenantId, organizationId: null })
      expect(fetchHistory).toHaveBeenCalledTimes(1)
      expect(fetchHistory.mock.calls[0][0]).toMatchObject({
        scope: { tenantId, organizationId: null },
      })
    })

    it("passes the channel's organization to fetchHistory for an organization-scoped channel", async () => {
      const { ctx, fetchHistory } = makeScopedCtx(makeChannel(organizationId))
      await handler(makeJob({ scope: { tenantId, organizationId } }), ctx)
      expect(fetchHistory.mock.calls[0][0]).toMatchObject({
        scope: { tenantId, organizationId },
      })
    })

    it('keeps resolving credentials of an organization-less channel under the tenant key they are written with', async () => {
      const { ctx, credentialsResolve } = makeScopedCtx(makeChannel(null))
      await handler(makeJob({ scope: { tenantId, organizationId: null } }), ctx)
      expect(credentialsResolve).toHaveBeenCalledWith('channel_imap', {
        tenantId,
        organizationId: tenantId,
        userId: null,
      })
    })
  })

  it('aborts the page like a transient failure, keeping the cursor, when the dead-letter check cannot run', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: any = {
      id: 'c', isActive: true, status: 'connected', providerKey: 'imap', channelType: 'email',
      capabilities: { realtimePush: false }, lastError: null, lastPolledAt: beforePoll, channelState: null,
    }
    const ingestExecute = jest.fn(async () => {
      throw new Error('malformed MIME body')
    })
    ;(assertInboundSourcesVersion as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }))
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({ messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }, { externalMessageId: 'ext-2', body: 'y', subject: 's' }], nextCursor: undefined, hasMore: false }),
      ingestExecute,
    )
    await handler(makeJob(), ctx)
    expect(ingestExecute).toHaveBeenCalledTimes(1)
    expect(em.create).not.toHaveBeenCalledWith(ChannelIngestDeadLetter, expect.anything())
    expect(channel.lastPolledAt).toBe(beforePoll)
    expect(channel.lastError).toBe('transient_ingest_failure')
  })

  it('writes no dead-letter with the message content once the inbound sources changed during the page', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: any = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: null,
    }
    const ingestExecute = jest.fn(async () => {
      channel.inboundSourcesUpdatedAt = new Date('2026-11-02T00:00:00.000Z')
      throw new Error('malformed MIME body')
    })
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }, { externalMessageId: 'ext-2', body: 'y', subject: 's' }],
        nextCursor: undefined,
        hasMore: false,
      }),
      ingestExecute,
    )
    await handler(makeJob(), ctx)
    expect(ingestExecute).toHaveBeenCalledTimes(1)
    expect(em.create).not.toHaveBeenCalledWith(ChannelIngestDeadLetter, expect.anything())
    expect(channel.lastPolledAt).toBe(beforePoll)
    expect(channel.lastError).toBeNull()
  })

  // TC-CHANNEL-EMAIL-028 — a permanently-unprocessable message must not stall
  // the channel: it lands in the dead-letter table and the cursor advances.
  it('writes a dead-letter and advances the cursor on a PERMANENT ingest failure', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: any = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: null,
    }
    // No transient code/status → classified permanent → dead-letter.
    const ingestExecute = jest.fn(async () => {
      throw new Error('malformed MIME body')
    })
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
        nextCursor: undefined,
        hasMore: false,
      }),
      ingestExecute,
    )
    await handler(makeJob(), ctx)
    expect(em.create).toHaveBeenCalledWith(
      ChannelIngestDeadLetter,
      expect.objectContaining({
        channelId: 'c',
        externalMessageId: 'ext-1',
        errorMessage: expect.stringContaining('malformed MIME'),
      }),
    )
    expect(em.persist).toHaveBeenCalled()
    // Cursor advanced (not stalled): status stays connected, no retry enqueue,
    // lastPolledAt moved forward past the bad message.
    expect(channel.status).toBe('connected')
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(channel.lastPolledAt?.getTime() ?? 0).toBeGreaterThan(beforePoll.getTime())
  })

  // FINDING 2 regression — a replayed page that permanently fails the SAME
  // (channelId, externalMessageId) must not insert a duplicate dead-letter row.
  // writeIngestDeadLetter checks for an existing row first and no-ops if found.
  it('does NOT insert a duplicate dead-letter for the same (channelId, externalMessageId) on replay', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: any = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: null,
    }
    const ingestExecute = jest.fn(async () => {
      throw new Error('malformed MIME body')
    })
    // Dedup pre-check reports the row already exists (written by a prior poll).
    const deadLetterLookup = jest.fn(async () => ({ id: 'dead-1', externalMessageId: 'ext-1' }))
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
        nextCursor: undefined,
        hasMore: false,
      }),
      ingestExecute,
      deadLetterLookup,
    )
    await handler(makeJob(), ctx)
    // The existence check ran; no second dead-letter row was created/persisted.
    expect(deadLetterLookup).toHaveBeenCalledTimes(1)
    expect(em.create).not.toHaveBeenCalledWith(ChannelIngestDeadLetter, expect.anything())
    // Cursor still advances so the poison message does not stall the channel.
    expect(channel.status).toBe('connected')
    expect(channel.lastPolledAt?.getTime() ?? 0).toBeGreaterThan(beforePoll.getTime())
  })

  it('dead-letters adapter failedMessages, ingests subsequent normal messages, and advances cursor (#14650)', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: Record<string, unknown> = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: { uidValidity: 1, uidNext: 10 },
    }
    const ingestExecute = jest.fn(async () => ({ result: { status: 'created' }, logEntry: null }))
    const advancedCursor = encodeCursor({ uidValidity: 1, uidNext: 12 })
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [{ externalMessageId: 'normal-11@example.com', body: 'normal', subject: 'ok' }],
        failedMessages: [
          {
            externalMessageId: 'imap:10@alice@example.com',
            externalUid: '10',
            errorClass: 'MimeParseError',
            errorMessage: 'MIME parser exceeded the 30000ms limit',
            rawBody: 'From: attacker@example.com',
          },
        ],
        nextCursor: advancedCursor,
        hasMore: false,
      }),
      ingestExecute,
    )
    await handler(makeJob(), ctx)
    expect(em.create).toHaveBeenCalledWith(
      ChannelIngestDeadLetter,
      expect.objectContaining({
        channelId: 'c',
        providerKey: 'imap',
        externalUid: '10',
        externalMessageId: 'imap:10@alice@example.com',
        errorClass: 'MimeParseError',
        errorMessage: 'MIME parser exceeded the 30000ms limit',
      }),
    )
    expect(ingestExecute).toHaveBeenCalledTimes(1)
    expect(channel.status).toBe('connected')
    expect(channel.lastError).toBeNull()
    expect(channel.channelState).toEqual({ uidValidity: 1, uidNext: 12 })
    expect((channel.lastPolledAt as Date | null)?.getTime() ?? 0).toBeGreaterThan(beforePoll.getTime())
  })

  it('dead-letters failedMessages and advances cursor even when the page has zero normal messages (#14650)', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: Record<string, unknown> = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: { uidValidity: 1, uidNext: 10 },
    }
    const ingestExecute = jest.fn(async () => ({ result: {}, logEntry: null }))
    const advancedCursor = encodeCursor({ uidValidity: 1, uidNext: 11 })
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [],
        failedMessages: [
          {
            externalMessageId: 'imap:10@alice@example.com',
            externalUid: '10',
            errorClass: 'MimeParseError',
            errorMessage: 'MIME parser exceeded the 30000ms limit',
          },
        ],
        nextCursor: advancedCursor,
        hasMore: false,
      }),
      ingestExecute,
    )
    await handler(makeJob(), ctx)
    expect(em.create).toHaveBeenCalledWith(
      ChannelIngestDeadLetter,
      expect.objectContaining({
        externalMessageId: 'imap:10@alice@example.com',
        errorClass: 'MimeParseError',
      }),
    )
    expect(ingestExecute).not.toHaveBeenCalled()
    expect(channel.channelState).toEqual({ uidValidity: 1, uidNext: 11 })
    expect(channel.status).toBe('connected')
  })

  it('aborts page without advancing cursor when inbound sources guard fails before failedMessages dead-letter (#14650)', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: Record<string, unknown> = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: { uidValidity: 1, uidNext: 10 },
    }
    ;(assertInboundSourcesVersion as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
    )
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [],
        failedMessages: [
          {
            externalMessageId: 'imap:10@alice@example.com',
            externalUid: '10',
            errorClass: 'MimeParseError',
            errorMessage: 'MIME parser exceeded the 30000ms limit',
          },
        ],
        nextCursor: encodeCursor({ uidValidity: 1, uidNext: 11 }),
        hasMore: false,
      }),
    )
    await handler(makeJob(), ctx)
    expect(em.create).not.toHaveBeenCalledWith(ChannelIngestDeadLetter, expect.anything())
    expect(channel.channelState).toEqual({ uidValidity: 1, uidNext: 10 })
    expect(channel.lastError).toBe('transient_ingest_failure')
  })

  it('discards the page with no dead-letter and no error when inbound sources change before failedMessages dead-letter (#14650)', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: Record<string, unknown> = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: { uidValidity: 1, uidNext: 10 },
    }
    ;(assertInboundSourcesVersion as jest.Mock).mockRejectedValueOnce(new InboundSourcesChangedError('changed'))
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [],
        failedMessages: [
          {
            externalMessageId: 'imap:10@alice@example.com',
            externalUid: '10',
            errorClass: 'MimeParseError',
            errorMessage: 'MIME parser exceeded the 30000ms limit',
            rawBody: 'sensitive raw',
          },
        ],
        nextCursor: encodeCursor({ uidValidity: 1, uidNext: 11 }),
        hasMore: false,
      }),
    )
    await handler(makeJob(), ctx)
    expect(em.create).not.toHaveBeenCalledWith(ChannelIngestDeadLetter, expect.anything())
    expect(channel.channelState).toEqual({ uidValidity: 1, uidNext: 10 })
    expect(channel.lastError).toBeNull()
  })

  it('aborts WITHOUT advancing the cursor on a TRANSIENT ingest failure (no dead-letter)', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: any = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: null,
    }
    const ingestExecute = jest.fn(async () => {
      throw new Error('read ECONNRESET')
    })
    // A concrete cursor that a SUCCESSFUL poll would persist — proving the abort
    // path holds BOTH lastPolledAt and channelState, not just lastPolledAt.
    const advancedCursor = Buffer.from(JSON.stringify({ uidNext: 999 })).toString('base64')
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
        nextCursor: advancedCursor,
        hasMore: false,
      }),
      ingestExecute,
    )
    await handler(makeJob(), ctx)
    expect(em.create).not.toHaveBeenCalled()
    expect(channel.lastError).toBe('transient_ingest_failure')
    // Cursor held so the next tick re-fetches (idempotent at the DB layer): both
    // lastPolledAt and the channelState cursor stay at their pre-poll values.
    expect(channel.lastPolledAt).toBe(beforePoll)
    expect(channel.channelState).toBeNull()
  })

  // F7 regression — a transient Postgres error (deadlock / serialization) during
  // ingest MUST classify as transient so the loop aborts WITHOUT advancing the
  // cursor. Treating it as permanent would dead-letter the message and advance
  // the cursor, silently losing inbound mail.
  it('treats a Postgres deadlock during ingest as transient (no dead-letter, cursor held)', async () => {
    const beforePoll = new Date(Date.now() - 60 * 1000)
    const channel: any = {
      id: 'c',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: beforePoll,
      channelState: null,
    }
    const ingestExecute = jest.fn(async () => {
      const err = new Error('deadlock detected') as Error & { code?: string }
      err.code = '40P01'
      throw err
    })
    const advancedCursor = Buffer.from(JSON.stringify({ uidNext: 999 })).toString('base64')
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'imap' },
      async () => ({
        messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
        nextCursor: advancedCursor,
        hasMore: false,
      }),
      ingestExecute,
    )
    await handler(makeJob(), ctx)
    // NOT dead-lettered, and the cursor is held (no mail loss).
    expect(em.create).not.toHaveBeenCalled()
    expect(channel.lastError).toBe('transient_ingest_failure')
    expect(channel.lastPolledAt).toBe(beforePoll)
    expect(channel.channelState).toBeNull()
  })
})

describe('poll-channel concurrent jobs for the same channel', () => {
  type Row = Record<string, unknown>

  const tenantId = '22222222-2222-2222-2222-222222222222'
  const organizationId = '33333333-3333-3333-3333-333333333333'
  const channelId = '11111111-1111-1111-1111-111111111111'

  beforeEach(() => {
    enqueueMock.mockClear()
  })

  function encode(state: Record<string, unknown>): string {
    return Buffer.from(JSON.stringify(state)).toString('base64')
  }

  function makeRow(channelState: Record<string, unknown> | null): Row {
    return {
      id: channelId,
      tenantId,
      organizationId,
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      capabilities: { realtimePush: false },
      lastError: null,
      lastPolledAt: new Date('2026-01-01T00:00:00.000Z'),
      channelState,
    }
  }

  function makeDatabaseEm(dbRow: Row, commitError?: Error) {
    const loaded: Array<{ entity: Row; original: Row }> = []
    const em = {
      fork: jest.fn(() => makeDatabaseEm(dbRow, commitError)),
      findOne: jest.fn(async () => {
        const entity = structuredClone(dbRow)
        loaded.push({ entity, original: structuredClone(dbRow) })
        return entity
      }),
      flush: jest.fn(async () => {
        for (const tracked of loaded) {
          for (const [key, value] of Object.entries(tracked.entity)) {
            if (JSON.stringify(value) !== JSON.stringify(tracked.original[key])) {
              dbRow[key] = structuredClone(value)
              tracked.original[key] = structuredClone(value)
            }
          }
        }
      }),
      transactional: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => {
        const result = await work(em)
        if (commitError) throw commitError
        await em.flush()
        return result
      }),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
    }
    return em
  }

  function makeJobCtx(dbRow: Row, fetchHistory: (input?: unknown) => Promise<unknown>, commitError?: Error) {
    const adapter = { providerKey: 'imap', fetchHistory }
    return {
      jobId: 'job',
      attemptNumber: 1,
      queueName: 'communication-channels-poll',
      resolve: ((name: string) => {
        if (name === 'em') return makeDatabaseEm(dbRow, commitError)
        if (name === 'channelAdapterRegistry') return { get: () => adapter }
        if (name === 'commandBus') return { execute: jest.fn(async () => ({ result: {}, logEntry: null })) }
        if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
        return null
      }) as <T>(name: string) => T,
    }
  }

  function makeJob(): QueuedJob<PollChannelJobPayload> {
    return {
      id: 'job',
      createdAt: new Date().toISOString(),
      payload: { channelId, scope: { tenantId, organizationId }, attempt: 1 },
    }
  }

  it('does not let a job that started from an older cursor overwrite a cursor another job already advanced', async () => {
    const dbRow = makeRow({ uidValidity: 7, uidNext: 5 })
    let releaseSlowFetch: () => void = () => undefined
    const slowFetchGate = new Promise<void>((resolve) => {
      releaseSlowFetch = resolve
    })
    let slowFetchStarted: () => void = () => undefined
    const slowFetchStartedSignal = new Promise<void>((resolve) => {
      slowFetchStarted = resolve
    })

    const slowJob = handler(
      makeJob(),
      makeJobCtx(dbRow, async () => {
        slowFetchStarted()
        await slowFetchGate
        return { messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 10 }), hasMore: true }
      }),
    )
    await slowFetchStartedSignal

    await handler(
      makeJob(),
      makeJobCtx(dbRow, async () => ({
        messages: [],
        nextCursor: encode({ uidValidity: 7, uidNext: 999 }),
        hasMore: false,
      })),
    )
    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 999 })

    releaseSlowFetch()
    await slowJob

    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 999 })
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('keeps push-delivery keys written while the poll was fetching', async () => {
    const dbRow = makeRow({ uidValidity: 7, uidNext: 5, pushStatus: 'active', watchExpirationMs: 1000 })
    await handler(
      makeJob(),
      makeJobCtx(dbRow, async () => {
        dbRow.channelState = { uidValidity: 7, uidNext: 5, pushStatus: 'active', watchExpirationMs: 2000 }
        return { messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 8 }), hasMore: true }
      }),
    )

    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 8, pushStatus: 'active', watchExpirationMs: 2000 })
    expect(enqueueMock).toHaveBeenCalledTimes(1)
  })

  it('passes configured inbound sources to fetchHistory and omits the field for a default channel', async () => {
    const calls: Array<Record<string, unknown>> = []
    const configured = { ...makeRow({ uidValidity: 7, uidNext: 5 }), inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-01-02T00:00:00.000Z') }
    await handler(makeJob(), makeJobCtx(configured, async (input?: unknown) => {
      calls.push(input as Record<string, unknown>)
      return { messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 5 }), hasMore: false }
    }))
    const defaults = makeRow({ uidValidity: 7, uidNext: 5 })
    await handler(makeJob(), makeJobCtx(defaults, async (input?: unknown) => {
      calls.push(input as Record<string, unknown>)
      return { messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 5 }), hasMore: false }
    }))
    expect(calls[0].inboundSources).toEqual(['Offers'])
    expect('inboundSources' in calls[1]).toBe(false)
  })

  it('discards the page when the inbound sources changed while the page was fetched', async () => {
    const dbRow = { ...makeRow({ uidValidity: 7, uidNext: 5 }), inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-01-02T00:00:00.000Z') }
    await handler(
      makeJob(),
      makeJobCtx(dbRow, async () => {
        dbRow.inboundSources = ['Invoices']
        dbRow.inboundSourcesUpdatedAt = new Date('2026-01-03T00:00:00.000Z')
        return { messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 9 }), hasMore: true }
      }),
    )
    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 5 })
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('writes no message, cursor or error when the inbound sources change after the page was fetched', async () => {
    const dbRow = { ...makeRow({ uidValidity: 7, uidNext: 5 }), inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-01-02T00:00:00.000Z') }
    const execute = jest.fn(async () => ({ result: {}, logEntry: null }))
    const ctx = makeJobCtx(dbRow, async () => {
      dbRow.inboundSources = ['Invoices']
      dbRow.inboundSourcesUpdatedAt = new Date('2026-01-03T00:00:00.000Z')
      return { messages: [{ externalMessageId: 'from-removed-folder@x' }], nextCursor: encode({ uidValidity: 7, uidNext: 9 }), hasMore: false }
    })
    const baseResolve = ctx.resolve
    ctx.resolve = (<T>(name: string) => (name === 'commandBus' ? { execute } : baseResolve(name))) as typeof ctx.resolve
    await handler(makeJob(), ctx)
    expect(execute).not.toHaveBeenCalled()
    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 5 })
    expect(dbRow.lastError).toBeNull()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('passes the starting version to every ingest and stops the page, writing nothing, when an ingest reports the sources changed', async () => {
    const dbRow = { ...makeRow({ uidValidity: 7, uidNext: 5 }), inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-01-02T00:00:00.000Z') }
    const execute = jest.fn(async (_id: string, args: { input: { message: { externalMessageId: string } } }) => {
      if (args.input.message.externalMessageId === 'b@x') throw new InboundSourcesChangedError('changed')
      return { result: {}, logEntry: null }
    })
    const ctx = makeJobCtx(dbRow, async () => ({
      messages: [{ externalMessageId: 'a@x' }, { externalMessageId: 'b@x' }, { externalMessageId: 'c@x' }],
      nextCursor: encode({ uidValidity: 7, uidNext: 9 }),
      hasMore: false,
    }))
    const baseResolve = ctx.resolve
    ctx.resolve = (<T>(name: string) => (name === 'commandBus' ? { execute } : baseResolve(name))) as typeof ctx.resolve
    await handler(makeJob(), ctx)
    expect(execute.mock.calls.map((call) => call[1].input.message.externalMessageId)).toEqual(['a@x', 'b@x'])
    expect(execute.mock.calls.every((call) => (call[1].input as { expectedInboundSourcesVersion?: number }).expectedInboundSourcesVersion === new Date('2026-01-02T00:00:00.000Z').getTime())).toBe(true)
    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 5 })
    expect(dbRow.lastError).toBeNull()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('treats a failing fence as a transient poll failure: cursor kept, error recorded, retried with backoff', async () => {
    const dbRow = makeRow({ uidValidity: 7, uidNext: 5 })
    ;(withInboundSourcesFence as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('timeout exceeded when trying to connect'), { code: 'ETIMEDOUT' }))
    await handler(makeJob(), makeJobCtx(dbRow, async () => ({
      messages: [{ externalMessageId: 'm@x' }], nextCursor: encode({ uidValidity: 7, uidNext: 9 }), hasMore: false,
    })))
    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 5 })
    expect(dbRow.lastError).toEqual(expect.stringContaining('timeout'))
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ attempt: 2 }), expect.objectContaining({ delayMs: expect.any(Number) }))
  })

  it('records unreadable inbound sources in lastError without leaving connected, and clears it on a clean poll', async () => {
    const dbRow = { ...makeRow({ uidValidity: 7, uidNext: 5 }), inboundSources: ['Offers', 'Gone'] }
    await handler(makeJob(), makeJobCtx(dbRow, async () => ({
      messages: [],
      nextCursor: encode({ uidValidity: 7, uidNext: 6 }),
      hasMore: false,
      sourceIssues: [{ source: 'Gone', code: 'not_found' }],
    })))
    expect(dbRow.status).toBe('connected')
    expect(dbRow.lastError).toBe('inbound_source_unavailable:["Gone"]')
    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 6 })

    await handler(makeJob(), makeJobCtx(dbRow, async () => ({
      messages: [],
      nextCursor: encode({ uidValidity: 7, uidNext: 6 }),
      hasMore: false,
    })))
    expect(dbRow.lastError).toBeNull()
  })

  it('keeps a requires_reauth status and its error set while the page was fetched', async () => {
    const dbRow = { ...makeRow({ uidValidity: 7, uidNext: 5 }), status: 'error', lastError: 'ETIMEDOUT' }
    await handler(
      makeJob(),
      makeJobCtx(dbRow, async () => {
        dbRow.status = 'requires_reauth'
        dbRow.lastError = 'invalid_grant'
        return { messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 8 }), hasMore: false }
      }),
    )

    expect(dbRow.status).toBe('requires_reauth')
    expect(dbRow.lastError).toBe('invalid_grant')
    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 8 })
  })

  it('discards the page when the channel was deactivated while the page was fetched', async () => {
    const dbRow = makeRow({ uidValidity: 7, uidNext: 5 })
    const lastPolledAt = dbRow.lastPolledAt
    await handler(
      makeJob(),
      makeJobCtx(dbRow, async () => {
        dbRow.isActive = false
        return { messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 8 }), hasMore: true }
      }),
    )

    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 5 })
    expect(dbRow.lastPolledAt).toEqual(lastPolledAt)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('recovers an error channel to connected and clears its error on a successful poll', async () => {
    const dbRow = { ...makeRow({ uidValidity: 7, uidNext: 5 }), status: 'error', lastError: 'ETIMEDOUT' }
    await handler(
      makeJob(),
      makeJobCtx(dbRow, async () => ({ messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 8 }), hasMore: false })),
    )

    expect(dbRow.status).toBe('connected')
    expect(dbRow.lastError).toBeNull()
    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 8 })
  })

  it('leaves the channel untouched and enqueues nothing when the commit transaction fails', async () => {
    const dbRow = makeRow({ uidValidity: 7, uidNext: 5 })
    const lastPolledAt = dbRow.lastPolledAt
    await expect(
      handler(
        makeJob(),
        makeJobCtx(
          dbRow,
          async () => ({ messages: [], nextCursor: encode({ uidValidity: 7, uidNext: 8 }), hasMore: true }),
          new Error('could not serialize access'),
        ),
      ),
    ).rejects.toThrow('could not serialize access')

    expect(dbRow.channelState).toEqual({ uidValidity: 7, uidNext: 5 })
    expect(dbRow.lastPolledAt).toEqual(lastPolledAt)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('skips polling when the personal channel owner is deactivated without calling fetchHistory (#13938)', async () => {
    const fetchHistory = jest.fn(async () => ({ messages: [] }))
    const credentialsResolve = jest.fn(async () => ({ accessToken: 'secret' }))
    const channel = {
      id: '11111111-1111-1111-1111-111111111111',
      tenantId: '22222222-2222-2222-2222-222222222222',
      organizationId: '33333333-3333-3333-3333-333333333333',
      userId: 'user-deactivated',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      credentialsRef: 'cred-1',
      capabilities: { realtimePush: false },
      channelState: null,
      lastPolledAt: null,
    }
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === User) {
          expect(where).toMatchObject({ id: 'user-deactivated', isConfirmed: true, deletedAt: null })
          return null
        }
        return channel
      }),
      flush: jest.fn(async () => undefined),
      fork: jest.fn((): unknown => em),
    }
    const ctx = {
      jobId: 'job-deactivated',
      attemptNumber: 1,
      queueName: 'communication-channels-poll',
      resolve: ((name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'channelAdapterRegistry') return { get: () => ({ fetchHistory }) }
        if (name === 'integrationCredentialsService') return { resolve: credentialsResolve }
        return null
      }) as <T>(name: string) => T,
    }

    await handler(
      {
        id: 'job-deactivated',
        createdAt: new Date().toISOString(),
        payload: {
          channelId: channel.id,
          scope: { tenantId: channel.tenantId, organizationId: channel.organizationId },
          attempt: 1,
        },
      },
      ctx,
    )

    expect(credentialsResolve).not.toHaveBeenCalled()
    expect(fetchHistory).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('continues polling when the personal channel owner is active (#13938)', async () => {
    const fetchHistory = jest.fn(async () => ({ messages: [], hasMore: false }))
    const channel = {
      id: '11111111-1111-1111-1111-111111111111',
      tenantId: '22222222-2222-2222-2222-222222222222',
      organizationId: '33333333-3333-3333-3333-333333333333',
      userId: 'user-active',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      credentialsRef: null,
      capabilities: { realtimePush: false },
      channelState: null,
      lastPolledAt: null,
    }
    const em = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === User) return { id: 'user-active' }
        return channel
      }),
      flush: jest.fn(async () => undefined),
      fork: jest.fn((): unknown => em),
      transactional: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(em)),
    }
    const ctx = {
      jobId: 'job-active',
      attemptNumber: 1,
      queueName: 'communication-channels-poll',
      resolve: ((name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'channelAdapterRegistry') return { get: () => ({ fetchHistory }) }
        if (name === 'commandBus') return { execute: jest.fn(async () => ({ result: {} })) }
        return null
      }) as <T>(name: string) => T,
    }

    await handler(
      {
        id: 'job-active',
        createdAt: new Date().toISOString(),
        payload: {
          channelId: channel.id,
          scope: { tenantId: channel.tenantId, organizationId: channel.organizationId },
          attempt: 1,
        },
      },
      ctx,
    )

    expect(fetchHistory).toHaveBeenCalledTimes(1)
  })
})
