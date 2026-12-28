import type { EntityManager } from '@mikro-orm/postgresql'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_MESSAGE_ACCESS_TOKENS_RETENTION_DAYS,
  deleteExpiredMessageAccessTokensBatch,
  MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR,
  MESSAGE_ACCESS_TOKENS_TABLE,
  MESSAGES_MODULE_ID,
  MESSAGES_RETENTION_SCHEDULE_KEY,
  pruneMessagesOperationalData,
  readMessageAccessTokensRetentionDays,
  registerMessagesRetentionSchedule,
} from '../retention'

function createMockEm(executeImpl: jest.Mock) {
  const txEm = { execute: executeImpl } as unknown as EntityManager
  const transactional = jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) => cb(txEm))
  const em = {
    execute: executeImpl,
    transactional,
  } as unknown as EntityManager
  return { em, txEm, transactional }
}

function createSilentLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

describe('messages operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('window env resolution', () => {
    it('defaults to 1 day when unset or blank', () => {
      expect(readMessageAccessTokensRetentionDays({ env: {} })).toBe(DEFAULT_MESSAGE_ACCESS_TOKENS_RETENTION_DAYS)
      expect(
        readMessageAccessTokensRetentionDays({ env: { [MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR]: '  ' } }),
      ).toBe(1)
    })

    it('treats 0 as explicit opt-off (null) and accepts positive integers', () => {
      expect(
        readMessageAccessTokensRetentionDays({ env: { [MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR]: '0' } }),
      ).toBeNull()
      expect(
        readMessageAccessTokensRetentionDays({ env: { [MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR]: '5' } }),
      ).toBe(5)
    })

    it('falls back to default and warns once without logging raw invalid values', () => {
      const logger = createSilentLogger()
      expect(
        readMessageAccessTokensRetentionDays({
          env: { [MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR]: 'bad-msg-val' },
          logger,
        }),
      ).toBe(1)
      expect(
        readMessageAccessTokensRetentionDays({
          env: { [MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR]: '0.5' },
          logger,
        }),
      ).toBe(1)
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('bad-msg-val')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ envVar: MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR, defaultValue: 1 }),
      )
    })
  })

  describe('batched delete statement', () => {
    it('repeats expires_at predicate on both subquery and outer DELETE without touching used_at', async () => {
      const execute = jest.fn(async () => ({ affectedRows: 6 }))
      const cutoff = new Date('2026-12-13T00:00:00.000Z')

      const affected = await deleteExpiredMessageAccessTokensBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(affected).toBe(6)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0]
      expect(sql).toContain('delete from message_access_tokens')
      expect(sql).toContain('select id from message_access_tokens')
      expect(sql.match(/expires_at < \?/g)).toHaveLength(2)
      expect(sql).not.toContain('used_at')
      expect(params).toEqual([cutoff, 500, cutoff])
      expect(mode).toBe('run')
    })
  })

  describe('pruneMessagesOperationalData', () => {
    it('prunes expired tokens in bounded batches with 1-day default cutoff', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const expectedCutoff = new Date(now.getTime() - DAY_MS)
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 1 })
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()

      const result = await pruneMessagesOperationalData({
        em,
        now,
        batchSize: 2,
        env: {},
        logger,
      })

      expect(result.moduleId).toBe(MESSAGES_MODULE_ID)
      expect(result.errors).toEqual([])
      expect(result.totalAffected).toBe(3)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result.results).toEqual([
        expect.objectContaining({
          table: MESSAGE_ACCESS_TOKENS_TABLE,
          windowDays: 1,
          cutoff: expectedCutoff,
          affected: 3,
          batches: 2,
          disabled: false,
        }),
      ])
    })

    it('honors 0 opt-off without opening a transaction', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()

      const result = await pruneMessagesOperationalData({
        em,
        env: { [MESSAGE_ACCESS_TOKENS_RETENTION_ENV_VAR]: '0' },
        logger,
      })

      expect(transactional).not.toHaveBeenCalled()
      expect(result.results[0]).toMatchObject({
        table: MESSAGE_ACCESS_TOKENS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
      })
    })

    it('enqueues a coalesced continuation on retention-prune when bounded batching has more rows', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 2 })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async () => 'job-msg-1')
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }
      const logger = createSilentLogger()

      const result = await pruneMessagesOperationalData({
        em,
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
        { module: MESSAGES_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${MESSAGES_MODULE_ID}` } },
      )
    })
  })

  describe('registerMessagesRetentionSchedule', () => {
    it('registers system cron schedule on shared retention-prune queue without isEnabled', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: () => ({ register }),
      }

      const result = await registerMessagesRetentionSchedule(container)

      expect(result).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(MESSAGES_RETENTION_SCHEDULE_KEY),
        key: MESSAGES_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      const [registration] = register.mock.calls[0]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(MESSAGES_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: MESSAGES_MODULE_ID },
        sourceType: 'module',
        sourceModule: MESSAGES_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
    })
  })
})
