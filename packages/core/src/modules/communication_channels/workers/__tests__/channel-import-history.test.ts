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
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboundSourcesChangedError, assertInboundSourcesVersion, readInboundSourcesStaleReason, withInboundSourcesFence } from '../../lib/inbound-sources-fence'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { registerLoggerExtension } from '@open-mercato/shared/lib/logger'
import handler, { metadata } from '../channel-import-history'
import type { QueuedJob } from '@open-mercato/queue'
import { buildImportResumeKey, type ChannelImportHistoryJobPayload } from '../../commands/queue-import-history'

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

type StoredProgressJob = {
  id: string
  tenantId: string
  organizationId: string
  jobType: string
  parentJobId: string | null
  status: string
  heartbeatAt: Date | null
  startedAt?: Date | null
  errorMessage?: string | null
  meta: Record<string, unknown> | null
}

function matchesFilter(job: StoredProgressJob, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = (job as unknown as Record<string, unknown>)[key]
    if (key === 'meta') {
      return Object.entries(expected as Record<string, unknown>).every(([metaKey, value]) => job.meta?.[metaKey] === value)
    }
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      const operators = expected as Record<string, unknown>
      if ('$ne' in operators) return actual !== operators.$ne
      if ('$gte' in operators) return actual instanceof Date && actual >= (operators.$gte as Date)
      return false
    }
    return actual === expected
  })
}

/**
 * In-memory `progress_jobs` behind the advisory-lock helper: `execute` answers
 * the lock query, `findOne` / `nativeUpdate` read and write the stored jobs.
 */
function buildClaimStore(args: { ownJob?: Partial<StoredProgressJob>; others?: Array<Partial<StoredProgressJob>>; locked?: boolean } = {}) {
  const base = { tenantId: TENANT, organizationId: ORG, jobType: 'communication_channels.channel.import_history', parentJobId: null, heartbeatAt: null, meta: { channelId: CHANNEL } }
  const jobs: StoredProgressJob[] = [
    { ...base, id: 'progress-1', status: 'pending', ...args.ownJob } as StoredProgressJob,
    ...(args.others ?? []).map((other, index) => ({ ...base, id: `other-${index}`, status: 'running', ...other }) as StoredProgressJob),
  ]
  const lockKeys: unknown[] = []
  const em: Record<string, unknown> = {}
  Object.assign(em, {
    fork: () => em,
    transactional: async (work: (tx: unknown) => Promise<unknown>) => work(em),
    execute: async (sql: string, params: unknown[]) => {
      lockKeys.push(params[0])
      return sql.includes('pg_try_advisory_xact_lock') ? [{ locked: args.locked ?? true }] : []
    },
    findOne: async (_entity: unknown, filter: Record<string, unknown>) => {
      const found = jobs.find((job) => matchesFilter(job, filter))
      return found ? { ...found } : null
    },
    nativeUpdate: async (_entity: unknown, filter: Record<string, unknown>, data: Record<string, unknown>) => {
      const targets = jobs.filter((job) => matchesFilter(job, filter))
      for (const job of targets) Object.assign(job, data)
      return targets.length
    },
  })
  return { em, jobs, own: jobs[0], lockKeys }
}

function buildCtx(args: {
  importHistory?: jest.Mock
  isCancelled?: () => Promise<boolean>
  commandExecute?: jest.Mock
  startedJob?: { meta?: Record<string, unknown> | null }
  ownJob?: Partial<StoredProgressJob>
  others?: Array<Partial<StoredProgressJob>>
}) {
  const store = buildClaimStore({
    ownJob: { ...args.ownJob, ...(args.startedJob?.meta !== undefined ? { meta: args.startedJob.meta } : {}) },
    others: args.others,
  })
  const progressService = {
    getJob: jest.fn().mockResolvedValue(null),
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
  const ctx = {
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: 'communication-channels-import-history',
    resolve: ((name: string) => {
      if (name === 'em') return store.em
      if (name === 'progressService') return progressService
      if (name === 'commandBus') return commandBus
      if (name === 'channelAdapterRegistry') return adapterRegistry
      if (name === 'integrationCredentialsService') throw new Error('no creds')
      return null
    }) as <T>(name: string) => T,
  }
  return { ctx, progressService, commandBus, store }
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
})

describe('channel-import-history worker: lock, resume, heartbeat, throttling (#12271)', () => {
  const resumeKey = buildImportResumeKey({ sinceDays: 30, maxMessages: 1000, contactEmails: undefined, inboundSourcesVersion: null })

  function storedResume(progressService: { updateProgress: jest.Mock }) {
    return progressService.updateProgress.mock.calls
      .map((call) => (call[1] as { meta?: Record<string, unknown> }).meta)
      .filter((meta): meta is Record<string, unknown> => meta !== undefined)
      .map((meta) => meta.__importResume as { cursor: string; processedCount: number; importedCount: number } | null)
  }

  const fresh = () => new Date()
  const stale = () => new Date(Date.now() - 120_000)
  const sweptMessage = 'Job stale: no heartbeat for 60 seconds'

  it('claims the channel under the advisory transaction lock and marks the job running', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }], hasMore: false })
    const { ctx, store } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(store.lockKeys.length).toBeGreaterThan(0)
    expect(new Set(store.lockKeys)).toEqual(new Set([`communication_channels_import_history:${CHANNEL}`]))
    expect(store.own.status).toBe('running')
    expect(store.own.heartbeatAt).toBeInstanceOf(Date)
    expect(importHistory).toHaveBeenCalledTimes(1)
  })

  it('takes over from an import of the channel whose heartbeat went stale', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false })
    const { ctx, progressService } = buildCtx({ importHistory, others: [{ status: 'running', heartbeatAt: stale() }] })
    await handler(buildJob(), ctx as never)
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(progressService.completeJob).toHaveBeenCalled()
  })

  it('fails a pending job with a localized message when another import of the channel has a fresh heartbeat', async () => {
    const importHistory = jest.fn()
    const { ctx, progressService, store } = buildCtx({ importHistory, others: [{ status: 'running', heartbeatAt: fresh() }] })
    await handler(buildJob(), ctx as never)
    expect(importHistory).not.toHaveBeenCalled()
    expect(store.own.status).toBe('pending')
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      { errorMessage: 'Another history import of this channel is already running. Start this one again after it finishes.' },
      expect.any(Object),
    )
  })

  it('ignores other import jobs of other channels', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false })
    const { ctx } = buildCtx({
      importHistory,
      others: [{ status: 'running', heartbeatAt: fresh(), meta: { channelId: '99999999-9999-4999-8999-999999999999' } }],
    })
    await handler(buildJob(), ctx as never)
    expect(importHistory).toHaveBeenCalledTimes(1)
  })

  it('leaves a live running job alone when it is delivered again', async () => {
    const importHistory = jest.fn()
    const { ctx, progressService } = buildCtx({ importHistory, ownJob: { status: 'running', heartbeatAt: fresh() } })
    await handler(buildJob(), ctx as never)
    expect(importHistory).not.toHaveBeenCalled()
    expect(progressService.failJob).not.toHaveBeenCalled()
    expect(progressService.updateProgress).not.toHaveBeenCalled()
  })

  it('does not run a job that was cancelled or completed before it was picked up', async () => {
    for (const status of ['cancelled', 'completed']) {
      const importHistory = jest.fn()
      const { ctx, progressService } = buildCtx({ importHistory, ownJob: { status } })
      await handler(buildJob(), ctx as never)
      expect(importHistory).not.toHaveBeenCalled()
      expect(progressService.failJob).not.toHaveBeenCalled()
    }
  })

  it('stops without reviving its swept job once another import claimed the channel', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    let store: ReturnType<typeof buildCtx>['store'] | null = null
    const importHistory = jest
      .fn()
      .mockImplementationOnce(async () => {
        // While this page is read, the stale sweep fails this job and another
        // import of the channel claims it.
        Object.assign(store!.own, { status: 'failed', errorMessage: sweptMessage })
        store!.jobs.push({ ...store!.own, id: 'other-import', status: 'running', heartbeatAt: new Date(), errorMessage: null })
        return { messages: [{ externalMessageId: 'm1' }], nextCursor: 'page2', hasMore: true }
      })
    const built = buildCtx({ importHistory })
    store = built.store
    await expect(handler(buildJob(), built.ctx as never)).resolves.toBeUndefined()
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(store.own.status).toBe('failed')
    expect(store.own.errorMessage).toBe(sweptMessage)
    // No progress write after the claim was lost: that write would revive the job.
    expect(built.progressService.updateProgress).toHaveBeenCalledTimes(1)
    expect(built.progressService.updateProgress).toHaveBeenCalledWith('progress-1', {}, expect.any(Object))
    expect(built.progressService.completeJob).not.toHaveBeenCalled()
  })

  it('revives its own swept job when no other import claimed the channel', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    let store: ReturnType<typeof buildCtx>['store'] | null = null
    const importHistory = jest
      .fn()
      .mockImplementationOnce(async () => {
        Object.assign(store!.own, { status: 'failed', errorMessage: sweptMessage })
        return { messages: [{ externalMessageId: 'm1' }], nextCursor: 'page2', hasMore: true }
      })
      .mockResolvedValueOnce({ messages: [{ externalMessageId: 'm2' }], hasMore: false })
    const built = buildCtx({ importHistory })
    store = built.store
    await handler(buildJob(), built.ctx as never)
    expect(importHistory).toHaveBeenCalledTimes(2)
    expect(store.own.status).toBe('running')
    expect(store.own.errorMessage).toBeNull()
    expect(built.progressService.completeJob).toHaveBeenCalled()
  })

  it('does not revive its job after a failure the stale sweep did not write', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    let store: ReturnType<typeof buildCtx>['store'] | null = null
    const importHistory = jest.fn().mockImplementationOnce(async () => {
      Object.assign(store!.own, { status: 'failed', errorMessage: 'Failed by an operator' })
      return { messages: [], nextCursor: 'page2', hasMore: true }
    })
    const built = buildCtx({ importHistory })
    store = built.store
    await handler(buildJob(), built.ctx as never)
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(store.own.errorMessage).toBe('Failed by an operator')
  })

  it('stores the next cursor and counts after every page and clears them after the last one', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest
      .fn()
      .mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }, { externalMessageId: 'm2' }], nextCursor: 'page2', hasMore: true })
      .mockResolvedValueOnce({ messages: [{ externalMessageId: 'm3' }], hasMore: false })
    const { ctx, progressService } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(storedResume(progressService)).toEqual([
      { v: 1, key: resumeKey, cursor: 'page2', processedCount: 2, importedCount: 2 },
      null,
    ])
  })

  it('resumes a retried job from its stored cursor and counts', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [{ externalMessageId: 'm9' }], hasMore: false })
    const { ctx, progressService } = buildCtx({
      importHistory,
      startedJob: { meta: { channelId: CHANNEL, __importResume: { v: 1, key: resumeKey, cursor: 'page5', processedCount: 40, importedCount: 38 } } },
    })
    await handler(buildJob(), ctx as never)
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(importHistory.mock.calls[0][0].cursor).toBe('page5')
    expect(progressService.completeJob).toHaveBeenCalledWith(
      'progress-1',
      { resultSummary: { importedCount: 39, processedCount: 41, channelId: CHANNEL } },
      expect.any(Object),
    )
  })

  it('starts from the first page when the stored cursor belongs to other settings', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValueOnce({ messages: [], hasMore: false })
    const otherKey = buildImportResumeKey({ sinceDays: 90, maxMessages: 1000, inboundSourcesVersion: null })
    const { ctx } = buildCtx({
      importHistory,
      startedJob: { meta: { channelId: CHANNEL, __importResume: { v: 1, key: otherKey, cursor: 'page5', processedCount: 40, importedCount: 38 } } },
    })
    await handler(buildJob(), ctx as never)
    expect(importHistory.mock.calls[0][0].cursor).toBeUndefined()
  })

  it('refreshes the heartbeat while ingesting a long page', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    let now = Date.UTC(2026, 11, 1)
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => {
      now += 6_000
      return now
    })
    try {
      const importHistory = jest.fn().mockResolvedValueOnce({
        messages: [{ externalMessageId: 'm1' }, { externalMessageId: 'm2' }, { externalMessageId: 'm3' }],
        hasMore: false,
      })
      const { ctx, store } = buildCtx({ importHistory })
      await handler(buildJob(), ctx as never)
      // The start claim, a check before the page, one refresh per message and
      // a check before the progress write: each one a short lock transaction.
      expect(store.lockKeys).toHaveLength(6)
      expect(store.own.status).toBe('running')
    } finally {
      clock.mockRestore()
    }
  })

  it('waits out a rate-limited page with heartbeats, then continues from the cursor the page returned', async () => {
    jest.useFakeTimers()
    try {
      ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
      const importHistory = jest
        .fn()
        .mockResolvedValueOnce({
          messages: [{ externalMessageId: 'm1' }],
          nextCursor: 'page1-rest',
          hasMore: true,
          throttled: { kind: 'rate_limit', retryAfterMs: 12_000 },
        })
        .mockResolvedValueOnce({ messages: [{ externalMessageId: 'm2' }], hasMore: false })
      const { ctx, progressService, commandBus, store } = buildCtx({ importHistory })
      const run = handler(buildJob(), ctx as never)
      await jest.advanceTimersByTimeAsync(12_000)
      await run
      expect(importHistory.mock.calls[1][0].cursor).toBe('page1-rest')
      // Two heartbeats during the 12 s wait, on top of the per-page checks.
      expect(store.lockKeys.length).toBeGreaterThanOrEqual(7)
      expect(commandBus.execute).toHaveBeenCalledTimes(2)
      expect(progressService.completeJob).toHaveBeenCalled()
      expect(progressService.failJob).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('does not treat a throttled page that hands back the same cursor as a stuck adapter', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest
      .fn()
      .mockResolvedValueOnce({ messages: [{ externalMessageId: 'm1' }], nextCursor: 'page2', hasMore: true })
      .mockResolvedValueOnce({ messages: [], nextCursor: 'page2', hasMore: true, throttled: { kind: 'rate_limit', retryAfterMs: 0 } })
      .mockResolvedValueOnce({ messages: [{ externalMessageId: 'm2' }], hasMore: false })
    const { ctx, progressService } = buildCtx({ importHistory })
    await handler(buildJob(), ctx as never)
    expect(importHistory.mock.calls.map((call) => call[0].cursor)).toEqual([undefined, 'page2', 'page2'])
    expect(progressService.completeJob).toHaveBeenCalled()
  })

  it('stops resumably on a daily quota, keeping the cursor and not rethrowing', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [{ externalMessageId: 'm1' }],
      nextCursor: 'page1-rest',
      hasMore: true,
      throttled: { kind: 'daily_limit' },
    })
    const { ctx, progressService } = buildCtx({ importHistory })
    await expect(handler(buildJob(), ctx as never)).resolves.toBeUndefined()
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(storedResume(progressService)).toEqual([
      { v: 1, key: resumeKey, cursor: 'page1-rest', processedCount: 1, importedCount: 1 },
    ])
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      {
        errorMessage:
          'History import paused because the provider daily quota is used up. Messages imported: 1. Start the import again with the same settings after the quota resets to continue where it stopped.',
      },
      expect.any(Object),
    )
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('stops resumably when the provider keeps refusing pages without progress', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    const importHistory = jest.fn().mockResolvedValue({
      messages: [],
      nextCursor: 'stuck',
      hasMore: true,
      throttled: { kind: 'rate_limit', retryAfterMs: 0 },
    })
    const { ctx, progressService } = buildCtx({ importHistory })
    await expect(handler(buildJob(), ctx as never)).resolves.toBeUndefined()
    expect(importHistory).toHaveBeenCalledTimes(6)
    expect(storedResume(progressService).at(-1)).toEqual({ v: 1, key: resumeKey, cursor: 'stuck', processedCount: 0, importedCount: 0 })
    expect(progressService.failJob).toHaveBeenCalledWith(
      'progress-1',
      {
        errorMessage:
          'History import paused because the provider kept limiting requests. Messages imported: 0. Start the import again with the same settings to continue where it stopped.',
      },
      expect.any(Object),
    )
  })

  it('cancels during a throttle wait when the operator asks to', async () => {
    ;(findOneWithDecryption as jest.Mock).mockResolvedValue(buildChannel())
    let checks = 0
    const importHistory = jest.fn().mockResolvedValueOnce({
      messages: [],
      nextCursor: 'later',
      hasMore: true,
      throttled: { kind: 'rate_limit', retryAfterMs: 1 },
    })
    const { ctx, progressService } = buildCtx({
      importHistory,
      isCancelled: async () => {
        checks += 1
        return checks > 1
      },
    })
    await handler(buildJob(), ctx as never)
    expect(importHistory).toHaveBeenCalledTimes(1)
    expect(progressService.markCancelled).toHaveBeenCalledWith('progress-1', expect.any(Object))
  })
})
