/**
 * #12271 — the Gmail history import through the hub worker, end to end at unit
 * level: the real `GmailChannelAdapter` and the real `channel-import-history`
 * worker, with a fake Gmail mailbox and in-memory progress jobs and ingest.
 * Covers a quota 403 mid-page, a failed list call that fails the job, the
 * queue retry that resumes from the stored cursor, and the per-channel claim
 * (advisory transaction lock + heartbeat) that keeps a second import out.
 */
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => ({
    id: '33333333-3333-4333-8333-333333333333',
    providerKey: 'gmail',
    channelType: 'email',
    externalIdentifier: 'alice@gmail.com',
    isActive: true,
    status: 'connected',
    userId: null,
    credentialsRef: null,
  })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  loadDictionary: jest.fn(async () => ({})),
}))
jest.mock('@open-mercato/core/modules/communication_channels/lib/inbound-sources-fence', () => ({
  readInboundSourcesStaleReason: jest.fn(async () => null),
  assertInboundSourcesVersion: jest.fn(async () => undefined),
  isInboundSourcesChangedError: () => false,
  withInboundSourcesFence: jest.fn(async (_em: unknown, _channel: unknown, _version: unknown, work: () => Promise<unknown>) => ({
    current: true,
    value: await work(),
  })),
}))
jest.mock('@open-mercato/core/modules/communication_channels/lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: jest.fn(async () => ({
    credentials: { accessToken: 'access', refreshToken: 'refresh', expiresAt: '2099-01-01T00:00:00.000Z', email: 'alice@gmail.com' },
  })),
}))
jest.mock('@open-mercato/core/modules/communication_channels/commands/ingest-inbound-message', () => ({
  COMMUNICATION_CHANNELS_HISTORY_IMPORT_ORIGIN: 'communication_channels.import_history',
  COMMUNICATION_CHANNELS_INGEST_INBOUND_COMMAND_ID: 'communication_channels.message.ingest_inbound',
}))

import handler from '@open-mercato/core/modules/communication_channels/workers/channel-import-history'
import type { ChannelImportHistoryJobPayload } from '@open-mercato/core/modules/communication_channels/commands/queue-import-history'
import type { QueuedJob } from '@open-mercato/queue'
import { getGmailChannelAdapter } from '../adapter'
import {
  encodeBase64Url,
  GmailApiError,
  setGmailApiClient,
  type GmailApiClient,
  type GmailMessagesListInput,
} from '../gmail-client'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CHANNEL = '33333333-3333-4333-8333-333333333333'
const MAILBOX = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']

type StoredJob = {
  id: string
  jobType: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  heartbeatAt: Date | null
  meta: Record<string, unknown>
  processedCount: number
  errorMessage?: string | null
  resultSummary?: Record<string, unknown>
}

const IMPORT_JOB_TYPE = 'communication_channels.channel.import_history'
const RESUME_KEY = '__importResume'

function buildRawMime(messageId: string): string {
  return encodeBase64Url(
    Buffer.from(
      [
        `Message-ID: <${messageId}@gmail.com>`,
        'From: bob@example.com',
        'To: alice@gmail.com',
        `Subject: ${messageId}`,
        'Date: Wed, 21 May 2026 10:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        `body ${messageId}`,
      ].join('\r\n'),
      'utf-8',
    ),
  )
}

function buildMailbox(faults: { refuseMessageOnce: string; failListAtOffsetOnce: number }) {
  const listCalls: Array<GmailMessagesListInput> = []
  const reads: string[] = []
  let refused = false
  let listFailed = false
  const api: GmailApiClient = {
    listHistory: async () => ({ historyId: '1' }),
    listMessages: async (_auth, input) => {
      listCalls.push({ ...input })
      const offset = Number(input.pageToken ?? 0)
      if (offset === faults.failListAtOffsetOnce && !listFailed) {
        listFailed = true
        throw new GmailApiError('Gmail API GET /gmail/v1/users/me/messages failed: Backend Error', 500, 'Backend Error')
      }
      const slice = MAILBOX.slice(offset, offset + (input.maxResults ?? 100))
      const next = offset + slice.length
      return {
        messages: slice.map((id) => ({ id, threadId: `thread-${id}` })),
        ...(next < MAILBOX.length ? { nextPageToken: String(next) } : {}),
      }
    },
    getMessageRaw: async (_auth, messageId) => {
      reads.push(messageId)
      if (messageId === faults.refuseMessageOnce && !refused) {
        refused = true
        throw new GmailApiError('Quota exceeded', 403, 'Quota exceeded', { quota: 'rate_limit', retryAt: new Date(0) })
      }
      return { id: messageId, threadId: `thread-${messageId}`, labelIds: ['INBOX'], raw: buildRawMime(messageId) }
    },
    sendRawMessage: async () => ({ id: 'x', threadId: 'x' }),
    getProfile: async () => ({ emailAddress: 'alice@gmail.com', historyId: '1' }),
    trashMessage: async () => undefined,
    watchInbox: async () => ({ historyId: '1', expiration: '1' }),
    stopWatch: async () => undefined,
  }
  return { api, listCalls, reads }
}

function buildHub(otherJobs: StoredJob[] = []) {
  const job: StoredJob = { id: 'progress-1', jobType: IMPORT_JOB_TYPE, status: 'pending', heartbeatAt: null, meta: { channelId: CHANNEL }, processedCount: 0 }
  const jobs = [job, ...otherJobs]
  const ingested: string[] = []
  const lockKeys: unknown[] = []
  const progressService = {
    updateProgress: jest.fn(async (_id: string, input: { processedCount?: number; meta?: Record<string, unknown> }) => {
      if (input.processedCount !== undefined) job.processedCount = input.processedCount
      if (input.meta) job.meta = { ...job.meta, ...input.meta }
    }),
    completeJob: jest.fn(async (_id: string, input?: { resultSummary?: Record<string, unknown> }) => {
      job.status = 'completed'
      job.resultSummary = input?.resultSummary
    }),
    failJob: jest.fn(async (_id: string, input: { errorMessage: string }) => {
      job.status = 'failed'
      job.errorMessage = input.errorMessage
    }),
    failJobGuarded: jest.fn(async (_id: string, input: { errorMessage: string }, _ctx: unknown, guard: (em: unknown) => Promise<void>) => {
      await guard({})
      job.status = 'failed'
      job.errorMessage = input.errorMessage
    }),
    getJob: jest.fn(async () => job),
    touchJobHeartbeat: jest.fn(async () => undefined),
    isCancellationRequested: jest.fn(async () => false),
    markCancelled: jest.fn(async () => undefined),
  }
  const commandBus = {
    execute: jest.fn(async (_id: string, args: { input: { message: { channelMetadata?: Record<string, unknown> } } }) => {
      const gmailMessageId = String(args.input.message.channelMetadata?.gmailMessageId)
      const duplicate = ingested.includes(gmailMessageId)
      ingested.push(gmailMessageId)
      return { result: { status: duplicate ? 'duplicate' : 'created' } }
    }),
  }
  const adapter = getGmailChannelAdapter()
  // `progress_jobs` behind `withAdvisoryXactLock`: the lock query, the claim's
  // reads (own job by id; another running import of the channel with a fresh
  // heartbeat) and its compare-and-set write.
  const matches = (stored: StoredJob, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([key, expected]) => {
      if (key === 'tenantId' || key === 'organizationId' || key === 'parentJobId') return true
      if (key === 'meta') return stored.meta.channelId === (expected as { channelId: string }).channelId
      const actual = (stored as unknown as Record<string, unknown>)[key]
      if (expected && typeof expected === 'object' && '$ne' in expected) return actual !== (expected as { $ne: unknown }).$ne
      if (expected && typeof expected === 'object' && '$gte' in expected) {
        return actual instanceof Date && actual >= (expected as { $gte: Date }).$gte
      }
      return actual === expected
    })
  const em: Record<string, unknown> = {}
  Object.assign(em, {
    fork: () => em,
    transactional: async (work: (tx: unknown) => Promise<unknown>) => work(em),
    execute: async (sql: string, params: unknown[]) => {
      expect(sql).toContain('pg_try_advisory_xact_lock')
      lockKeys.push(params[0])
      return [{ locked: true }]
    },
    findOne: async (_entity: unknown, filter: Record<string, unknown>) => {
      const found = jobs.find((stored) => matches(stored, filter))
      return found ? { ...found } : null
    },
    nativeUpdate: async (_entity: unknown, filter: Record<string, unknown>, data: Record<string, unknown>) => {
      const targets = jobs.filter((stored) => matches(stored, filter))
      for (const target of targets) Object.assign(target, data)
      return targets.length
    },
  })
  const ctx = {
    jobId: 'queue-job-1',
    attemptNumber: 1,
    queueName: 'communication-channels-import-history',
    resolve: ((name: string) => {
      if (name === 'em') return em
      if (name === 'progressService') return progressService
      if (name === 'commandBus') return commandBus
      if (name === 'channelAdapterRegistry') return { get: () => adapter }
      if (name === 'integrationCredentialsService') throw new Error('no credentials service')
      return null
    }) as <T>(name: string) => T,
  }
  return { job, ingested, progressService, ctx, lockKeys }
}

function buildQueuedJob(): QueuedJob<ChannelImportHistoryJobPayload> {
  return {
    id: 'queue-job-1',
    createdAt: new Date().toISOString(),
    payload: {
      progressJobId: 'progress-1',
      channelId: CHANNEL,
      sinceDays: 30,
      maxMessages: 1000,
      scope: { tenantId: TENANT, organizationId: ORG },
    },
  } as QueuedJob<ChannelImportHistoryJobPayload>
}

describe('Gmail history import through the hub worker (#12271)', () => {
  const envKeys = ['OM_CHANNEL_GMAIL_IMPORT_PAGE_SIZE', 'OM_CHANNEL_GMAIL_IMPORT_CONCURRENCY'] as const

  beforeEach(() => {
    process.env.OM_CHANNEL_GMAIL_IMPORT_PAGE_SIZE = '3'
    process.env.OM_CHANNEL_GMAIL_IMPORT_CONCURRENCY = '1'
  })

  afterEach(() => {
    for (const key of envKeys) delete process.env[key]
    setGmailApiClient(null)
  })

  it('ingests every message exactly once through a quota 403, a failed page and the queue retry', async () => {
    // Page size 3: offset 0 stops at the refused m2, the next page re-lists
    // offset 0 for m2 and m3, then offset 3 reads m4-m6 and offset 6 fails once.
    const mailbox = buildMailbox({ refuseMessageOnce: 'm2', failListAtOffsetOnce: 6 })
    setGmailApiClient(mailbox.api)
    const hub = buildHub()

    await expect(handler(buildQueuedJob(), hub.ctx as never)).rejects.toThrow('Backend Error')
    expect(hub.job.status).toBe('failed')
    expect(hub.ingested).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
    expect(hub.job.meta[RESUME_KEY]).toEqual(expect.objectContaining({ processedCount: 6, importedCount: 6 }))

    await handler(buildQueuedJob(), hub.ctx as never)

    expect(hub.job.status).toBe('completed')
    expect(hub.ingested).toEqual(MAILBOX)
    expect(hub.job.resultSummary).toEqual({ importedCount: 8, processedCount: 8, channelId: CHANNEL })
    expect(hub.job.meta[RESUME_KEY]).toBeNull()
    expect(new Set(hub.lockKeys)).toEqual(new Set([`communication_channels_import_history:${CHANNEL}`]))
    // The throttled first page is listed again to read m2 and m3; the queue
    // retry resumes at offset 6 instead of starting over.
    expect(mailbox.listCalls.filter((call) => call.pageToken === undefined)).toHaveLength(2)
    expect(mailbox.reads.filter((id) => id === 'm2')).toHaveLength(2)
    expect(mailbox.reads.filter((id) => id !== 'm2')).toEqual(['m1', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8'])
  })

  it('leaves the mailbox alone while another import of the channel holds a fresh claim, and takes over once it goes stale', async () => {
    const mailbox = buildMailbox({ refuseMessageOnce: '', failListAtOffsetOnce: -1 })
    setGmailApiClient(mailbox.api)
    const other: StoredJob = {
      id: 'progress-other',
      jobType: IMPORT_JOB_TYPE,
      status: 'running',
      heartbeatAt: new Date(),
      meta: { channelId: CHANNEL },
      processedCount: 0,
    }
    const hub = buildHub([other])

    await handler(buildQueuedJob(), hub.ctx as never)
    expect(mailbox.listCalls).toHaveLength(0)
    expect(hub.job.status).toBe('failed')
    expect(hub.job.errorMessage).toBe('Another history import of this channel is already running. Start this one again after it finishes.')

    // The other run crashed: its heartbeat is older than the stale timeout.
    other.heartbeatAt = new Date(Date.now() - 120_000)
    hub.job.status = 'pending'
    await handler(buildQueuedJob(), hub.ctx as never)
    expect(hub.job.status).toBe('completed')
    expect(hub.ingested).toEqual(MAILBOX)
  })
})
