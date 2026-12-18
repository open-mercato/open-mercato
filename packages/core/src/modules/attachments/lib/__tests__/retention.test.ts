import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  DAY_MS,
  resetRetentionWindowWarnings,
} from '@open-mercato/shared/lib/retention/windows'
import {
  AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
  AI_CHAT_DRAFT_ENTITY_ID,
  AI_CHAT_DRAFTS_RETENTION_ENV_VAR,
  ATTACHMENTS_MODULE_ID,
  ATTACHMENTS_RETENTION_SCHEDULE_KEY,
  ATTACHMENTS_TABLE,
  DEFAULT_AI_CHAT_DRAFTS_BATCH_SIZE,
  DEFAULT_AI_CHAT_DRAFTS_RETENTION_DAYS,
  decodeAiChatDraftCursor,
  encodeAiChatDraftCursor,
  pruneAttachmentsOperationalData,
  pruneExpiredAiChatDraftsBatch,
  readAiChatDraftsRetentionDays,
  registerAttachmentsRetentionSchedule,
  registerRetentionSchedules,
  resetAttachmentsRetentionContinuationQueueForTests,
  resetAttachmentsRetentionWarningsForTests,
  selectExpiredAiChatDraftCandidatesBatch,
  type AiChatAttachmentReferencesLike,
  type AttachmentReleaseServiceLike,
} from '../retention'

function createMockLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

function makeRawCandidate(overrides: Partial<{
  id: string
  record_id: string
  tenant_id: string | null
  organization_id: string | null
  partition_code: string
  created_at_cursor: string
}> = {}) {
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    record_id: overrides.record_id ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenant_id: overrides.tenant_id !== undefined ? overrides.tenant_id : '22222222-2222-4222-8222-222222222222',
    organization_id:
      overrides.organization_id !== undefined
        ? overrides.organization_id
        : '33333333-3333-4333-8333-333333333333',
    partition_code: overrides.partition_code ?? 'privateAttachments',
    created_at_cursor: overrides.created_at_cursor ?? '2026-10-01T12:00:00.123456Z',
  }
}

describe('attachments operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
    resetAttachmentsRetentionWarningsForTests()
    resetAttachmentsRetentionContinuationQueueForTests()
  })

  describe('readAiChatDraftsRetentionDays', () => {
    it('defaults to 30 days when unset or blank', () => {
      expect(readAiChatDraftsRetentionDays({ env: {} })).toBe(DEFAULT_AI_CHAT_DRAFTS_RETENTION_DAYS)
      expect(
        readAiChatDraftsRetentionDays({ env: { [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: '   ' } }),
      ).toBe(30)
    })

    it('returns null when explicitly disabled with 0', () => {
      expect(
        readAiChatDraftsRetentionDays({ env: { [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: '0' } }),
      ).toBeNull()
    })

    it('parses positive integers and warns once on invalid values without logging raw values', () => {
      const logger = createMockLogger()
      expect(
        readAiChatDraftsRetentionDays({
          env: { [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: '14' },
          logger,
        }),
      ).toBe(14)

      expect(
        readAiChatDraftsRetentionDays({
          env: { [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: 'secret-invalid' },
          logger,
        }),
      ).toBe(30)
      expect(
        readAiChatDraftsRetentionDays({
          env: { [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: '-5' },
          logger,
        }),
      ).toBe(30)

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-invalid')
      expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({
        envVar: AI_CHAT_DRAFTS_RETENTION_ENV_VAR,
        defaultValue: 30,
      })
    })
  })

  describe('cursor encoding and candidate selection SQL', () => {
    it('round-trips microsecond-preserving keyset cursors and rejects malformed cursors', () => {
      const encoded = encodeAiChatDraftCursor({
        createdAtCursor: '2026-10-01T12:00:00.123456Z',
        id: '11111111-1111-4111-8111-111111111111',
      })
      expect(decodeAiChatDraftCursor(encoded)).toEqual({
        createdAtCursor: '2026-10-01T12:00:00.123456Z',
        id: '11111111-1111-4111-8111-111111111111',
      })
      expect(decodeAiChatDraftCursor(undefined)).toBeNull()
      expect(decodeAiChatDraftCursor('malformed')).toBeNull()
      expect(decodeAiChatDraftCursor('|only-id')).toBeNull()
    })

    it('queries only attachments with entity_id = ai-chat-draft and strict created_at < cutoff', async () => {
      const execute = jest.fn<Promise<unknown[]>, [string, unknown[]]>(async () => [
        makeRawCandidate(),
      ])
      const em = { execute } as unknown as EntityManager
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const firstPage = await selectExpiredAiChatDraftCandidatesBatch(em, {
        cutoff,
        batchSize: DEFAULT_AI_CHAT_DRAFTS_BATCH_SIZE,
      })

      expect(firstPage).toHaveLength(1)
      const [firstSql, firstParams] = execute.mock.calls[0]!
      expect(firstSql).toContain('from attachments')
      expect(firstSql).toContain('where entity_id = ?')
      expect(firstSql).toContain('and created_at < ?')
      expect(firstSql).toContain('order by created_at asc, id asc')
      expect(firstSql).not.toContain('ai_chat_')
      expect(firstSql).not.toContain('ai_pending_actions')
      expect(firstParams).toEqual([AI_CHAT_DRAFT_ENTITY_ID, cutoff, 100])

      const cursor = encodeAiChatDraftCursor(firstPage[0]!)
      await selectExpiredAiChatDraftCandidatesBatch(em, {
        cutoff,
        batchSize: 50,
        cursor,
      })

      const [secondSql, secondParams] = execute.mock.calls[1]!
      expect(secondSql).toContain('and (created_at, id) > (?::timestamptz, ?::uuid)')
      expect(secondParams).toEqual([
        AI_CHAT_DRAFT_ENTITY_ID,
        cutoff,
        '2026-10-01T12:00:00.123456Z',
        '11111111-1111-4111-8111-111111111111',
        50,
      ])
    })
  })

  describe('pruneExpiredAiChatDraftsBatch', () => {
    it('calls releaseScoped with primary assignment, ignores foreign ids from filterUnreferenced, and skips 409/404 cleanly', async () => {
      const rowRelease = makeRawCandidate({
        id: '11111111-1111-4111-8111-111111111111',
        record_id: 'rec-release',
        partition_code: 'privateAttachments',
      })
      const rowShared = makeRawCandidate({
        id: '22222222-2222-4222-8222-222222222222',
        record_id: 'rec-shared',
      })
      const rowReferenced = makeRawCandidate({
        id: '33333333-3333-4333-8333-333333333333',
        record_id: 'rec-referenced',
      })
      const rowConcurrentGone = makeRawCandidate({
        id: '44444444-4444-4444-8444-444444444444',
        record_id: 'rec-gone',
      })
      const rowUnscoped = makeRawCandidate({
        id: '55555555-5555-4555-8555-555555555555',
        record_id: 'rec-unscoped',
        tenant_id: null,
        organization_id: null,
      })

      const forkedEm = { marker: 'forked' } as unknown as EntityManager
      const em = {
        execute: jest.fn(async () => [
          rowRelease,
          rowShared,
          rowReferenced,
          rowConcurrentGone,
          rowUnscoped,
        ]),
        fork: jest.fn(() => forkedEm),
      } as unknown as EntityManager

      const filterUnreferenced = jest.fn(async () => [
        rowRelease.id,
        rowShared.id,
        rowConcurrentGone.id,
        '99999999-9999-4999-8999-999999999999', // must never be released
      ])
      const releaseScoped = jest.fn(async (input: { attachmentId: string }) => {
        if (input.attachmentId === rowShared.id) {
          throw new CrudHttpError(409, { error: 'Attachment is still referenced by another record' })
        }
        if (input.attachmentId === rowConcurrentGone.id) {
          throw new CrudHttpError(404, { error: 'Attachment not found' })
        }
      })
      const logger = createMockLogger()

      const step = await pruneExpiredAiChatDraftsBatch({
        em,
        cutoff: new Date('2026-11-14T00:00:00.000Z'),
        batchSize: 100,
        aiChatAttachmentReferences: { filterUnreferenced },
        attachmentService: { releaseScoped },
        logger,
      })

      expect(filterUnreferenced).toHaveBeenCalledWith([
        rowRelease.id,
        rowShared.id,
        rowReferenced.id,
        rowConcurrentGone.id,
      ])
      expect(releaseScoped).toHaveBeenCalledTimes(3)
      expect(releaseScoped).toHaveBeenNthCalledWith(
        1,
        {
          attachmentId: rowRelease.id,
          tenantId: rowRelease.tenant_id,
          organizationId: rowRelease.organization_id,
          expectedOwner: { entityId: AI_CHAT_DRAFT_ENTITY_ID, recordId: 'rec-release' },
          expectedAssignment: { type: AI_CHAT_DRAFT_ENTITY_ID, id: 'rec-release' },
          expectedPartitionCode: 'privateAttachments',
        },
        { em: forkedEm },
      )
      expect(step).toEqual({
        affected: 1,
        scanned: 5,
        hasMore: false,
        nextCursor: null,
      })
      expect(logger.error).not.toHaveBeenCalled()
    })

    it('isolates unexpected per-draft release failures and continues releasing remaining drafts in the page', async () => {
      const rowBroken = makeRawCandidate({
        id: '11111111-1111-4111-8111-111111111111',
        record_id: 'rec-broken',
      })
      const rowOk = makeRawCandidate({
        id: '22222222-2222-4222-8222-222222222222',
        record_id: 'rec-ok',
      })
      const em = {
        execute: jest.fn(async () => [rowBroken, rowOk]),
      } as unknown as EntityManager
      const releaseScoped = jest.fn(async (input: { attachmentId: string }) => {
        if (input.attachmentId === rowBroken.id) {
          throw new Error('storage timeout')
        }
      })
      const logger = createMockLogger()

      const step = await pruneExpiredAiChatDraftsBatch({
        em,
        cutoff: new Date('2026-11-14T00:00:00.000Z'),
        batchSize: 100,
        aiChatAttachmentReferences: {
          filterUnreferenced: async (ids) => [...ids],
        },
        attachmentService: { releaseScoped },
        logger,
      })

      expect(step).toEqual({
        affected: 1,
        scanned: 2,
        hasMore: false,
        nextCursor: null,
      })
      expect(logger.error).toHaveBeenCalledTimes(1)
    })
  })

  describe('pruneAttachmentsOperationalData', () => {
    it('skips cleanly and warns only once per process when aiChatAttachmentReferences is unavailable', async () => {
      const execute = jest.fn()
      const em = { execute, transactional: jest.fn() } as unknown as EntityManager
      const enqueue = jest.fn()
      const logger = createMockLogger()
      const now = new Date('2026-12-15T00:00:00.000Z')

      const first = await pruneAttachmentsOperationalData({
        em,
        aiChatAttachmentReferences: null,
        attachmentService: null,
        now,
        env: {},
        continuationQueue: { enqueue },
        logger,
      })

      const second = await pruneAttachmentsOperationalData({
        em,
        aiChatAttachmentReferences: undefined,
        attachmentService: null,
        now,
        env: {},
        continuationQueue: { enqueue },
        logger,
      })

      expect(first.totalAffected).toBe(0)
      expect(first.totalScanned).toBe(0)
      expect(first.totalBatches).toBe(0)
      expect(first.hasMore).toBe(false)
      expect(first.continuationQueued).toBe(false)
      expect(first.errors).toEqual([])
      expect(second.totalAffected).toBe(0)
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({
        moduleId: ATTACHMENTS_MODULE_ID,
        table: ATTACHMENTS_TABLE,
        dependency: AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY,
      })
    })

    it('honors 0 opt-off without querying, releasing, warning, or queueing continuations', async () => {
      const execute = jest.fn()
      const em = { execute, transactional: jest.fn() } as unknown as EntityManager
      const enqueue = jest.fn()
      const logger = createMockLogger()

      const result = await pruneAttachmentsOperationalData({
        em,
        aiChatAttachmentReferences: null,
        attachmentService: null,
        env: { [AI_CHAT_DRAFTS_RETENTION_ENV_VAR]: '0' },
        continuationQueue: { enqueue },
        logger,
      })

      expect(result.results[0]).toMatchObject({
        table: ATTACHMENTS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
        batches: 0,
        continuationQueued: false,
      })
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('advances keyset pagination across pages of referenced rows and enqueues one coalesced continuation when bounded', async () => {
      const page1 = [
        makeRawCandidate({
          id: '11111111-1111-4111-8111-111111111111',
          record_id: 'rec-1',
          created_at_cursor: '2026-10-01T00:00:00.000001Z',
        }),
        makeRawCandidate({
          id: '22222222-2222-4222-8222-222222222222',
          record_id: 'rec-2',
          created_at_cursor: '2026-10-01T00:00:00.000002Z',
        }),
      ]
      const page2 = [
        makeRawCandidate({
          id: '33333333-3333-4333-8333-333333333333',
          record_id: 'rec-3',
          created_at_cursor: '2026-10-01T00:00:00.000003Z',
        }),
        makeRawCandidate({
          id: '44444444-4444-4444-8444-444444444444',
          record_id: 'rec-4',
          created_at_cursor: '2026-10-01T00:00:00.000004Z',
        }),
      ]

      const execute = jest
        .fn()
        .mockResolvedValueOnce(page1)
        .mockResolvedValueOnce(page2)
      const em = {
        execute,
        transactional: jest.fn(() => {
          throw new Error('attachments retention must not wrap releaseScoped in an ambient transaction')
        }),
      } as unknown as EntityManager

      const aiChatAttachmentReferences: AiChatAttachmentReferencesLike = {
        // Page 1 all referenced; page 2 has one unreferenced draft.
        filterUnreferenced: jest.fn(async (ids) =>
          ids.filter((id) => id === '33333333-3333-4333-8333-333333333333'),
        ),
      }
      const attachmentService: AttachmentReleaseServiceLike = {
        releaseScoped: jest.fn(async () => undefined),
      }
      const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
      const now = new Date('2026-12-15T00:00:00.000Z')
      const logger = createMockLogger()

      const result = await pruneAttachmentsOperationalData({
        em,
        aiChatAttachmentReferences,
        attachmentService,
        now,
        batchSize: 2,
        maxBatches: 2,
        env: {},
        continuationQueue: {
          enqueue: async (payload, enqueueOptions) => {
            queued.push({ payload, options: enqueueOptions })
          },
        },
        logger,
      })

      expect(result.totalAffected).toBe(1)
      expect(result.totalScanned).toBe(4)
      expect(result.totalBatches).toBe(2)
      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(result.results[0]?.cutoff?.getTime()).toBe(now.getTime() - 30 * DAY_MS)
      expect(queued).toEqual([
        {
          payload: { module: ATTACHMENTS_MODULE_ID },
          options: { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${ATTACHMENTS_MODULE_ID}` } },
        },
      ])
    })

    it('stops mid-page when the wall-clock budget expires and queues a continuation without skipping rows', async () => {
      const page1 = [
        makeRawCandidate({
          id: '11111111-1111-4111-8111-111111111111',
          record_id: 'rec-1',
          created_at_cursor: '2026-10-01T00:00:00.000001Z',
        }),
        makeRawCandidate({
          id: '22222222-2222-4222-8222-222222222222',
          record_id: 'rec-2',
          created_at_cursor: '2026-10-01T00:00:00.000002Z',
        }),
      ]
      let fakeTime = 1_000
      const em = {
        execute: jest.fn(async () => page1),
        transactional: jest.fn(),
      } as unknown as EntityManager
      const releaseScoped = jest.fn(async () => {
        fakeTime += 5_000
      })
      const enqueue = jest.fn(async () => undefined)
      const logger = createMockLogger()

      const result = await pruneAttachmentsOperationalData({
        em,
        aiChatAttachmentReferences: {
          filterUnreferenced: async (ids) => [...ids],
        },
        attachmentService: { releaseScoped },
        budgetMs: 2_000,
        clock: () => fakeTime,
        batchSize: 100,
        env: {},
        continuationQueue: { enqueue },
        logger,
      })

      expect(releaseScoped).toHaveBeenCalledTimes(1)
      expect(result.totalAffected).toBe(1)
      expect(result.totalScanned).toBe(1)
      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
    })
  })

  describe('registerAttachmentsRetentionSchedule', () => {
    it('registers system cron schedule without isEnabled, forwards tx options, and exports registerRetentionSchedules alias', async () => {
      expect(registerRetentionSchedules).toBe(registerAttachmentsRetentionSchedule)
      const register = jest.fn<Promise<void>, [Record<string, unknown>, unknown?]>(
        async () => undefined,
      )
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: <T = unknown>(name: string) => {
          if (name === 'schedulerService') return { register } as unknown as T
          throw new Error(`unexpected ${name}`)
        },
      }
      const txOptions = { em: {} as EntityManager, afterCommit: jest.fn() }

      const res = await registerAttachmentsRetentionSchedule(container, txOptions)

      expect(res).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(ATTACHMENTS_RETENTION_SCHEDULE_KEY),
        key: ATTACHMENTS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration, forwardedTx] = register.mock.calls[0]!
      expect(registration).toMatchObject({
        id: stableScheduleUuid(ATTACHMENTS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: ATTACHMENTS_MODULE_ID },
        sourceType: 'module',
        sourceModule: ATTACHMENTS_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(forwardedTx).toBe(txOptions)
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const res = await registerAttachmentsRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })
      expect(res.registered).toBe(false)
      expect(res.reason).toBe('scheduler_unavailable')
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
