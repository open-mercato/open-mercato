import type { EntityManager } from '@mikro-orm/postgresql'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  BUSINESS_RULES_MODULE_ID,
  BUSINESS_RULES_RETENTION_SCHEDULE_KEY,
  DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS,
  deleteExpiredRuleExecutionLogsBatch,
  pruneBusinessRulesOperationalData,
  readRuleExecutionLogsRetentionDays,
  registerBusinessRulesRetentionSchedule,
  RULE_EXECUTION_LOGS_RETENTION_ENV_VAR,
  RULE_EXECUTION_LOGS_TABLE,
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

describe('business_rules operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('window env resolution', () => {
    it('defaults to 30 days when unset or blank', () => {
      expect(readRuleExecutionLogsRetentionDays({ env: {} })).toBe(
        DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS,
      )
      expect(
        readRuleExecutionLogsRetentionDays({
          env: { [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: '   ' },
        }),
      ).toBe(30)
    })

    it('treats 0 as explicit opt-off (null) and accepts positive integers', () => {
      expect(
        readRuleExecutionLogsRetentionDays({
          env: { [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
      expect(
        readRuleExecutionLogsRetentionDays({
          env: { [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: '14' },
        }),
      ).toBe(14)
    })

    it('falls back to default and warns once without logging raw invalid values', () => {
      const logger = createSilentLogger()
      expect(
        readRuleExecutionLogsRetentionDays({
          env: { [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: 'invalid-br-retention-secret' },
          logger,
        }),
      ).toBe(30)
      expect(
        readRuleExecutionLogsRetentionDays({
          env: { [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: '-5' },
          logger,
        }),
      ).toBe(30)
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('invalid-br-retention-secret')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          envVar: RULE_EXECUTION_LOGS_RETENTION_ENV_VAR,
          defaultValue: 30,
        }),
      )
    })
  })

  describe('batched delete statement', () => {
    it('repeats executed_at predicate on both subquery and outer DELETE without touching rule definition tables', async () => {
      const execute = jest.fn(async () => ({ affectedRows: 12 }))
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const affected = await deleteExpiredRuleExecutionLogsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(affected).toBe(12)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0]
      expect(sql).toContain('delete from rule_execution_logs')
      expect(sql).toContain('select id from rule_execution_logs')
      expect(sql.match(/executed_at < \?/g)).toHaveLength(2)
      expect(sql).not.toContain('business_rules')
      expect(sql).not.toContain('rule_sets')
      expect(sql).not.toContain('rule_set_members')
      expect(sql).not.toContain('execution_result')
      expect(params).toEqual([cutoff, 500, cutoff])
      expect(mode).toBe('run')
    })
  })

  describe('pruneBusinessRulesOperationalData', () => {
    it('runs bounded batches until a short batch and emits one summary report without row ids', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 3 })
        .mockResolvedValueOnce({ affectedRows: 1 })
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()
      const now = new Date('2026-12-14T12:00:00.000Z')

      const result = await pruneBusinessRulesOperationalData({
        em,
        now,
        batchSize: 3,
        env: {},
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result.moduleId).toBe(BUSINESS_RULES_MODULE_ID)
      expect(result.totalAffected).toBe(4)
      expect(result.totalBatches).toBe(2)
      expect(result.errors).toEqual([])
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(result.results).toEqual([
        expect.objectContaining({
          table: RULE_EXECUTION_LOGS_TABLE,
          action: 'delete',
          windowDays: 30,
          cutoff: new Date(now.getTime() - 30 * DAY_MS),
          disabled: false,
          affected: 4,
          batches: 2,
          hasMore: false,
          continuationQueued: false,
        }),
      ])
      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.info).toHaveBeenCalledWith(
        'Operational retention prune completed',
        expect.objectContaining({
          moduleId: BUSINESS_RULES_MODULE_ID,
          table: RULE_EXECUTION_LOGS_TABLE,
          windowDays: 30,
          affected: 4,
          continuationQueued: false,
        }),
      )
    })

    it('skips DB queries when env var is 0 (explicit opt-off)', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn()
      const logger = createSilentLogger()

      const result = await pruneBusinessRulesOperationalData({
        em,
        env: { [RULE_EXECUTION_LOGS_RETENTION_ENV_VAR]: '0' },
        continuationQueue: { enqueue },
        logger,
      })

      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(result.totalAffected).toBe(0)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(result.results[0]).toMatchObject({
        table: RULE_EXECUTION_LOGS_TABLE,
        windowDays: null,
        cutoff: null,
        disabled: true,
        affected: 0,
      })
    })

    it('enqueues one coalesced continuation when time budget is exhausted', async () => {
      let tick = 1000
      const execute = jest.fn(async () => {
        tick += 35_000
        return { affectedRows: 2 }
      })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async () => undefined)
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }

      const result = await pruneBusinessRulesOperationalData({
        em,
        batchSize: 2,
        budgetMs: 30_000,
        clock: () => tick,
        env: {},
        continuationQueue,
        logger: createSilentLogger(),
      })

      expect(result.totalAffected).toBe(2)
      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(result.results[0]?.budgetExhausted).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: BUSINESS_RULES_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${BUSINESS_RULES_MODULE_ID}` } },
      )
    })
  })

  describe('registerBusinessRulesRetentionSchedule', () => {
    it('registers system cron schedule omitting isEnabled and forwards transaction options', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: <T = unknown>(name: string) => {
          if (name === 'schedulerService') return { register } as T
          throw new Error(`unexpected resolve(${name})`)
        },
      }
      const fakeEm = {} as EntityManager
      const afterCommit = jest.fn()

      const res = await registerBusinessRulesRetentionSchedule(container, {
        em: fakeEm,
        afterCommit,
      })

      expect(res).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(BUSINESS_RULES_RETENTION_SCHEDULE_KEY),
        key: BUSINESS_RULES_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration, txOptions] = register.mock.calls[0]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(BUSINESS_RULES_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: BUSINESS_RULES_MODULE_ID },
        sourceType: 'module',
        sourceModule: BUSINESS_RULES_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(txOptions).toEqual({ em: fakeEm, afterCommit })
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const res = await registerBusinessRulesRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(res).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(BUSINESS_RULES_RETENTION_SCHEDULE_KEY),
        key: BUSINESS_RULES_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
