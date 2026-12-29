import type { EntityManager } from '@mikro-orm/postgresql'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_PROGRESS_JOBS_RETENTION_DAYS,
  deleteTerminalProgressJobsBatch,
  PROGRESS_JOBS_RETENTION_ENV_VAR,
  PROGRESS_JOBS_TABLE,
  PROGRESS_MODULE_ID,
  PROGRESS_RETENTION_SCHEDULE_KEY,
  pruneProgressOperationalData,
  readProgressJobsRetentionDays,
  registerProgressRetentionSchedule,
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

describe('progress operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('window env resolution', () => {
    it('defaults progress_jobs retention window to 90 days when unset or blank', () => {
      expect(readProgressJobsRetentionDays({ env: {} })).toBe(DEFAULT_PROGRESS_JOBS_RETENTION_DAYS)
      expect(readProgressJobsRetentionDays({ env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: '   ' } })).toBe(90)
      expect(readProgressJobsRetentionDays({ env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: '' } })).toBe(90)
    })

    it('treats 0 as explicit opt-off (null) and accepts positive integers', () => {
      expect(readProgressJobsRetentionDays({ env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: '0' } })).toBeNull()
      expect(readProgressJobsRetentionDays({ env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: '14' } })).toBe(14)
      expect(readProgressJobsRetentionDays({ env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: '365' } })).toBe(365)
    })

    it('falls back to default and warns once without logging raw invalid values', () => {
      const logger = createSilentLogger()
      expect(
        readProgressJobsRetentionDays({
          env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: 'secret-bad-val' },
          logger,
        }),
      ).toBe(90)
      expect(
        readProgressJobsRetentionDays({
          env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: '-10' },
          logger,
        }),
      ).toBe(90)
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-bad-val')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          envVar: PROGRESS_JOBS_RETENTION_ENV_VAR,
          defaultValue: 90,
        }),
      )
    })
  })

  describe('batched delete statement', () => {
    it('repeats terminal statuses, finished_at cutoff, and child not-exists predicate on outer delete', async () => {
      const execute = jest.fn(async () => [
        { parent_job_id: null },
        { parent_job_id: 'parent-1' },
      ])
      const cutoff = new Date('2026-09-15T00:00:00.000Z')

      const result = await deleteTerminalProgressJobsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(result).toEqual({ affected: 2, deletedChildRows: true })
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0] as [string, unknown[], string]
      expect(mode).toBe('all')
      expect(params).toEqual([cutoff, 500, cutoff])
      const normalizedSql = sql.replace(/\s+/g, ' ').toLowerCase()
      expect(normalizedSql).toContain('delete from progress_jobs')
      expect(normalizedSql).toContain("cand.status in ('completed', 'failed', 'cancelled')")
      expect(normalizedSql).toContain("p.status in ('completed', 'failed', 'cancelled')")
      expect(normalizedSql).toContain('cand.finished_at is not null and cand.finished_at < ?')
      expect(normalizedSql).toContain('p.finished_at is not null and p.finished_at < ?')
      expect(normalizedSql).toContain('not exists ( select 1 from progress_jobs as child where child.parent_job_id = cand.id )')
      expect(normalizedSql).toContain('not exists ( select 1 from progress_jobs as child where child.parent_job_id = p.id )')
      expect(normalizedSql).toContain('returning p.parent_job_id')
    })

    it('reports deletedChildRows=false when only root rows are deleted', async () => {
      const execute = jest.fn(async () => [{ parent_job_id: null }])
      const result = await deleteTerminalProgressJobsBatch(
        { execute } as unknown as EntityManager,
        { cutoff: new Date('2026-09-15T00:00:00.000Z'), batchSize: 500 },
      )
      expect(result).toEqual({ affected: 1, deletedChildRows: false })
    })
  })

  describe('pruneProgressOperationalData', () => {
    it('drains child rows then newly unblocked parent rows in the same run', async () => {
      const execute = jest
        .fn()
        // Batch 1 deletes 1 child row (short batch, but parent_job_id != null -> continue)
        .mockResolvedValueOnce([{ parent_job_id: 'parent-1' }])
        // Batch 2 deletes the unblocked root parent row (parent_job_id == null -> done)
        .mockResolvedValueOnce([{ parent_job_id: null }])
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()
      const now = new Date('2026-12-14T12:00:00.000Z')

      const result = await pruneProgressOperationalData({
        em,
        now,
        env: {},
        batchSize: 500,
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result.moduleId).toBe(PROGRESS_MODULE_ID)
      expect(result.totalAffected).toBe(2)
      expect(result.totalBatches).toBe(2)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(result.errors).toEqual([])
      expect(result.results[0]).toMatchObject({
        table: PROGRESS_JOBS_TABLE,
        action: 'delete',
        windowDays: 90,
        cutoff: new Date(now.getTime() - 90 * DAY_MS),
        disabled: false,
        affected: 2,
        batches: 2,
      })
      expect(logger.info).toHaveBeenCalledTimes(1)
    })

    it('stops immediately on a short batch when no child rows were deleted', async () => {
      const execute = jest.fn().mockResolvedValueOnce([{ parent_job_id: null }, { parent_job_id: null }])
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()

      const result = await pruneProgressOperationalData({
        em,
        env: {},
        batchSize: 500,
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(1)
      expect(result.totalAffected).toBe(2)
      expect(result.hasMore).toBe(false)
    })

    it('skips DB work cleanly when OM_PROGRESS_PROGRESS_JOBS_RETENTION_DAYS=0', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()
      const enqueue = jest.fn(async () => 'job-id')
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }

      const result = await pruneProgressOperationalData({
        em,
        env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: '0' },
        continuationQueue,
        logger,
      })

      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(result.totalAffected).toBe(0)
      expect(result.hasMore).toBe(false)
      expect(result.results[0]).toMatchObject({
        table: PROGRESS_JOBS_TABLE,
        windowDays: null,
        cutoff: null,
        disabled: true,
      })
    })

    it('enqueues one coalesced continuation when budget or maxBatches is exhausted with remaining rows', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce([{ parent_job_id: null }, { parent_job_id: null }])
      const { em } = createMockEm(execute)
      const logger = createSilentLogger()
      const enqueue = jest.fn(async () => 'cont-job-1')
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }

      const result = await pruneProgressOperationalData({
        em,
        env: { [PROGRESS_JOBS_RETENTION_ENV_VAR]: '90' },
        batchSize: 2,
        maxBatches: 1,
        continuationQueue,
        logger,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: PROGRESS_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${PROGRESS_MODULE_ID}` } },
      )
    })

    it('enqueues one coalesced continuation when time budget expires right after deleting child rows', async () => {
      let nowMs = 1_000
      const clock = () => nowMs
      const execute = jest.fn(async () => {
        nowMs += 31_000
        return [{ parent_job_id: 'parent-1' }]
      })
      const { em } = createMockEm(execute)
      const logger = createSilentLogger()
      const enqueue = jest.fn(async () => 'cont-job-budget')
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }

      const result = await pruneProgressOperationalData({
        em,
        env: {},
        batchSize: 500,
        budgetMs: 30_000,
        clock,
        continuationQueue,
        logger,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(result.results[0]?.budgetExhausted).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: PROGRESS_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${PROGRESS_MODULE_ID}` } },
      )
    })
  })

  describe('registerProgressRetentionSchedule', () => {
    it('registers system daily UTC cron schedule omitting isEnabled and forwards tx options', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: <T = unknown>(name: string) => {
          if (name === 'schedulerService') return { register } as unknown as T
          throw new Error(`unexpected resolve(${name})`)
        },
      }
      const fakeEm = {} as EntityManager
      const afterCommit = jest.fn()

      const res = await registerProgressRetentionSchedule(container, { em: fakeEm, afterCommit })

      expect(res).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(PROGRESS_RETENTION_SCHEDULE_KEY),
        key: PROGRESS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration, txOptions] = register.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(PROGRESS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: PROGRESS_MODULE_ID },
        sourceType: 'module',
        sourceModule: PROGRESS_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(txOptions).toEqual({ em: fakeEm, afterCommit })
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const res = await registerProgressRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })
      expect(res).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(PROGRESS_RETENTION_SCHEDULE_KEY),
        key: PROGRESS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
