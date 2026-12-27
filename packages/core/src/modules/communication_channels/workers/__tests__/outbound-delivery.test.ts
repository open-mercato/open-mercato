import { asValue, createContainer } from 'awilix'
import handler, {
  OUTBOUND_DELIVERY_MAX_ATTEMPTS,
  metadata,
  type OutboundDeliveryPayload,
} from '../outbound-delivery'
import type { QueuedJob } from '@open-mercato/queue'
import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { CredentialsEncryptionUnavailableError } from '../../../integrations/lib/credentials-service'
import { Message } from '../../../messages/data/entities'
import { MessageChannelLink } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findOneWithDecryption: jest.fn(),
}))

// Mock the queue helper so the worker doesn't actually re-enqueue to a real queue
// in unit tests. We assert the helper is invoked with the right shape.
type OutboundEnqueue = ReturnType<typeof import('../../lib/queue').getCommunicationChannelsQueue>['enqueue']
const enqueueMock = jest.fn<ReturnType<OutboundEnqueue>, Parameters<OutboundEnqueue>>(async () => 'next-job-id')
jest.mock('../../lib/queue', () => {
  const actual = jest.requireActual('../../lib/queue')
  return {
    ...actual,
    getCommunicationChannelsQueue: jest.fn(() => ({ enqueue: enqueueMock })),
  }
})

describe('outbound-delivery worker metadata', () => {
  it('targets the canonical outbound queue with concurrency 10', () => {
    expect(metadata.queue).toBe('communication-channels-outbound')
    expect(metadata.id).toBe('communication_channels:outbound-delivery')
    expect(metadata.concurrency).toBe(10)
  })

  it('exports a sensible max-attempts constant', () => {
    expect(OUTBOUND_DELIVERY_MAX_ATTEMPTS).toBe(3)
  })
})

describe('outbound-delivery worker behaviour', () => {
  beforeEach(() => {
    enqueueMock.mockClear()
    jest.mocked(findOneWithDecryption).mockReset()
  })

  function makeJob(
    payload: Partial<OutboundDeliveryPayload> = {},
  ): QueuedJob<OutboundDeliveryPayload> {
    return {
      id: 'job-1',
      createdAt: new Date().toISOString(),
      payload: {
        messageId: '11111111-1111-1111-1111-111111111111',
        scope: {
          tenantId: '22222222-2222-2222-2222-222222222222',
          organizationId: '33333333-3333-3333-3333-333333333333',
        },
        attempt: 1,
        ...payload,
      },
    }
  }

  function makeCtx(execute: jest.Mock, em?: unknown) {
    const container = createContainer()
    container.register({ commandBus: asValue({ execute }), em: asValue({ fork: () => em }) })
    return {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: 'communication-channels-outbound',
      container,
      resolve: container.resolve.bind(container),
    }
  }

  it.each([
    { draft: true, matchingLink: false, dispatch: false },
    { draft: false, matchingLink: false, dispatch: false },
    { draft: false, matchingLink: true, dispatch: true },
  ])('dispatches only a committed draft send with the matching link ($draft, $matchingLink)', async ({
    draft, matchingLink, dispatch,
  }) => {
    const job = makeJob({ draftLinkId: 'a3333333-3333-4333-8333-333333333333' })
    const execute = jest.fn(async () => ({ result: { status: 'delivered' }, logEntry: null }))
    const em = { begin: jest.fn(), flush: jest.fn(), commit: jest.fn(), rollback: jest.fn() }
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => {
      if (entity === Message) return { isDraft: draft } as never
      if (entity === MessageChannelLink && matchingLink) return { id: job.payload.draftLinkId } as never
      return null
    })

    await handler(job, makeCtx(execute, em))

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, Message, { id: job.payload.messageId, ...job.payload.scope, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, job.payload.scope,
    )
    if (!draft) {
      expect(findOneWithDecryption).toHaveBeenCalledWith(
        em, MessageChannelLink, { id: job.payload.draftLinkId, messageId: job.payload.messageId, ...job.payload.scope, direction: 'outbound' },
        undefined, job.payload.scope,
      )
    }
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(dispatch ? 1 : 0)
  })

  it('returns silently on `delivered`', async () => {
    const execute = jest.fn(async () => ({
      result: { status: 'delivered' as const, messageId: 'm', channelLinkId: 'l', externalMessageId: 'e', providerKey: 'p' },
      logEntry: null,
    }))
    await expect(handler(makeJob(), makeCtx(execute))).resolves.toBeUndefined()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns silently on `already_delivered`', async () => {
    const execute = jest.fn(async () => ({
      result: { status: 'already_delivered' as const, messageId: 'm', channelLinkId: 'l' },
      logEntry: null,
    }))
    await expect(handler(makeJob(), makeCtx(execute))).resolves.toBeUndefined()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns silently on `no_channel_link` (internal-only message)', async () => {
    const execute = jest.fn(async () => ({
      result: { status: 'no_channel_link' as const },
      logEntry: null,
    }))
    await expect(handler(makeJob(), makeCtx(execute))).resolves.toBeUndefined()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('re-enqueues on transient failure when attempts remain', async () => {
    const execute = jest.fn(async () => ({
      result: {
        status: 'failed' as const,
        messageId: 'm',
        channelLinkId: 'l',
        providerKey: 'p',
        error: 'rate limited',
        transient: true,
      },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: 1 }), makeCtx(execute))
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [payload, options] = enqueueMock.mock.calls[0]
    expect((payload as OutboundDeliveryPayload).attempt).toBe(2)
    expect((options as { delayMs: number })?.delayMs).toBeGreaterThan(0)
  })

  it('honors a 60-second Graph deadline on a legacy link without participants', async () => {
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const execute = jest.fn().mockResolvedValue({
        result: {
          status: 'failed', providerKey: 'ms365', error: 'rate limited', transient: true,
          retryAt: new Date(now + 60_000).toISOString(),
        },
      })
      await handler(makeJob(), makeCtx(execute))
      expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ attempt: 2 }), { delayMs: 60_000 })
    } finally {
      clock.mockRestore()
    }
  })

  it('does NOT re-enqueue on permanent failure', async () => {
    const execute = jest.fn(async () => ({
      result: {
        status: 'failed' as const,
        messageId: 'm',
        channelLinkId: 'l',
        providerKey: 'p',
        error: 'invalid recipient',
        transient: false,
        requiresReauth: false,
      },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: 1 }), makeCtx(execute))
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('re-enqueues once with forceCredentialRefresh on a reauth (401) failure', async () => {
    const execute = jest.fn(async () => ({
      result: {
        status: 'failed' as const,
        messageId: 'm',
        channelLinkId: 'l',
        providerKey: 'gmail',
        error: '401 Unauthorized',
        transient: false,
        requiresReauth: true,
      },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: 1 }), makeCtx(execute))
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [payload] = enqueueMock.mock.calls[0]
    expect((payload as OutboundDeliveryPayload).forceCredentialRefresh).toBe(true)
    expect((payload as OutboundDeliveryPayload).attempt).toBe(2)
  })

  it('does NOT re-enqueue a reauth failure that already forced a refresh (no loop)', async () => {
    const execute = jest.fn(async () => ({
      result: {
        status: 'failed' as const,
        messageId: 'm',
        channelLinkId: 'l',
        providerKey: 'gmail',
        error: '401 Unauthorized',
        transient: false,
        requiresReauth: true,
      },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: 2, forceCredentialRefresh: true }), makeCtx(execute))
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('does NOT re-enqueue once MAX_ATTEMPTS reached, even for transient failure', async () => {
    const execute = jest.fn(async () => ({
      result: {
        status: 'failed' as const,
        messageId: 'm',
        channelLinkId: 'l',
        providerKey: 'p',
        error: 'timeout',
        transient: true,
      },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: OUTBOUND_DELIVERY_MAX_ATTEMPTS }), makeCtx(execute))
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('re-enqueues when commandBus.execute throws (infra blip) up to MAX_ATTEMPTS', async () => {
    const execute = jest.fn(async () => {
      throw new Error('DB connection lost')
    })
    await handler(makeJob({ attempt: 1 }), makeCtx(execute))
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [payload] = enqueueMock.mock.calls[0]
    expect((payload as OutboundDeliveryPayload).attempt).toBe(2)
  })

  it.each([
    [new EncryptionUnavailableError({ retryAfterSeconds: 120 }), 120_000],
    [new CredentialsEncryptionUnavailableError('test-tenant', 'no-dek'), 60_000],
  ])('delays an unavailable encryption key without consuming a delivery attempt', async (error, delayMs) => {
    const execute = jest.fn().mockRejectedValue(error)
    const job = makeJob({ attempt: OUTBOUND_DELIVERY_MAX_ATTEMPTS })
    const startedAt = Date.now()

    await handler(job, makeCtx(execute))

    expect(enqueueMock).toHaveBeenCalledWith(
      { ...job.payload, keyOutageRetryUntil: expect.any(Number) },
      { delayMs },
    )
    const [payload] = enqueueMock.mock.calls[0]
    const retry = payload as OutboundDeliveryPayload & { keyOutageRetryUntil: number }
    expect(retry.keyOutageRetryUntil).toBeGreaterThanOrEqual(startedAt + 3_600_000)
    expect(retry.keyOutageRetryUntil).toBeLessThanOrEqual(Date.now() + 3_600_000)

    enqueueMock.mockClear()
    await handler({ ...job, payload: retry }, makeCtx(execute))
    expect(enqueueMock).toHaveBeenCalledWith(retry, { delayMs })

    enqueueMock.mockClear()
    execute.mockResolvedValueOnce({ result: { status: 'delivered' } })
    await handler({ ...job, payload: retry }, makeCtx(execute))
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('surfaces an outage that has exhausted its retry window', async () => {
    const error = new EncryptionUnavailableError()
    const execute = jest.fn().mockRejectedValue(error)
    const job = makeJob()

    await expect(handler(
      { ...job, payload: { ...job.payload, keyOutageRetryUntil: Date.now() - 1 } },
      makeCtx(execute),
    )).rejects.toBe(error)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('re-throws when commandBus.execute throws and MAX_ATTEMPTS reached', async () => {
    const execute = jest.fn(async () => {
      throw new Error('DB connection lost permanently')
    })
    await expect(
      handler(makeJob({ attempt: OUTBOUND_DELIVERY_MAX_ATTEMPTS }), makeCtx(execute)),
    ).rejects.toThrow('DB connection lost permanently')
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('re-enqueues at the participants next attempt time, past the short-backoff limit', async () => {
    const nextAttemptAt = new Date(Date.now() + 300_000).toISOString()
    const execute = jest.fn(async () => ({
      result: {
        status: 'failed' as const,
        messageId: 'm',
        channelLinkId: 'l',
        providerKey: 'p',
        error: 'rate limited',
        transient: true,
        requiresReauth: false,
        participantDelivery: { nextAttemptAt },
      },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: OUTBOUND_DELIVERY_MAX_ATTEMPTS + 2 }), makeCtx(execute))

    const commandInput = (execute.mock.calls[0] as unknown as [string, { input: Record<string, unknown> }])[1].input
    expect(commandInput.transientRetryDelayMs).toBeUndefined()
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    const [payload, options] = enqueueMock.mock.calls[0] as unknown as [OutboundDeliveryPayload, { delayMs: number; coalesce?: unknown }]
    expect(payload.attempt).toBe(OUTBOUND_DELIVERY_MAX_ATTEMPTS + 3)
    expect(options.coalesce).toBeUndefined()
    expect(options.delayMs).toBeGreaterThan(295_000)
    expect(options.delayMs).toBeLessThanOrEqual(301_000)
  })

  it('passes its short backoff to the command while attempts remain', async () => {
    const execute = jest.fn(async () => ({
      result: { status: 'not_due' as const, messageId: 'm', channelLinkId: 'l' },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: 1 }), makeCtx(execute))

    const commandInput = (execute.mock.calls[0] as unknown as [string, { input: Record<string, unknown> }])[1].input
    expect(commandInput.transientRetryDelayMs).toEqual(expect.any(Number))
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('stops when no participant is left pending', async () => {
    const execute = jest.fn(async () => ({
      result: {
        status: 'failed' as const,
        messageId: 'm',
        channelLinkId: 'l',
        providerKey: 'p',
        error: 'timeout',
        transient: true,
        requiresReauth: false,
        participantDelivery: { nextAttemptAt: null },
      },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: 1 }), makeCtx(execute))
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('forces one credential refresh on a reauth failure even after the short-backoff attempts', async () => {
    const execute = jest.fn(async () => ({
      result: {
        status: 'failed' as const,
        messageId: 'm',
        channelLinkId: 'l',
        providerKey: 'p',
        error: 'requires_reauth',
        transient: false,
        requiresReauth: true,
        participantDelivery: { nextAttemptAt: new Date().toISOString() },
      },
      logEntry: null,
    }))
    await handler(makeJob({ attempt: OUTBOUND_DELIVERY_MAX_ATTEMPTS }), makeCtx(execute))
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect((enqueueMock.mock.calls[0] as unknown as [OutboundDeliveryPayload])[0].forceCredentialRefresh).toBe(true)
  })
})
