import type { EntityManager } from '@mikro-orm/postgresql'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  DEFAULT_RETENTION_SCHEDULE_CRON,
  DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
  stableScheduleUuid,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  DAY_MS,
  resetRetentionWindowWarnings,
} from '@open-mercato/shared/lib/retention/windows'
import {
  AI_ASSISTANT_MODULE_ID,
  AI_ASSISTANT_RETENTION_SCHEDULE_KEY,
  AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR,
  AI_CHAT_CONVERSATIONS_TABLE,
  AI_CHAT_MESSAGES_RETENTION_ENV_VAR,
  AI_CHAT_MESSAGES_TABLE,
  AI_MODERATION_FLAGS_RETENTION_ENV_VAR,
  AI_MODERATION_FLAGS_TABLE,
  AI_PENDING_ACTIONS_RETENTION_ENV_VAR,
  AI_PENDING_ACTIONS_TABLE,
  DEFAULT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS,
  DEFAULT_AI_CHAT_MESSAGES_RETENTION_DAYS,
  DEFAULT_AI_MODERATION_FLAGS_RETENTION_DAYS,
  DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS,
  deleteExpiredAiModerationFlagsBatch,
  deleteResolvedAiPendingActionsBatch,
  deleteSoftDeletedAiChatConversationsBatch,
  deleteSoftDeletedAiChatMessagesBatch,
  pruneAiAssistantOperationalData,
  readAiChatConversationsRetentionDays,
  readAiChatMessagesRetentionDays,
  readAiModerationFlagsRetentionDays,
  readAiPendingActionsRetentionDays,
  registerAiAssistantRetentionSchedule,
} from '../retention'

function makeSilentLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

function makeTransactionalEm(execute: jest.Mock) {
  const txEm = { execute } as unknown as EntityManager
  const em = {
    execute,
    transactional: jest.fn(async <T>(cb: (inner: EntityManager) => Promise<T>) => cb(txEm)),
  } as unknown as EntityManager
  return { em, txEm }
}

describe('ai_assistant operational retention library', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('environment window readers', () => {
    it('returns documented defaults when unset or blank', () => {
      expect(readAiChatConversationsRetentionDays({ env: {} })).toBe(
        DEFAULT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS,
      )
      expect(readAiChatMessagesRetentionDays({ env: { [AI_CHAT_MESSAGES_RETENTION_ENV_VAR]: '  ' } })).toBe(
        DEFAULT_AI_CHAT_MESSAGES_RETENTION_DAYS,
      )
      expect(readAiPendingActionsRetentionDays({ env: {} })).toBe(
        DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS,
      )
      expect(readAiModerationFlagsRetentionDays({ env: {} })).toBe(
        DEFAULT_AI_MODERATION_FLAGS_RETENTION_DAYS,
      )
    })

    it('treats 0 as explicit opt-off (null) and accepts positive integers', () => {
      expect(
        readAiChatConversationsRetentionDays({
          env: { [AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
      expect(
        readAiChatMessagesRetentionDays({
          env: { [AI_CHAT_MESSAGES_RETENTION_ENV_VAR]: '14' },
        }),
      ).toBe(14)
      expect(
        readAiPendingActionsRetentionDays({
          env: { [AI_PENDING_ACTIONS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
      expect(
        readAiModerationFlagsRetentionDays({
          env: { [AI_MODERATION_FLAGS_RETENTION_ENV_VAR]: '180' },
        }),
      ).toBe(180)
    })

    it('falls back to default and warns once per process without logging raw values', () => {
      const logger = makeSilentLogger()
      const env = { [AI_PENDING_ACTIONS_RETENTION_ENV_VAR]: 'secret-bad-val' }

      expect(readAiPendingActionsRetentionDays({ env, logger })).toBe(
        DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS,
      )
      expect(readAiPendingActionsRetentionDays({ env, logger })).toBe(
        DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS,
      )

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls[0])).not.toContain('secret-bad-val')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          envVar: AI_PENDING_ACTIONS_RETENTION_ENV_VAR,
          defaultValue: DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS,
        }),
      )
    })
  })

  describe('batch delete SQL contracts', () => {
    const cutoff = new Date('2026-11-01T00:00:00.000Z')

    it('hard-deletes soft-deleted conversations with participants and messages safely', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce([
          {
            id: 'conv-row-1',
            tenant_id: '11111111-1111-4111-8111-111111111111',
            organization_id: '22222222-2222-4222-8222-222222222222',
            conversation_id: 'conv-a',
          },
        ])
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 5 })

      const res = await deleteSoftDeletedAiChatConversationsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 100 },
      )

      expect(res).toEqual({
        conversationsDeleted: 1,
        participantsDeleted: 2,
        messagesDeleted: 5,
      })
      expect(execute).toHaveBeenCalledTimes(3)
      const [convSql, convParams, convMethod] = execute.mock.calls[0]
      expect(convSql).toContain('delete from ai_chat_conversations')
      expect(convSql).toContain('deleted_at is not null')
      expect(convSql).toContain('deleted_at < ?')
      expect(convSql).toContain('returning id, tenant_id, organization_id, conversation_id')
      expect(convParams).toEqual([cutoff, 100, cutoff])
      expect(convMethod).toBe('all')

      const [partSql] = execute.mock.calls[1]
      expect(partSql).toContain('delete from ai_chat_conversation_participants')
      expect(partSql).toContain('not exists')
      expect(partSql).toContain('is not distinct from')

      const [msgSql, msgParams] = execute.mock.calls[2]
      expect(msgSql).toContain('delete from ai_chat_messages')
      expect(msgSql).toContain('has_remaining_conversation')
      expect(msgParams[1]).toEqual(cutoff)
    })

    it('skips child deletes when no soft-deleted conversations matched', async () => {
      const execute = jest.fn().mockResolvedValueOnce([])
      const res = await deleteSoftDeletedAiChatConversationsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 50 },
      )
      expect(res).toEqual({
        conversationsDeleted: 0,
        participantsDeleted: 0,
        messagesDeleted: 0,
      })
      expect(execute).toHaveBeenCalledTimes(1)
    })

    it('deletes standalone soft-deleted messages excluding unpruned soft-deleted conversations', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 4 })
      const count = await deleteSoftDeletedAiChatMessagesBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 250 },
      )

      expect(count).toBe(4)
      const [sql, params, method] = execute.mock.calls[0]
      expect(sql).toContain('delete from ai_chat_messages')
      expect(sql).toContain('deleted_at is not null')
      expect(sql).toContain('not exists')
      expect(sql).toContain('c.deleted_at is not null')
      expect(params).toEqual([cutoff, 250, cutoff])
      expect(method).toBe('run')
    })

    it('deletes terminal pending actions using coalesce(resolved_at, created_at) and preserves pending/executing', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 7 })
      const count = await deleteResolvedAiPendingActionsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(count).toBe(7)
      const [sql, params, method] = execute.mock.calls[0]
      expect(sql).toContain('delete from ai_pending_actions')
      expect(sql).toContain("status in ('confirmed', 'cancelled', 'expired', 'failed')")
      expect(sql).toContain('coalesce(resolved_at, created_at) < ?')
      expect(sql).not.toContain("'pending'")
      expect(sql).not.toContain("'executing'")
      expect(params).toEqual([cutoff, 500, cutoff])
      expect(method).toBe('run')
    })

    it('deletes moderation flags strictly older than created_at cutoff', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 3 })
      const count = await deleteExpiredAiModerationFlagsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(count).toBe(3)
      const [sql, params, method] = execute.mock.calls[0]
      expect(sql).toContain('delete from ai_moderation_flags')
      expect(sql).toContain('created_at < ?')
      expect(params).toEqual([cutoff, 500, cutoff])
      expect(method).toBe('run')
    })
  })

  describe('pruneAiAssistantOperationalData orchestration', () => {
    const now = new Date('2026-12-14T03:00:00.000Z')

    it('runs all four rules with exact default cutoffs and logs summary', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce([]) // conversations
        .mockResolvedValueOnce({ affectedRows: 2 }) // messages
        .mockResolvedValueOnce({ affectedRows: 3 }) // pending actions
        .mockResolvedValueOnce({ affectedRows: 1 }) // moderation flags
      const { em } = makeTransactionalEm(execute)
      const logger = makeSilentLogger()

      const result = await pruneAiAssistantOperationalData({
        em,
        now,
        env: {},
        logger,
      })

      expect(result.moduleId).toBe(AI_ASSISTANT_MODULE_ID)
      expect(result.errors).toEqual([])
      expect(result.totalAffected).toBe(6)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(result.results.map((r) => ({ table: r.table, windowDays: r.windowDays, affected: r.affected }))).toEqual([
        {
          table: AI_CHAT_CONVERSATIONS_TABLE,
          windowDays: DEFAULT_AI_CHAT_CONVERSATIONS_RETENTION_DAYS,
          affected: 0,
        },
        {
          table: AI_CHAT_MESSAGES_TABLE,
          windowDays: DEFAULT_AI_CHAT_MESSAGES_RETENTION_DAYS,
          affected: 2,
        },
        {
          table: AI_PENDING_ACTIONS_TABLE,
          windowDays: DEFAULT_AI_PENDING_ACTIONS_RETENTION_DAYS,
          affected: 3,
        },
        {
          table: AI_MODERATION_FLAGS_TABLE,
          windowDays: DEFAULT_AI_MODERATION_FLAGS_RETENTION_DAYS,
          affected: 1,
        },
      ])

      expect(result.results[0].cutoff).toEqual(new Date(now.getTime() - 30 * DAY_MS))
      expect(result.results[1].cutoff).toEqual(new Date(now.getTime() - 30 * DAY_MS))
      expect(result.results[2].cutoff).toEqual(new Date(now.getTime() - 90 * DAY_MS))
      expect(result.results[3].cutoff).toEqual(new Date(now.getTime() - 365 * DAY_MS))
    })

    it('skips rules configured with 0 without opening a transaction', async () => {
      const execute = jest.fn()
      const { em } = makeTransactionalEm(execute)
      const logger = makeSilentLogger()

      const result = await pruneAiAssistantOperationalData({
        em,
        now,
        env: {
          [AI_CHAT_CONVERSATIONS_RETENTION_ENV_VAR]: '0',
          [AI_CHAT_MESSAGES_RETENTION_ENV_VAR]: '0',
          [AI_PENDING_ACTIONS_RETENTION_ENV_VAR]: '0',
          [AI_MODERATION_FLAGS_RETENTION_ENV_VAR]: '0',
        },
        logger,
      })

      expect(execute).not.toHaveBeenCalled()
      expect(em.transactional).not.toHaveBeenCalled()
      expect(result.totalAffected).toBe(0)
      expect(result.results.every((r) => r.disabled)).toBe(true)
      expect(result.continuationQueued).toBe(false)
    })

    it('enqueues a single coalesced continuation when maxBatches or budget is exhausted', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce([
          {
            id: 'c1',
            tenant_id: '11111111-1111-4111-8111-111111111111',
            organization_id: null,
            conversation_id: 'conv-1',
          },
          {
            id: 'c2',
            tenant_id: '11111111-1111-4111-8111-111111111111',
            organization_id: null,
            conversation_id: 'conv-2',
          },
        ])
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 4 })
        .mockResolvedValueOnce({ affectedRows: 0 })
        .mockResolvedValueOnce({ affectedRows: 0 })
        .mockResolvedValueOnce({ affectedRows: 0 })
      const { em } = makeTransactionalEm(execute)
      const logger = makeSilentLogger()
      const enqueue = jest.fn().mockResolvedValue('job-cont-1')
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }

      const result = await pruneAiAssistantOperationalData({
        em,
        now,
        batchSize: 2,
        maxBatches: 1,
        env: {},
        continuationQueue,
        logger,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: AI_ASSISTANT_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${AI_ASSISTANT_MODULE_ID}` } },
      )
    })
  })

  describe('registerAiAssistantRetentionSchedule', () => {
    it('registers system UTC daily cron schedule on retention-prune without isEnabled', async () => {
      const register = jest.fn().mockResolvedValue(undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: jest.fn(() => ({ register })),
      }

      const result = await registerAiAssistantRetentionSchedule(container)

      expect(result).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(AI_ASSISTANT_RETENTION_SCHEDULE_KEY),
        key: AI_ASSISTANT_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration] = register.mock.calls[0]
      expect(registration).toEqual(
        expect.objectContaining({
          id: stableScheduleUuid(AI_ASSISTANT_RETENTION_SCHEDULE_KEY),
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: DEFAULT_RETENTION_SCHEDULE_CRON,
          timezone: DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
          targetType: 'queue',
          targetQueue: RETENTION_PRUNE_QUEUE,
          targetPayload: { module: AI_ASSISTANT_MODULE_ID },
          sourceType: 'module',
          sourceModule: AI_ASSISTANT_MODULE_ID,
        }),
      )
      expect('isEnabled' in registration).toBe(false)
    })

    it('skips cleanly without resolving when schedulerService is unavailable', async () => {
      const resolve = jest.fn()
      const container = {
        hasRegistration: () => false,
        resolve,
      }

      const result = await registerAiAssistantRetentionSchedule(container)

      expect(result.registered).toBe(false)
      expect(result.reason).toBe('scheduler_unavailable')
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
