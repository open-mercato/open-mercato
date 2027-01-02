import handler, { metadata, type GmailHistorySyncJobPayload } from '../gmail-history-sync'
import type { QueuedJob } from '@open-mercato/queue'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel, ChannelIngestDeadLetter } from '../../data/entities'
import { PUSH_STATE_KEYS } from '../../lib/push-state'
import { InboundSourcesChangedError, assertInboundSourcesVersion } from '../../lib/inbound-sources-fence'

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

const enqueueMock = jest.fn(async () => 'next-job')
jest.mock('../../lib/queue', () => {
  const actual = jest.requireActual('../../lib/queue')
  return {
    ...actual,
    getCommunicationChannelsQueue: jest.fn(() => ({ enqueue: enqueueMock })),
  }
})

describe('gmail-history-sync worker metadata', () => {
  it('targets the gmail-history-sync queue with concurrency 5', () => {
    expect(metadata.queue).toBe('communication-channels-gmail-history-sync')
    expect(metadata.id).toBe('communication_channels:gmail-history-sync')
    expect(metadata.concurrency).toBe(5)
  })
})

describe('gmail-history-sync worker behaviour', () => {
  beforeEach(() => {
    enqueueMock.mockClear()
  })

  function makeJob(
    payload: Partial<GmailHistorySyncJobPayload> = {},
  ): QueuedJob<GmailHistorySyncJobPayload> {
    return {
      id: 'job-1',
      createdAt: new Date().toISOString(),
      payload: {
        channelId: '11111111-1111-1111-1111-111111111111',
        scope: {
          tenantId: '22222222-2222-2222-2222-222222222222',
          organizationId: '33333333-3333-3333-3333-333333333333',
        },
        notification: { emailAddress: 'inbox@example.com', historyId: '4242' },
        ...payload,
      },
    }
  }

  /**
   * Builds the job context. The channel load (findOneWithDecryption →
   * em.findOne(CommunicationChannel, ...)) resolves to `channel`; the
   * dead-letter dedup pre-check (writeIngestDeadLetter → em.findOne(
   * ChannelIngestDeadLetter, ...)) uses the injectable `deadLetterLookup`
   * (defaults to "no existing row"). Same dispatch-by-entity convention as
   * poll-channel.test.ts.
   */
  function makeCtx(
    channel: any,
    adapter: any,
    ingestExecuteImpl?: (...args: any[]) => Promise<any>,
    deadLetterLookup: jest.Mock = jest.fn(async () => null),
  ) {
    const em = {
      fork: jest.fn(),
      transactional: jest.fn(),
      findOne: jest.fn(async (entity: unknown) =>
        entity === ChannelIngestDeadLetter ? deadLetterLookup() : channel,
      ),
      flush: jest.fn(async () => undefined),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
    }
    em.fork.mockReturnValue(em)
    em.transactional.mockImplementation((callback: (transaction: typeof em) => Promise<unknown>) => callback(em))
    const ctx = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: 'communication-channels-gmail-history-sync',
      resolve: ((name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'channelAdapterRegistry') return { get: () => adapter }
        if (name === 'commandBus')
          return { execute: ingestExecuteImpl ?? jest.fn(async () => ({ result: {}, logEntry: null })) }
        if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
        return null
      }) as <T>(name: string) => T,
    }
    return { ctx, em, deadLetterLookup }
  }

  function baseChannel(overrides: Record<string, unknown> = {}) {
    return {
      id: '11111111-1111-1111-1111-111111111111',
      isActive: true,
      status: 'connected',
      providerKey: 'gmail',
      channelType: 'email',
      userId: null,
      credentialsRef: null,
      channelState: {},
      lastPolledAt: null,
      ...overrides,
    }
  }


  it('discards a stale page and its drain when another writer advanced the cursor', async () => {
    const initial = baseChannel({ channelState: { historyId: '100' } })
    const current = baseChannel({ channelState: { historyId: '300', pushStatus: 'active' } })
    const { ctx, em } = makeCtx(initial, { applyPushNotification: async () => ({
      messages: [], nextCursor: Buffer.from(JSON.stringify({ historyId: '200' })).toString('base64'), hasMore: true,
    }) })
    em.findOne.mockResolvedValueOnce(initial).mockResolvedValue(current)
    await handler(makeJob(), ctx)
    expect(current.channelState).toEqual({ historyId: '300', pushStatus: 'active' })
    expect(em.flush).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('preserves push keys updated during fetch and removes completed drain tokens', async () => {
    const initial = baseChannel({ channelState: { historyId: '100', pendingHistoryPageToken: 'old-page', pushStatus: 'active' } })
    const current = baseChannel({ channelState: { historyId: '100', pendingHistoryPageToken: 'old-page', pushStatus: 'inactive', watchExpirationMs: null } })
    const { ctx, em } = makeCtx(initial, { applyPushNotification: async () => ({
      messages: [], nextCursor: Buffer.from(JSON.stringify({ historyId: '200' })).toString('base64'),
    }) })
    em.findOne.mockResolvedValueOnce(initial).mockResolvedValue(current)
    await handler(makeJob(), ctx)
    expect(current.channelState).toEqual({ historyId: '200', pushStatus: 'inactive', watchExpirationMs: null })
    expect(current.lastPolledAt).toBeInstanceOf(Date)
    expect(em.transactional).toHaveBeenCalledTimes(1)
  })

  it('passes the configured labels to applyPushNotification and discards the page when they change', async () => {
    const initial = baseChannel({ channelState: { historyId: '100' }, inboundSources: ['Label_1'], inboundSourcesUpdatedAt: new Date('2026-11-01T00:00:00.000Z') })
    const current = baseChannel({ channelState: { historyId: '100' }, inboundSources: ['Label_2'], inboundSourcesUpdatedAt: new Date('2026-11-02T00:00:00.000Z') })
    const applyPushNotification = jest.fn(async () => ({
      messages: [], nextCursor: Buffer.from(JSON.stringify({ historyId: '200' })).toString('base64'), hasMore: true,
    }))
    const { ctx, em } = makeCtx(initial, { applyPushNotification })
    em.findOne.mockResolvedValueOnce(initial).mockResolvedValue(current)
    await handler(makeJob(), ctx)
    expect(applyPushNotification).toHaveBeenCalledWith(expect.objectContaining({ inboundSources: ['Label_1'] }))
    expect(current.channelState).toEqual({ historyId: '100' })
    expect(em.flush).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('ingests nothing once the inbound sources changed after the page was fetched', async () => {
    const initial = baseChannel({ channelState: { historyId: '100' }, inboundSources: ['Label_1'], inboundSourcesUpdatedAt: new Date('2026-11-01T00:00:00.000Z') })
    const current = baseChannel({ channelState: { historyId: '100' }, inboundSources: ['Label_2'], inboundSourcesUpdatedAt: new Date('2026-11-02T00:00:00.000Z') })
    const execute = jest.fn(async () => ({ result: {}, logEntry: null }))
    const { ctx, em } = makeCtx(initial, { applyPushNotification: async () => ({
      messages: [{ externalMessageId: 'old-label@x' }], nextCursor: Buffer.from(JSON.stringify({ historyId: '200' })).toString('base64'),
    }) }, execute)
    em.findOne.mockResolvedValueOnce(initial).mockResolvedValue(current)
    await handler(makeJob(), ctx)
    expect(execute).not.toHaveBeenCalled()
    expect(current.channelState).toEqual({ historyId: '100' })
  })

  it('passes the starting version to every ingest and stops without a cursor or dead-letter when an ingest reports the sources changed', async () => {
    const version = new Date('2026-11-01T00:00:00.000Z')
    const channel = baseChannel({ channelState: { historyId: '100' }, inboundSources: ['Label_1'], inboundSourcesUpdatedAt: version })
    const execute = jest.fn(async (_id: string, args: { input: { message: { externalMessageId: string } } }) => {
      if (args.input.message.externalMessageId === 'a@x') throw new InboundSourcesChangedError('changed')
      return { result: {}, logEntry: null }
    })
    const { ctx, em } = makeCtx(channel, { applyPushNotification: async () => ({
      messages: [{ externalMessageId: 'a@x' }, { externalMessageId: 'b@x' }],
      nextCursor: Buffer.from(JSON.stringify({ historyId: '200' })).toString('base64'),
    }) }, execute)
    await handler(makeJob(), ctx)
    expect(execute).toHaveBeenCalledTimes(1)
    expect((execute.mock.calls[0][1].input as { expectedInboundSourcesVersion?: number }).expectedInboundSourcesVersion).toBe(version.getTime())
    expect(channel.channelState).toEqual({ historyId: '100' })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('records unreadable labels from push sync in lastError and clears them on a clean sync', async () => {
    const channel = baseChannel({ channelState: { historyId: '100' }, inboundSources: ['Label_1', 'Gone'], lastError: null })
    const { ctx } = makeCtx(channel, { applyPushNotification: async () => ({
      messages: [], nextCursor: Buffer.from(JSON.stringify({ historyId: '200' })).toString('base64'),
      sourceIssues: [{ source: 'Gone', code: 'not_found' }],
    }) })
    await handler(makeJob(), ctx)
    expect(channel.lastError).toBe('inbound_source_unavailable:["Gone"]')
    const { ctx: cleanCtx } = makeCtx(channel, { applyPushNotification: async () => ({
      messages: [], nextCursor: Buffer.from(JSON.stringify({ historyId: '300' })).toString('base64'),
    }) })
    await handler(makeJob(), cleanCtx)
    expect(channel.lastError).toBeNull()
  })

  it('omits inboundSources for a default channel', async () => {
    const applyPushNotification = jest.fn(async () => ({ messages: [] }))
    const { ctx } = makeCtx(baseChannel(), { applyPushNotification })
    await handler(makeJob(), ctx)
    expect('inboundSources' in (applyPushNotification.mock.calls[0] as unknown[])[0] as object).toBe(false)
  })

  it('does not drain after a failed cursor commit', async () => {
    const { ctx, em } = makeCtx(baseChannel(), { applyPushNotification: async () => ({
      messages: [], nextCursor: Buffer.from('{}').toString('base64'), hasMore: true,
    }) })
    em.flush.mockRejectedValueOnce(new Error('commit failed'))
    await handler(makeJob(), ctx)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (a) early-returns when the channel is missing.
  it('skips when channel is not found', async () => {
    const applyPushNotification = jest.fn()
    const { ctx } = makeCtx(null, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx)
    expect(applyPushNotification).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (a) early-returns when the channel is inactive.
  it('skips when channel is inactive', async () => {
    const applyPushNotification = jest.fn()
    const channel = baseChannel({ isActive: false })
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx)
    expect(applyPushNotification).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (a) early-returns when status !== 'connected'.
  it('skips when channel.status !== "connected"', async () => {
    const applyPushNotification = jest.fn()
    const channel = baseChannel({ status: 'requires_reauth' })
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx)
    expect(applyPushNotification).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (a) early-returns when the adapter does not implement applyPushNotification.
  it('skips when adapter does not support applyPushNotification', async () => {
    const channel = baseChannel()
    const { ctx } = makeCtx(channel, { providerKey: 'gmail' }) // no applyPushNotification
    await handler(makeJob(), ctx)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (b) a transient failure from applyPushNotification RE-THROWS so the queue retries.
  it('re-throws a transient applyPushNotification failure (queue retries)', async () => {
    const channel = baseChannel()
    const err = new Error('connect ETIMEDOUT')
    const applyPushNotification = jest.fn(async () => {
      throw err
    })
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await expect(handler(makeJob(), ctx)).rejects.toBe(err)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (b inverse) a PERMANENT applyPushNotification failure is swallowed (no throw, no re-enqueue).
  it('swallows a permanent applyPushNotification failure without throwing', async () => {
    const channel = baseChannel()
    const err = new Error('Forbidden') as Error & { status?: number }
    err.status = 403
    const applyPushNotification = jest.fn(async () => {
      throw err
    })
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await expect(handler(makeJob(), ctx)).resolves.toBeUndefined()
    expect(enqueueMock).not.toHaveBeenCalled()
    // Permanent push failure returns before any cursor persistence.
    expect(em.flush).not.toHaveBeenCalled()
  })

  // (b, per-message) a transient ingest failure RE-THROWS so the queue retries the job.
  it('re-throws a transient ingest failure (queue retries from a safe point)', async () => {
    const channel = baseChannel()
    const applyPushNotification = jest.fn(async () => ({
      messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
      nextCursor: undefined,
      hasMore: false,
    }))
    const ingestExecute = jest.fn(async () => {
      throw new Error('read ECONNRESET')
    })
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification }, ingestExecute)
    await expect(handler(makeJob(), ctx)).rejects.toThrow(/ECONNRESET/)
  })

  // (c) a PERMANENT parse/ingest failure for a single message routes to the
  // dead-letter table rather than throwing the whole job.
  it('writes a dead-letter on a permanent ingest failure (does not throw)', async () => {
    const channel = baseChannel()
    const applyPushNotification = jest.fn(async () => ({
      messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
      nextCursor: undefined,
      hasMore: false,
    }))
    // No transient code/status → classified permanent → dead-letter.
    const ingestExecute = jest.fn(async () => {
      throw new Error('malformed MIME body')
    })
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification }, ingestExecute)
    await expect(handler(makeJob(), ctx)).resolves.toBeUndefined()
    expect(em.create).toHaveBeenCalledWith(
      ChannelIngestDeadLetter,
      expect.objectContaining({
        channelId: '11111111-1111-1111-1111-111111111111',
        externalMessageId: 'ext-1',
        errorMessage: expect.stringContaining('malformed MIME'),
      }),
    )
    expect(em.persist).toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('re-throws to the queue, writing no dead-letter or cursor, when the dead-letter check cannot run', async () => {
    const channel = baseChannel({ channelState: { historyId: '100' } })
    const applyPushNotification = jest.fn(async () => ({
      messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
      nextCursor: Buffer.from(JSON.stringify({ historyId: '200' })).toString('base64'),
    }))
    const ingestExecute = jest.fn(async () => {
      throw new Error('malformed MIME body')
    })
    const lockTimeout = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
    ;(assertInboundSourcesVersion as jest.Mock).mockRejectedValueOnce(lockTimeout)
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification }, ingestExecute)
    await expect(handler(makeJob(), ctx)).rejects.toBe(lockTimeout)
    expect(em.create).not.toHaveBeenCalledWith(ChannelIngestDeadLetter, expect.anything())
    expect(channel.channelState).toEqual({ historyId: '100' })
  })

  // (f) idempotency: a duplicate inbound that permanently fails the SAME
  // (channelId, externalMessageId) does not create a second dead-letter row.
  it('does NOT insert a duplicate dead-letter for the same (channelId, externalMessageId) on replay', async () => {
    const channel = baseChannel()
    const applyPushNotification = jest.fn(async () => ({
      messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
      nextCursor: undefined,
      hasMore: false,
    }))
    const ingestExecute = jest.fn(async () => {
      throw new Error('malformed MIME body')
    })
    const deadLetterLookup = jest.fn(async () => ({ id: 'dead-1', externalMessageId: 'ext-1' }))
    const { ctx, em } = makeCtx(
      channel,
      { providerKey: 'gmail', applyPushNotification },
      ingestExecute,
      deadLetterLookup,
    )
    await expect(handler(makeJob(), ctx)).resolves.toBeUndefined()
    expect(deadLetterLookup).toHaveBeenCalledTimes(1)
    expect(em.create).not.toHaveBeenCalledWith(ChannelIngestDeadLetter, expect.anything())
  })

  // (f) idempotency at the ingest layer: a duplicate inbound reported by the
  // command does NOT throw and does NOT dead-letter (the command no-ops).
  it('treats a command-reported duplicate as a no-op (no throw, no dead-letter)', async () => {
    const channel = baseChannel()
    const applyPushNotification = jest.fn(async () => ({
      messages: [{ externalMessageId: 'ext-1', body: 'x', subject: 's' }],
      nextCursor: undefined,
      hasMore: false,
    }))
    const ingestExecute = jest.fn(async () => ({ result: { status: 'duplicate' as const }, logEntry: null }))
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification }, ingestExecute)
    await expect(handler(makeJob(), ctx)).resolves.toBeUndefined()
    expect(ingestExecute).toHaveBeenCalledTimes(1)
    expect(em.create).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('advances Gmail push history past a skipped email and dispatches a later reply', async () => {
    const startingState = { historyId: '100' }
    const skippedState = { historyId: '200' }
    const endingState = { historyId: '300' }
    const channel = baseChannel({ channelState: startingState })
    const unrelated = { externalMessageId: 'unrelated' }
    const eligibleReply = { externalMessageId: 'eligible-reply' }
    const applyPushNotification = jest.fn()
      .mockResolvedValueOnce({ messages: [unrelated], nextCursor: encodeCursor(skippedState) })
      .mockResolvedValueOnce({ messages: [eligibleReply], nextCursor: encodeCursor(endingState) })
    const execute = jest.fn()
      .mockResolvedValueOnce({ result: { status: 'skipped' } })
      .mockResolvedValueOnce({ result: { status: 'created' } })
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification }, execute)

    await handler(makeJob(), ctx)
    expect(channel.channelState).toEqual(skippedState)

    await handler(makeJob(), ctx)
    expect(channel.channelState).toEqual(endingState)
    expect(applyPushNotification.mock.calls.map(([input]) => input.channelState)).toEqual([
      startingState, skippedState,
    ])
    expect(execute.mock.calls.map(([, { input }]) => input.message)).toEqual([unrelated, eligibleReply])
    expect(em.create).not.toHaveBeenCalled()
  })

  // Happy path: dispatches each message through the ingest command with the
  // canonical command id and the correct per-message input.
  it('dispatches each message through the ingest command', async () => {
    const channel = baseChannel()
    const applyPushNotification = jest.fn(async () => ({
      messages: [
        { externalMessageId: 'ext-1', body: 'a', subject: 's1' },
        { externalMessageId: 'ext-2', body: 'b', subject: 's2' },
      ],
      nextCursor: undefined,
      hasMore: false,
    }))
    const ingestExecute = jest.fn(async () => ({ result: { status: 'created' as const }, logEntry: null }))
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification }, ingestExecute)
    await handler(makeJob(), ctx)
    expect(ingestExecute).toHaveBeenCalledTimes(2)
    expect(ingestExecute.mock.calls[0][0]).toBe('communication_channels.message.ingest_inbound')
    const firstInput = (ingestExecute.mock.calls[0][1] as any).input
    expect(firstInput.providerKey).toBe('gmail')
    expect(firstInput.channelId).toBe('11111111-1111-1111-1111-111111111111')
    expect(firstInput.message.externalMessageId).toBe('ext-1')
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (d) multi-page drain: hasMore + nextCursor re-enqueues with an incremented
  // drainPage and a delay.
  it('re-enqueues with an incremented drainPage when hasMore + nextCursor', async () => {
    const channel = baseChannel()
    const nextCursor = Buffer.from(JSON.stringify({ historyId: '5000' })).toString('base64')
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      nextCursor,
      hasMore: true,
    }))
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob({ drainPage: 3 }), ctx)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [payload, options] = enqueueMock.mock.calls[0]
    expect((payload as GmailHistorySyncJobPayload).drainPage).toBe(4)
    expect((payload as GmailHistorySyncJobPayload).channelId).toBe(
      '11111111-1111-1111-1111-111111111111',
    )
    expect((options as { delayMs: number })?.delayMs).toBeGreaterThan(0)
  })

  // (d) drain starts at page 0 when drainPage is omitted from the payload.
  it('re-enqueues at drainPage=1 when drainPage is omitted', async () => {
    const channel = baseChannel()
    const nextCursor = Buffer.from(JSON.stringify({ historyId: '5000' })).toString('base64')
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      nextCursor,
      hasMore: true,
    }))
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx) // no drainPage
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect((enqueueMock.mock.calls[0][0] as GmailHistorySyncJobPayload).drainPage).toBe(1)
  })

  // (d) drain cap: at MAX_DRAIN_PAGES the worker STOPS re-enqueueing (no unbounded loop).
  it('stops re-enqueueing once the drain page cap is reached', async () => {
    const channel = baseChannel()
    const nextCursor = Buffer.from(JSON.stringify({ historyId: '5000' })).toString('base64')
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      nextCursor,
      hasMore: true,
    }))
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    // drainPage 100 === MAX_DRAIN_PAGES → the `drainPage < MAX_DRAIN_PAGES` guard
    // is false, so no further re-enqueue (loop is bounded).
    await handler(makeJob({ drainPage: 100 }), ctx)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (d) hasMore is true but nextCursor is absent → no re-enqueue (both required).
  it('does not re-enqueue when hasMore is true but nextCursor is missing', async () => {
    const channel = baseChannel()
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      nextCursor: undefined,
      hasMore: true,
    }))
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  // (e) preservePushState: a completed drain (decoded cursor omits the
  // mid-drain resumption token) must NOT retain a stale pendingHistoryPageToken,
  // but MUST carry the hub-owned push-state keys forward.
  it('carries push-state keys forward and drops a stale pendingHistoryPageToken on cursor merge', async () => {
    const channel = baseChannel({
      channelState: {
        pendingHistoryPageToken: 'STALE-mid-drain-token',
        pushStatus: 'active',
        pubsubTopic: 'projects/p/topics/gmail-push',
        watchExpirationMs: 9999999999,
      },
    })
    // Decoded cursor for a COMPLETED drain: advances historyId, omits the
    // resumption token and the push keys (JSON.stringify drops undefined).
    const decodedCursor = { historyId: '6000' }
    const nextCursor = Buffer.from(JSON.stringify(decodedCursor)).toString('base64')
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      nextCursor,
      hasMore: false,
    }))
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx)

    expect(em.flush).toHaveBeenCalled()
    const merged = channel.channelState as Record<string, unknown>
    // Sync cursor advanced.
    expect(merged.historyId).toBe('6000')
    // Stale mid-drain resumption token NOT retained (the full-replace contract).
    expect(merged.pendingHistoryPageToken).toBeUndefined()
    // Hub-owned push keys carried forward.
    expect(merged.pushStatus).toBe('active')
    expect(merged.pubsubTopic).toBe('projects/p/topics/gmail-push')
    expect(merged.watchExpirationMs).toBe(9999999999)
    // lastPolledAt stamped on a successful cursor persist.
    expect(channel.lastPolledAt).toBeInstanceOf(Date)
    // Sanity: the push keys we asserted are the contract keys.
    expect(PUSH_STATE_KEYS).toEqual(
      expect.arrayContaining(['pushStatus', 'pubsubTopic', 'watchExpirationMs']),
    )
  })

  // (e cont.) a present push key in the decoded cursor wins over the previous
  // state (preservePushState only backfills MISSING keys).
  it('lets a push-state key present in the decoded cursor override the previous value', async () => {
    const channel = baseChannel({
      channelState: { pushStatus: 'active', pubsubTopic: 'old-topic' },
    })
    const decodedCursor = { historyId: '6000', pubsubTopic: 'new-topic' }
    const nextCursor = Buffer.from(JSON.stringify(decodedCursor)).toString('base64')
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      nextCursor,
      hasMore: false,
    }))
    const { ctx } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx)
    const merged = channel.channelState as Record<string, unknown>
    expect(merged.pubsubTopic).toBe('new-topic')
    expect(merged.pushStatus).toBe('active')
  })

  // No nextCursor at all → channelState is left untouched and no flush occurs.
  it('does not persist channelState when the page has no nextCursor', async () => {
    const channel = baseChannel({ channelState: { pushStatus: 'active' } })
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      nextCursor: undefined,
      hasMore: false,
    }))
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx)
    expect(em.flush).not.toHaveBeenCalled()
    expect(channel.channelState).toEqual({ pushStatus: 'active' })
    expect(channel.lastPolledAt).toBeNull()
  })

  describe('adapter scope (#6634)', () => {
    const tenantId = '22222222-2222-2222-2222-222222222222'
    const organizationId = '33333333-3333-3333-3333-333333333333'

    function makeScopedCtx(channelOrganizationId: string | null) {
      const applyPushNotification = jest.fn(async () => ({ messages: [] }))
      const credentialsResolve = jest.fn(async () => ({}))
      const channel = baseChannel({ organizationId: channelOrganizationId, credentialsRef: 'cred-ref' })
      const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
      const baseResolve = ctx.resolve
      ctx.resolve = (<T>(name: string): T =>
        name === 'integrationCredentialsService'
          ? ({ resolve: credentialsResolve } as T)
          : baseResolve<T>(name)) as typeof ctx.resolve
      return { ctx, em, applyPushNotification, credentialsResolve }
    }

    it('passes organizationId: null to applyPushNotification for a channel with no organization', async () => {
      const { ctx, em, applyPushNotification } = makeScopedCtx(null)
      await handler(makeJob({ scope: { tenantId, organizationId: null } }), ctx)
      expect(em.findOne.mock.calls[0][1]).toMatchObject({ tenantId, organizationId: null })
      expect(applyPushNotification).toHaveBeenCalledTimes(1)
      expect(applyPushNotification.mock.calls[0][0]).toMatchObject({
        scope: { tenantId, organizationId: null },
      })
    })

    it("passes the channel's organization to applyPushNotification for an organization-scoped channel", async () => {
      const { ctx, applyPushNotification } = makeScopedCtx(organizationId)
      await handler(makeJob({ scope: { tenantId, organizationId } }), ctx)
      expect(applyPushNotification.mock.calls[0][0]).toMatchObject({
        scope: { tenantId, organizationId },
      })
    })

    it('keeps resolving credentials of an organization-less channel under the tenant key they are written with', async () => {
      const { ctx, credentialsResolve } = makeScopedCtx(null)
      await handler(makeJob({ scope: { tenantId, organizationId: null } }), ctx)
      expect(credentialsResolve).toHaveBeenCalledWith('channel_gmail', {
        tenantId,
        organizationId: tenantId,
        userId: null,
      })
    })

    it('skips Gmail push history sync when the personal channel owner is deactivated (#13938)', async () => {
      const applyPushNotification = jest.fn(async () => ({ messages: [], nextCursor: undefined, hasMore: false }))
      const channel = baseChannel({ tenantId, organizationId, userId: 'user-deactivated' })
      const { ctx, em } = makeCtx(channel, { applyPushNotification })
      em.findOne.mockImplementation(async (entity: unknown) => {
        if (entity === User) return null
        if (entity === ChannelIngestDeadLetter) return null
        return channel
      })

      await handler(makeJob({ scope: { tenantId, organizationId } }), ctx)

      expect(applyPushNotification).not.toHaveBeenCalled()
    })
  })

  it('dead-letters adapter failedMessages, ingests normal messages, and advances historyId (#14650)', async () => {
    const channel = baseChannel({ channelState: { historyId: '100', pushStatus: 'active' } })
    const ingestExecute = jest.fn(async () => ({ result: { status: 'created' }, logEntry: null }))
    const applyPushNotification = jest.fn(async () => ({
      messages: [{ externalMessageId: 'normal@example.com', body: 'hi', subject: 'ok' }],
      failedMessages: [
        {
          externalMessageId: 'gmail:gm-bad@alice@gmail.com',
          externalUid: 'gm-bad',
          errorClass: 'MimeParseError',
          errorMessage: 'MIME parser exceeded the 30000ms limit',
          rawBody: 'From: attacker@example.com',
        },
      ],
      nextCursor: encodeCursor({ historyId: '200' }),
      hasMore: false,
    }))
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification }, ingestExecute)
    await handler(makeJob(), ctx)
    expect(em.create).toHaveBeenCalledWith(
      ChannelIngestDeadLetter,
      expect.objectContaining({
        channelId: channel.id,
        providerKey: 'gmail',
        externalUid: 'gm-bad',
        externalMessageId: 'gmail:gm-bad@alice@gmail.com',
        errorClass: 'MimeParseError',
      }),
    )
    expect(ingestExecute).toHaveBeenCalledTimes(1)
    expect(channel.channelState).toEqual({ historyId: '200', pushStatus: 'active' })
  })

  it('dead-letters failedMessages and advances historyId when the page has zero normal messages (#14650)', async () => {
    const channel = baseChannel({ channelState: { historyId: '100', pushStatus: 'active' } })
    const ingestExecute = jest.fn(async () => ({ result: { status: 'created' }, logEntry: null }))
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      failedMessages: [
        {
          externalMessageId: 'gmail:gm-bad@alice@gmail.com',
          externalUid: 'gm-bad',
          errorClass: 'MimeParseError',
          errorMessage: 'MIME parser failed',
        },
      ],
      nextCursor: encodeCursor({ historyId: '201' }),
      hasMore: false,
    }))
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification }, ingestExecute)
    await handler(makeJob(), ctx)
    expect(em.create).toHaveBeenCalledWith(
      ChannelIngestDeadLetter,
      expect.objectContaining({
        externalMessageId: 'gmail:gm-bad@alice@gmail.com',
        errorClass: 'MimeParseError',
      }),
    )
    expect(ingestExecute).not.toHaveBeenCalled()
    expect(channel.channelState).toEqual({ historyId: '201', pushStatus: 'active' })
  })

  it('discards the page with no dead-letter when inbound sources change during failedMessages handling (#14650)', async () => {
    const channel = baseChannel({ channelState: { historyId: '100', pushStatus: 'active' } })
    ;(assertInboundSourcesVersion as jest.Mock).mockRejectedValueOnce(new InboundSourcesChangedError('changed'))
    const applyPushNotification = jest.fn(async () => ({
      messages: [],
      failedMessages: [
        {
          externalMessageId: 'gmail:gm-bad@alice@gmail.com',
          externalUid: 'gm-bad',
          errorClass: 'MimeParseError',
          errorMessage: 'MIME parser failed',
          rawBody: 'sensitive',
        },
      ],
      nextCursor: encodeCursor({ historyId: '202' }),
      hasMore: false,
    }))
    const { ctx, em } = makeCtx(channel, { providerKey: 'gmail', applyPushNotification })
    await handler(makeJob(), ctx)
    expect(em.create).not.toHaveBeenCalledWith(ChannelIngestDeadLetter, expect.anything())
    expect(channel.channelState).toEqual({ historyId: '100', pushStatus: 'active' })
  })
})
