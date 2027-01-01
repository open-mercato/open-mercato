const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))
// Spec B § Phase B6 — channel-import-history worker tests.

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async () => ({})),
}))
jest.mock('../../lib/inbound-sources-fence', () => {
  const actual = jest.requireActual('../../lib/inbound-sources-fence')
  return {
    ...actual,
    readInboundSourcesStaleReason: jest.fn(async () => null),
    assertInboundSourcesVersion: jest.fn(async () => undefined),
    withInboundSourcesFence: jest.fn(async (_em: unknown, _channel: unknown, _version: unknown, work: () => Promise<unknown>) => {
      try {
        return { current: true, value: await work() }
      } catch (error) {
        if (actual.isInboundSourcesChangedError(error)) return { current: false, reason: error.reason }
        throw error
      }
    }),
  }
})
jest.mock('../../lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: jest.fn(async ({ credentials }) => ({ credentials })),
}))

import { createContainer } from 'awilix'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboundSourcesChangedError, assertInboundSourcesVersion, readInboundSourcesStaleReason, withInboundSourcesFence } from '../../lib/inbound-sources-fence'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { registerLoggerExtension } from '@open-mercato/shared/lib/logger'
import handler, { metadata } from '../channel-import-history'
import type { QueuedJob } from '@open-mercato/queue'
import type { ChannelImportHistoryJobPayload } from '../../commands/queue-import-history'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CHANNEL = '33333333-3333-4333-8333-333333333333'

function buildJob(overrides: Partial<ChannelImportHistoryJobPayload> = {}): QueuedJob<ChannelImportHistoryJobPayload> {
  return {
    id: 'job-1',
    createdAt: new Date().toISOString(),
    payload: {
      progressJobId: 'progress-1',
      channelId: CHANNEL,
      sinceDays: 30,
      contactEmails: undefined,
      maxMessages: 1000,
      scope: { tenantId: TENANT, organizationId: ORG },
      ...overrides,
    },
  } as QueuedJob<ChannelImportHistoryJobPayload>
}

function buildChannel() {
  return {
    id: CHANNEL,
    providerKey: 'imap',
    channelType: 'email',
    displayName: 'Mailbox',
    externalIdentifier: 'me@example.com',
    isActive: true,
    status: 'connected',
    userId: null,
    credentialsRef: null,
  }
}

function buildCtx(args: {
  importHistory?: jest.Mock
  isCancelled?: () => Promise<boolean>
  commandExecute?: jest.Mock
}) {
  const progressService = {
    startJob: jest.fn().mockResolvedValue(undefined),
    updateProgress: jest.fn().mockResolvedValue(undefined),
    completeJob: jest.fn().mockResolvedValue(undefined),
    failJob: jest.fn().mockResolvedValue(undefined),
    failJobGuarded: jest.fn().mockResolvedValue(undefined) as jest.Mock | undefined,
    markCancelled: jest.fn().mockResolvedValue(undefined),
    isCancellationRequested: jest.fn(args.isCancelled ?? (() => Promise.resolve(false))),
  }
  const commandBus = { execute: args.commandExecute ?? jest.fn().mockResolvedValue({ result: { status: 'created' } }) }
  const adapterRegistry = {
    get: () =>
      args.importHistory
        ? { providerKey: 'imap', importHistory: args.importHistory }
        : { providerKey: 'imap' },
  }
  const em: { fork: () => unknown; transactional: (work: (tx: unknown) => Promise<unknown>) => Promise<unknown> } = {
    fork: () => em,
    transactional: async (work) => work(em),
  }
  const ctx = {
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: 'communication-channels-import-history',
    resolve: ((name: string) => {
      if (name === 'em') return em
      if (name === 'progressService') return progressService
      if (name === 'commandBus') return commandBus
      if (name === 'channelAdapterRegistry') return adapterRegistry
      if (name === 'integrationCredentialsService') throw new Error('no creds')
      return null
    }) as <T>(name: string) => T,
  }
  return { ctx, progressService, commandBus }
}

afterEach(() => jest.clearAllMocks())

describe('channel-import-history worker metadata', () => {
  it('targets the import-history queue with concurrency 1', () => {
    expect(metadata.queue).toBe('communication-channels-import-history')
    expect(metadata.concurrency).toBe(1)
  })
})

describe('channel-import-history worker', () => {
  it('warns once and finishes a stale job when progress is disabled', async () => {
    const container = createContainer()
    const emit = jest.fn()
    const dispose = registerLoggerExtension({ emit })
    try {
      await handler(buildJob(), {
        jobId: 'job-1',
        attemptNumber: 1,
        queueName: metadata.queue,
        resolve: container.resolve.bind(container),
      })
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({
        level: 'warn',
        fields: expect.objectContaining({ channelId: CHANNEL, progressJobId: 'progress-1' }),
      }))
      expect(findOneWithDecryption).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  it('fails the progress job when the channel is missing', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(null)
    const { ctx, progressService } = buildCtx({})
    await handler(buildJob(), ctx as never)
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      expect.objectContaining({ errorMessage: 'Channel not found' }),
      expect.any(Object),
    )
  })

  it('fails the progress job when the channel is not connected', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), status: 'error' })
    const { ctx, progressService } = buildCtx({})
    await handler(buildJob(), ctx as never)
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      expect.objectContaining({ errorMessage: expect.stringContaining('not connected') }),
      expect.any(Object),
    )
  })

  it('fails the progress job when the adapter does not implement importHistory', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const { ctx, progressService } = buildCtx({}) // importHistory: undefined
    await handler(buildJob(), ctx as never)
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      expect.objectContaining({ errorMessage: expect.stringContaining('does not support history import') }),
      expect.any(Object),
    )
  })

  it('drains pages, dispatches ingest command per message, completes the job', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest
      .fn()
      .mockResolvedValueOnce({
        messages: [
          { externalMessageId: 'm1' },
          { externalMessageId: 'm2' },
        ],
        nextCursor: 'page2',
        hasMore: true,
        totalCandidates: 3,
      })
      .mockResolvedValueOnce({
        messages: [{ externalMessageId: 'm3' }],
        hasMore: false,
      })
    const { ctx, progressService, commandBus } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)

    expect(importHistory).toHaveBeenCalledTimes(2)
    expect(importHistory.mock.calls[0][0].conversationId).toBe('me@example.com')
    expect(importHistory.mock.calls[1][0].cursor).toBe('page2')
    expect(commandBus.execute).toHaveBeenCalledTimes(3)
    for (const [commandId, { ctx: ingestContext }] of commandBus.execute.mock.calls) {
      expect(commandId).toBe('communication_channels.message.ingest_inbound')
      expect(ingestContext.syncOrigin).toBe('communication_channels.import_history')
    }
    expect(progressService.completeJob).toHaveBeenCalledWith(
      'progress-1',
      expect.objectContaining({
        resultSummary: expect.objectContaining({ importedCount: 3, processedCount: 3, channelId: CHANNEL }),
      }),
      expect.any(Object),
    )
    expect(progressService.failJob).not.toHaveBeenCalled()
  })

  it('falls back to the channel id when the channel has no external identifier', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({
      ...buildChannel(),
      externalIdentifier: null,
    })
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [],
      hasMore: false,
    })
    const { ctx } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(importHistory.mock.calls[0][0].conversationId).toBe(CHANNEL)
  })

  it('passes the configured inbound sources and omits them for a default channel', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const configured = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false })
    await handler(buildJob(), buildCtx({ importHistory: configured }).ctx as never)
    expect(configured.mock.calls[0][0].inboundSources).toEqual(['Offers'])

    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const defaults = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false })
    await handler(buildJob(), buildCtx({ importHistory: defaults }).ctx as never)
    expect('inboundSources' in defaults.mock.calls[0][0]).toBe(false)
  })

  it('stops without ingesting the batch when the fence reports changed inbound sources', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-11-01T00:00:00.000Z') })
    ;(withInboundSourcesFence as jest.Mock).mockResolvedValueOnce({ current: false })
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }], nextCursor: 'p2', hasMore: true })
    const { ctx, progressService, commandBus } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(withInboundSourcesFence).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: CHANNEL }), new Date('2026-11-01T00:00:00.000Z').getTime(), expect.any(Function))
    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      expect.objectContaining({ errorMessage: expect.stringContaining('inbound sources changed') }),
      expect.any(Object),
    )
  })

  it('passes the starting version to every ingest and stops the job when an ingest reports the sources changed', async () => {
    const version = new Date('2026-11-01T00:00:00.000Z')
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'], inboundSourcesUpdatedAt: version })
    const commandExecute = jest.fn(async (_id: string, args: { input: { message: { externalMessageId: string } } }) => {
      if (args.input.message.externalMessageId === 'm2') throw new InboundSourcesChangedError('changed')
      return {}
    })
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [{ externalMessageId: 'm1' }, { externalMessageId: 'm2' }, { externalMessageId: 'm3' }],
      nextCursor: 'p2',
      hasMore: true,
    })
    const { ctx, progressService } = buildCtx({ importHistory, commandExecute })
    await handler(buildJob(), ctx as never)
    expect(commandExecute.mock.calls.map((call) => call[1].input.message.externalMessageId)).toEqual(['m1', 'm2'])
    expect(commandExecute.mock.calls.every((call) => (call[1].input as { expectedInboundSourcesVersion?: number }).expectedInboundSourcesVersion === version.getTime())).toBe(true)
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      expect.objectContaining({ errorMessage: expect.stringContaining('inbound sources changed') }),
      expect.any(Object),
    )
  })

  it('counts only created messages as imported when a partial import stops, skipping duplicates and permanent failures', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const commandExecute = jest.fn(async (_id: string, args: { input: { message: { externalMessageId: string } } }) => {
      const externalMessageId = args.input.message.externalMessageId
      if (externalMessageId === 'm1') return { result: { status: 'created', messageId: 'msg-1' } }
      if (externalMessageId === 'm2') return { result: { status: 'duplicate' } }
      if (externalMessageId === 'm3') throw new Error('malformed MIME body')
      throw new InboundSourcesChangedError('changed')
    })
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [{ externalMessageId: 'm1' }, { externalMessageId: 'm2' }, { externalMessageId: 'm3' }, { externalMessageId: 'm4' }],
      nextCursor: 'p2',
      hasMore: true,
    })
    const { ctx, progressService } = buildCtx({ importHistory, commandExecute })
    await handler(buildJob(), ctx as never)
    expect(commandExecute).toHaveBeenCalledTimes(4)
    expect(progressService.updateProgress).toHaveBeenLastCalledWith(
      'progress-1',
      expect.objectContaining({ processedCount: 3 }),
      expect.any(Object),
    )
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      {
        errorMessage:
          'History import stopped because the channel inbound sources changed. Messages imported before the stop: 1. Start it again to import from the new sources.',
      },
      expect.any(Object),
    )
  })

  it('counts only created messages in the generic failure stored after a transient error', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const commandExecute = jest.fn(async (_id: string, args: { input: { message: { externalMessageId: string } } }) => {
      const externalMessageId = args.input.message.externalMessageId
      if (externalMessageId === 'm1') return { result: { status: 'duplicate' } }
      if (externalMessageId === 'm2') return { result: { status: 'created', messageId: 'msg-2' } }
      throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET', transient: true })
    })
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [{ externalMessageId: 'm1' }, { externalMessageId: 'm2' }, { externalMessageId: 'm3' }],
      hasMore: false,
    })
    const { ctx, progressService } = buildCtx({ importHistory, commandExecute })
    ;(progressService.failJobGuarded as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('lock timeout'), { code: '55P03' }))
    await expect(handler(buildJob(), ctx as never)).rejects.toThrow('connection reset')
    expect((progressService.failJob as jest.Mock).mock.calls[0][1]).toEqual({
      errorMessage: 'History import failed. Messages imported before the failure: 1.',
    })
  })

  it('reports only created messages as imported in the completed summary', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const commandExecute = jest.fn(async (_id: string, args: { input: { message: { externalMessageId: string } } }) =>
      args.input.message.externalMessageId === 'm1' ? { result: { status: 'duplicate' } } : { result: { status: 'created' } },
    )
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }, { externalMessageId: 'm2' }], hasMore: false })
    const { ctx, progressService } = buildCtx({ importHistory, commandExecute })
    await handler(buildJob(), ctx as never)
    expect(progressService.completeJob).toHaveBeenCalledWith(
      'progress-1',
      { resultSummary: { importedCount: 1, processedCount: 2, channelId: CHANNEL } },
      expect.any(Object),
    )
  })

  it('fails the job naming the sources the adapter skipped as unreadable, after importing the rest, under the source check', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers', 'Invoices'] })
    const importHistory = jest
      .fn()
      .mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }], nextCursor: 'p2', hasMore: true })
      .mockResolvedValueOnce({ messages: [{ externalMessageId: 'm2' }], hasMore: false, sourceIssues: [{ source: 'Offers', code: 'unavailable' }] })
    const { ctx, progressService, commandBus } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(commandBus.execute).toHaveBeenCalledTimes(2)
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.failJob).not.toHaveBeenCalled()
    expect(progressService.failJobGuarded).toHaveBeenCalledWith(
      'progress-1',
      {
        errorMessage:
          'History import finished, but these sources could not be read and were skipped: Offers. Messages imported: 2. Start it again once the sources are available.',
      },
      expect.any(Object),
      expect.any(Function),
    )
  })

  it('ends with the stop message when the sources change during a last provider call that returns no messages', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    ;(readInboundSourcesStaleReason as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce('changed')
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false })
    const { ctx, progressService } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      {
        errorMessage:
          'History import stopped because the channel inbound sources changed. Messages imported before the stop: 0. Start it again to import from the new sources.',
      },
      expect.any(Object),
    )
  })

  it('stores no source names when the sources change during a last provider call that reports unreadable sources', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    ;(readInboundSourcesStaleReason as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce('changed')
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false, sourceIssues: [{ source: 'Offers', code: 'not_found' }] })
    const { ctx, progressService } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(progressService.failJobGuarded).not.toHaveBeenCalled()
    expect(progressService.completeJob).not.toHaveBeenCalled()
    const stored = (progressService.failJob as jest.Mock).mock.calls.map((call) => (call[1] as { errorMessage: string }).errorMessage)
    expect(stored).toEqual([
      'History import stopped because the channel inbound sources changed. Messages imported before the stop: 0. Start it again to import from the new sources.',
    ])
  })

  it('stores the stop message instead of source names when a save commits between the final check and the failure write', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false, sourceIssues: [{ source: 'Offers', code: 'not_found' }] })
    const { ctx, progressService } = buildCtx({ importHistory })
    ;(progressService.failJobGuarded as jest.Mock).mockRejectedValueOnce(new InboundSourcesChangedError('changed'))
    await handler(buildJob(), ctx as never)
    const stored = (progressService.failJob as jest.Mock).mock.calls.map((call) => (call[1] as { errorMessage: string }).errorMessage)
    expect(stored).toHaveLength(1)
    expect(stored[0]).toContain('inbound sources changed')
    expect(stored[0]).not.toContain('Offers')
  })

  it('stores the unreadable-sources outcome without source names when a legacy progress service cannot guard the write', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false, sourceIssues: [{ source: 'Offers', code: 'not_found' }] })
    const { ctx, progressService } = buildCtx({ importHistory })
    delete progressService.failJobGuarded
    await handler(buildJob(), ctx as never)
    expect((progressService.failJob as jest.Mock).mock.calls.map((call) => call[1])).toEqual([
      {
        errorMessage:
          'History import finished, but some sources could not be read and were skipped. Messages imported: 0. Start it again once the sources are available.',
      },
    ])
  })

  it('checks the starting version of the channel in the guarded unreadable-sources write', async () => {
    const version = new Date('2026-11-01T00:00:00.000Z')
    const channel = { ...buildChannel(), inboundSources: ['Offers'], inboundSourcesUpdatedAt: version }
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(channel)
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false, sourceIssues: [{ source: 'Offers', code: 'not_found' }] })
    const { ctx, progressService } = buildCtx({ importHistory })
    const transaction = { marker: 'transaction' }
    ;(progressService.failJobGuarded as jest.Mock).mockImplementationOnce(
      async (_id: string, _input: unknown, _ctx: unknown, transactionGuard: (trx: unknown) => Promise<void>) => {
        await transactionGuard(transaction)
      },
    )
    await handler(buildJob(), ctx as never)
    expect(assertInboundSourcesVersion).toHaveBeenCalledWith(transaction, channel, version.getTime())
    expect(progressService.failJob).not.toHaveBeenCalled()
  })

  it('reads no further page from the old sources once the setting moved', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    ;(readInboundSourcesStaleReason as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce('changed')
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }], nextCursor: 'p2', hasMore: true })
    const { ctx, progressService } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      expect.objectContaining({ errorMessage: expect.stringContaining('inbound sources changed') }),
      expect.any(Object),
    )
  })

  it('stores only the stop message when reading a removed source fails after the setting moved', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockRejectedValueOnce(new Error('Mailbox "Offers" does not exist'))
    const { ctx, progressService } = buildCtx({ importHistory })
    ;(progressService.failJobGuarded as jest.Mock).mockRejectedValueOnce(new InboundSourcesChangedError('changed'))
    await expect(handler(buildJob(), ctx as never)).resolves.toBeUndefined()
    expect(progressService.failJobGuarded).toHaveBeenCalledWith('progress-1', expect.objectContaining({ errorMessage: expect.stringContaining('Offers') }), expect.any(Object), expect.any(Function))
    const calls = (progressService.failJob as jest.Mock).mock.calls
    expect(calls).toHaveLength(1)
    const stored = calls[0][1] as { errorMessage: string; errorStack?: string }
    expect(stored.errorMessage).toContain('inbound sources changed')
    expect(stored.errorMessage).not.toContain('Offers')
    expect(stored.errorStack).toBeUndefined()
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [reported, options] = mockReportError.mock.calls[0] as [Error, { code: string }]
    expect(options.code).toBe('communication_channels.import_history_failed_after_sources_change')
    expect(reported.message).not.toContain('Offers')
  })

  it('does not overwrite a stored error when marking the job failed breaks after its check passed', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockRejectedValueOnce(new Error('imap connection reset'))
    const { ctx, progressService } = buildCtx({ importHistory })
    ;(progressService.failJobGuarded as jest.Mock).mockImplementationOnce(async (_id: string, _input: unknown, _ctx: unknown, transactionGuard: (trx: unknown) => Promise<void>) => {
      await transactionGuard({})
      throw new Error('event bus down')
    })
    ;(progressService as unknown as { getJob: jest.Mock }).getJob = jest.fn(async () => ({ status: 'failed' }))
    await expect(handler(buildJob(), ctx as never)).rejects.toThrow('imap connection reset')
    expect(progressService.failJobGuarded).toHaveBeenCalledTimes(1)
    expect(progressService.failJob).not.toHaveBeenCalled()
  })

  it('stores a generic failure when the failure write breaks after its check and the job is still running', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockRejectedValueOnce(new Error('imap connection reset'))
    const { ctx, progressService } = buildCtx({ importHistory })
    ;(progressService.failJobGuarded as jest.Mock).mockImplementationOnce(async (_id: string, _input: unknown, _ctx: unknown, transactionGuard: (trx: unknown) => Promise<void>) => {
      await transactionGuard({})
      throw new Error('terminating connection due to administrator command')
    })
    ;(progressService as unknown as { getJob: jest.Mock }).getJob = jest.fn(async () => ({ status: 'running' }))
    await expect(handler(buildJob(), ctx as never)).rejects.toThrow('imap connection reset')
    expect(progressService.failJob).toHaveBeenCalledTimes(1)
    expect((progressService.failJob as jest.Mock).mock.calls[0][1]).toEqual({ errorMessage: 'History import failed. Messages imported before the failure: 0.' })
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'terminating connection due to administrator command' }),
      expect.objectContaining({ code: 'communication_channels.import_history_fail_write_failed' }),
    )
  })

  it('reports a failed source check before storing the unreadable-sources outcome', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false, sourceIssues: [{ source: 'Offers', code: 'unavailable' }] })
    const { ctx, progressService } = buildCtx({ importHistory })
    ;(progressService.failJobGuarded as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('lock timeout'), { code: '55P03' }))
    await handler(buildJob(), ctx as never)
    expect(progressService.failJob).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'lock timeout' }),
      expect.objectContaining({ code: 'communication_channels.import_history_guard_check_failed' }),
    )
  })

  it('stores a generic failure without provider text when the check before the error cannot run', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockRejectedValueOnce(new Error('Mailbox "Offers" does not exist'))
    const { ctx, progressService } = buildCtx({ importHistory })
    ;(progressService.failJobGuarded as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('lock timeout'), { code: '55P03' }))
    await expect(handler(buildJob(), ctx as never)).rejects.toThrow('Mailbox "Offers" does not exist')
    const stored = (progressService.failJob as jest.Mock).mock.calls[0][1] as { errorMessage: string; errorStack?: string }
    expect(stored.errorMessage).toBe('History import failed. Messages imported before the failure: 0.')
    expect(stored.errorStack).toBeUndefined()
  })

  it('words the stop message in the locale of the operator who queued the import', async () => {
    ;(loadDictionary as jest.Mock).mockImplementation(async (locale: string) =>
      locale === 'pl'
        ? { 'communication_channels.importHistory.stopped.channelRemoved': 'Import zatrzymany po {count} wiadomościach: kanał usunięto.' }
        : {},
    )
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    ;(withInboundSourcesFence as jest.Mock).mockResolvedValueOnce({ current: false, reason: 'missing' })
    const polish = buildCtx({ importHistory: jest.fn().mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }], hasMore: false }) })
    await handler(buildJob({ locale: 'pl' }), polish.ctx as never)
    expect(loadDictionary).toHaveBeenLastCalledWith('pl')
    expect(polish.progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      { errorMessage: 'Import zatrzymany po 0 wiadomościach: kanał usunięto.' },
      expect.any(Object),
    )

    ;(withInboundSourcesFence as jest.Mock).mockResolvedValueOnce({ current: false, reason: 'changed' })
    const unknown = buildCtx({ importHistory: jest.fn().mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }], hasMore: false }) })
    await handler(buildJob({ locale: 'xx-unknown' }), unknown.ctx as never)
    expect(loadDictionary).toHaveBeenLastCalledWith('en')
    expect(unknown.progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      {
        errorMessage:
          'History import stopped because the channel inbound sources changed. Messages imported before the stop: 0. Start it again to import from the new sources.',
      },
      expect.any(Object),
    )
    ;(loadDictionary as jest.Mock).mockImplementation(async () => ({}))
  })

  it('uses totalCandidates from the first page as ProgressJob.totalCount', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [],
      hasMore: false,
      totalCandidates: 17,
    })
    const { ctx, progressService } = buildCtx({ importHistory })
    await handler(buildJob({ maxMessages: 1000 }), ctx as never)
    const totalUpdates = (progressService.updateProgress as jest.Mock).mock.calls.filter(
      ([, input]: any[]) => input?.totalCount === 17,
    )
    expect(totalUpdates.length).toBeGreaterThan(0)
  })

  it('honors the maxMessages cap mid-page', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValue({
      messages: Array.from({ length: 10 }, (_v, i) => ({ externalMessageId: `m${i}` })),
      hasMore: true,
      nextCursor: 'never-used',
    })
    const { ctx, progressService, commandBus } = buildCtx({ importHistory })
    await handler(buildJob({ maxMessages: 4 }), ctx as never)
    expect(commandBus.execute).toHaveBeenCalledTimes(4) // cap respected
    expect(progressService.completeJob).toHaveBeenCalled()
  })

  it('marks the job cancelled when cancellation is requested', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn()
    const { ctx, progressService } = buildCtx({
      importHistory,
      isCancelled: () => Promise.resolve(true),
    })
    await handler(buildJob(), ctx as never)
    expect(progressService.markCancelled).toHaveBeenCalledWith('progress-1', expect.any(Object))
    expect(importHistory).not.toHaveBeenCalled()
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('records failJob and rethrows when adapter throws an unexpected error', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockRejectedValue(new Error('imap connection reset'))
    const { ctx, progressService } = buildCtx({ importHistory })
    await expect(handler(buildJob(), ctx as never)).rejects.toThrow('imap connection reset')
    expect(progressService.failJobGuarded).toHaveBeenCalledWith(
      'progress-1',
      expect.objectContaining({ errorMessage: expect.stringContaining('imap connection reset') }),
      expect.any(Object),
      expect.any(Function),
    )
    expect(progressService.failJob).not.toHaveBeenCalled()
  })

  it('stores a generic failure without provider text when a legacy progress service cannot guard the write', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockRejectedValueOnce(new Error('Mailbox "Offers" does not exist'))
    const { ctx, progressService } = buildCtx({ importHistory })
    const legacyFailJob = jest.fn(async (_id: string, _input: unknown, _ctx: unknown) => undefined)
    progressService.failJob = legacyFailJob
    delete progressService.failJobGuarded
    await expect(handler(buildJob(), ctx as never)).rejects.toThrow('Mailbox "Offers" does not exist')
    expect(legacyFailJob).toHaveBeenCalledTimes(1)
    const stored = legacyFailJob.mock.calls[0][1] as { errorMessage: string; errorStack?: string }
    expect(stored.errorMessage).toBe('History import failed. Messages imported before the failure: 0.')
    expect(stored.errorMessage).not.toContain('Offers')
    expect(stored.errorStack).toBeUndefined()
  })

  it('counts adapter failedMessages toward processedCount and does not falsely abort across failed-only pages (#14650)', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    let pageIndex = 0
    const importHistory = jest.fn(async () => {
      pageIndex += 1
      if (pageIndex <= 11) {
        return {
          messages: [],
          failedMessages: [
            {
              externalMessageId: `imap:${pageIndex}@alice@example.com`,
              externalUid: String(pageIndex),
              errorClass: 'MimeParseError',
              errorMessage: 'MIME parser failed',
            },
          ],
          nextCursor: `p-${pageIndex}`,
          hasMore: true,
          totalCandidates: 12,
        }
      }
      return {
        messages: [{ externalMessageId: 'good-12@example.com' }],
        hasMore: false,
        totalCandidates: 12,
      }
    })
    const { ctx, progressService, commandBus } = buildCtx({ importHistory })
    await handler(buildJob({ maxMessages: 20 }), ctx as never)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
    expect(progressService.failJob).not.toHaveBeenCalled()
    expect(progressService.completeJob).toHaveBeenCalledWith(
      'progress-1',
      { resultSummary: { importedCount: 1, processedCount: 12, channelId: CHANNEL } },
      expect.any(Object),
    )
  })

  it('stops cleanly when inbound sources change during a failedMessages-only page (#14650)', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue({ ...buildChannel(), inboundSources: ['Offers'] })
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [],
      failedMessages: [
        {
          externalMessageId: 'imap:1@alice@example.com',
          errorClass: 'MimeParseError',
          errorMessage: 'MIME parser failed',
        },
      ],
      hasMore: false,
    })
    const { withInboundSourcesFence } = jest.requireMock('../../lib/inbound-sources-fence') as {
      withInboundSourcesFence: jest.Mock
    }
    withInboundSourcesFence.mockResolvedValueOnce({ current: false, reason: 'changed' })
    const { ctx, progressService } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      {
        errorMessage:
          'History import stopped because the channel inbound sources changed. Messages imported before the stop: 0. Start it again to import from the new sources.',
      },
      expect.any(Object),
    )
  })

  it('ingests valid page.messages before counting failedMessages so failed items never starve valid mail at maxMessages (#14650)', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [
        { externalMessageId: 'good-1@example.com' },
        { externalMessageId: 'good-2@example.com' },
        { externalMessageId: 'good-3@example.com' },
      ],
      failedMessages: [
        { externalMessageId: 'bad-1@example.com', externalUid: '1', errorClass: 'MimeParseError', errorMessage: 'failed' },
        { externalMessageId: 'bad-2@example.com', externalUid: '2', errorClass: 'MimeParseError', errorMessage: 'failed' },
        { externalMessageId: 'bad-3@example.com', externalUid: '3', errorClass: 'MimeParseError', errorMessage: 'failed' },
      ],
      hasMore: false,
      totalCandidates: 6,
    })
    const { ctx, progressService, commandBus } = buildCtx({ importHistory })
    await handler(buildJob({ maxMessages: 3 }), ctx as never)
    expect(commandBus.execute).toHaveBeenCalledTimes(3)
    expect(commandBus.execute.mock.calls.map((call) => call[1].input.message.externalMessageId)).toEqual([
      'good-1@example.com',
      'good-2@example.com',
      'good-3@example.com',
    ])
    expect(progressService.completeJob).toHaveBeenCalledWith(
      'progress-1',
      { resultSummary: { importedCount: 3, processedCount: 3, channelId: CHANNEL } },
      expect.any(Object),
    )
  })

  it('fails the history import without calling adapter.importHistory when the personal channel owner is deactivated (#13938)', async () => {
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return null
      return { ...buildChannel(), userId: 'user-deactivated' }
    })
    const importHistory = jest.fn()
    const { ctx, progressService } = buildCtx({ importHistory })

    await handler(buildJob(), ctx as never)

    expect(importHistory).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledTimes(1)
  })
})
