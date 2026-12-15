import type { EntityManager } from '@mikro-orm/postgresql'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_INDEXER_ERROR_LOGS_RETENTION_DAYS,
  deleteExpiredIndexerErrorLogsBatch,
  INDEXER_ERROR_LOGS_RETENTION_ENV_VAR,
  INDEXER_ERROR_LOGS_TABLE,
  pruneQueryIndexOperationalData,
  QUERY_INDEX_MODULE_ID,
  QUERY_INDEX_RETENTION_SCHEDULE_KEY,
  readIndexerErrorLogsRetentionDays,
  registerQueryIndexRetentionSchedule,
  registerRetentionSchedules,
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

describe('query_index operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('window env resolution', () => {
    it('defaults to 30 days when unset or blank', () => {
      expect(readIndexerErrorLogsRetentionDays({ env: {} })).toBe(
        DEFAULT_INDEXER_ERROR_LOGS_RETENTION_DAYS,
      )
      expect(
        readIndexerErrorLogsRetentionDays({
          env: { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: '   ' },
        }),
      ).toBe(30)
    })

    it('treats 0 as explicit opt-off (null) and accepts positive integers', () => {
      expect(
        readIndexerErrorLogsRetentionDays({
          env: { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
      expect(
        readIndexerErrorLogsRetentionDays({
          env: { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: '14' },
        }),
      ).toBe(14)
    })

    it('falls back to default and warns once without logging raw invalid values', () => {
      const logger = createSilentLogger()
      expect(
        readIndexerErrorLogsRetentionDays({
          env: { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: 'secret-invalid-token' },
          logger,
        }),
      ).toBe(30)
      expect(
        readIndexerErrorLogsRetentionDays({
          env: { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: '-7' },
          logger,
        }),
      ).toBe(30)

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-invalid-token')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          envVar: INDEXER_ERROR_LOGS_RETENTION_ENV_VAR,
          defaultValue: 30,
        }),
      )
    })
  })

  describe('batched delete statement', () => {
    it('repeats occurred_at predicate on subquery and outer DELETE without tenant filter or touching other tables', async () => {
      const execute = jest.fn(async () => ({ affectedRows: 9 }))
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const affected = await deleteExpiredIndexerErrorLogsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(affected).toBe(9)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0]
      expect(sql).toContain('delete from indexer_error_logs')
      expect(sql).toContain('select id from indexer_error_logs')
      expect(sql.match(/occurred_at < \?/g)).toHaveLength(2)
      expect(sql).not.toContain('tenant_id')
      expect(sql).not.toContain('entity_indexes')
      expect(sql).not.toContain('search_tokens')
      expect(sql).not.toContain('entity_index_coverage')
      expect(params).toEqual([cutoff, 500, cutoff])
      expect(mode).toBe('run')
    })
  })

  describe('pruneQueryIndexOperationalData', () => {
    it('prunes expired indexer_error_logs in bounded batches using the 30-day default cutoff', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const expectedCutoff = new Date(now.getTime() - 30 * DAY_MS)
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 1 })
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()

      const result = await pruneQueryIndexOperationalData({
        em,
        now,
        batchSize: 2,
        env: {},
        logger,
      })

      expect(result.moduleId).toBe(QUERY_INDEX_MODULE_ID)
      expect(result.errors).toEqual([])
      expect(result.totalAffected).toBe(3)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result.results).toEqual([
        expect.objectContaining({
          table: INDEXER_ERROR_LOGS_TABLE,
          action: 'delete',
          windowDays: 30,
          cutoff: expectedCutoff,
          affected: 3,
          batches: 2,
          disabled: false,
        }),
      ])
    })

    it('honors 0 opt-off without opening a transaction or enqueueing a continuation', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn(async () => 'should-not-queue')
      const logger = createSilentLogger()

      const result = await pruneQueryIndexOperationalData({
        em,
        env: { [INDEXER_ERROR_LOGS_RETENTION_ENV_VAR]: '0' },
        continuationQueue: { enqueue },
        logger,
      })

      expect(transactional).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(result.totalAffected).toBe(0)
      expect(result.continuationQueued).toBe(false)
      expect(result.results[0]).toMatchObject({
        table: INDEXER_ERROR_LOGS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
      })
    })

    it('enqueues a coalesced continuation on retention-prune when bounded batching has more rows', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 2 })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async () => 'job-qidx-1')
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }
      const logger = createSilentLogger()

      const result = await pruneQueryIndexOperationalData({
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
        { module: QUERY_INDEX_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${QUERY_INDEX_MODULE_ID}` } },
      )
    })

    it('stops on budget exhaustion and enqueues a continuation', async () => {
      let tick = 10_000
      const clock = () => tick
      const execute = jest.fn(async () => {
        tick += 35_000
        return { affectedRows: 2 }
      })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async () => 'job-qidx-budget')
      const logger = createSilentLogger()

      const result = await pruneQueryIndexOperationalData({
        em,
        batchSize: 2,
        budgetMs: 30_000,
        clock,
        env: {},
        continuationQueue: { enqueue },
        logger,
      })

      expect(result.results[0]?.budgetExhausted).toBe(true)
      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
    })
  })

  describe('registerQueryIndexRetentionSchedule', () => {
    it('exports registerRetentionSchedules alias and registers system cron schedule without isEnabled', async () => {
      expect(registerRetentionSchedules).toBe(registerQueryIndexRetentionSchedule)
      const register = jest.fn(async () => undefined)
      const afterCommit = jest.fn()
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: () => ({ register }),
      }

      const result = await registerQueryIndexRetentionSchedule(container, { afterCommit })

      expect(result).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(QUERY_INDEX_RETENTION_SCHEDULE_KEY),
        key: QUERY_INDEX_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      const [registration, txOptions] = register.mock.calls[0]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(QUERY_INDEX_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: QUERY_INDEX_MODULE_ID },
        sourceType: 'module',
        sourceModule: QUERY_INDEX_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(txOptions).toEqual({ afterCommit })
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const result = await registerQueryIndexRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(QUERY_INDEX_RETENTION_SCHEDULE_KEY),
        key: QUERY_INDEX_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
