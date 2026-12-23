import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  DAY_MS,
  resetRetentionWindowWarnings,
} from '@open-mercato/shared/lib/retention/windows'
import {
  DATA_SYNC_MODULE_ID,
  DATA_SYNC_RETENTION_SCHEDULE_KEY,
  DEFAULT_SYNC_RUNS_RETENTION_DAYS,
  deleteTerminalSyncRunsBatch,
  pruneDataSyncOperationalData,
  readSyncRunsRetentionDays,
  registerDataSyncRetentionSchedule,
  resetDataSyncRetentionContinuationQueueForTests,
  SYNC_RUNS_RETENTION_ENV_VAR,
  SYNC_RUNS_TABLE,
} from '../retention'

function createMockEm(execute: jest.Mock) {
  const transactional = jest.fn(async <T>(cb: (txEm: EntityManager) => Promise<T>) =>
    cb({ execute } as unknown as EntityManager),
  )
  return {
    em: {
      execute,
      transactional,
    } as unknown as EntityManager,
    transactional,
  }
}

describe('data_sync retention library', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
    resetDataSyncRetentionContinuationQueueForTests()
  })

  describe('environment window parsing', () => {
    it('defaults sync_runs to 90 days when unset or blank', () => {
      expect(readSyncRunsRetentionDays({ env: {} })).toBe(DEFAULT_SYNC_RUNS_RETENTION_DAYS)
      expect(readSyncRunsRetentionDays({ env: {} })).toBe(90)
      expect(readSyncRunsRetentionDays({ env: { [SYNC_RUNS_RETENTION_ENV_VAR]: '   ' } })).toBe(90)
    })

    it('accepts positive integer windows and disables pruning on 0', () => {
      expect(
        readSyncRunsRetentionDays({
          env: { [SYNC_RUNS_RETENTION_ENV_VAR]: '30' },
        }),
      ).toBe(30)
      expect(
        readSyncRunsRetentionDays({
          env: { [SYNC_RUNS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
    })

    it('falls back to 90 days and warns once per variable without logging raw env values', () => {
      const warn = jest.fn()
      const logger = { warn }
      const rawBadValue = 'secret-invalid-window-xyz'

      expect(
        readSyncRunsRetentionDays({
          env: { [SYNC_RUNS_RETENTION_ENV_VAR]: rawBadValue },
          logger,
        }),
      ).toBe(90)
      expect(
        readSyncRunsRetentionDays({
          env: { [SYNC_RUNS_RETENTION_ENV_VAR]: '-10' },
          logger,
        }),
      ).toBe(90)
      expect(
        readSyncRunsRetentionDays({
          env: { [SYNC_RUNS_RETENTION_ENV_VAR]: '90.5' },
          logger,
        }),
      ).toBe(90)

      expect(warn).toHaveBeenCalledTimes(1)
      const serialized = JSON.stringify(warn.mock.calls)
      expect(serialized).toContain(SYNC_RUNS_RETENTION_ENV_VAR)
      expect(serialized).not.toContain(rawBadValue)
    })
  })

  describe('bounded batch SQL builder', () => {
    it('deletes only terminal sync_runs older than cutoff (including soft-deleted) and repeats the full predicate on outer DELETE', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 17 })
      const cutoff = new Date('2026-09-15T00:00:00.000Z')

      const deleted = await deleteTerminalSyncRunsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(deleted).toBe(17)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0] as [string, unknown[], string]
      expect(mode).toBe('run')
      expect(sql).toMatch(/delete from sync_runs/i)
      expect(sql).toMatch(/select id from sync_runs/i)
      expect(sql).toMatch(/limit \?/i)
      const statusPredicates = sql.match(/status in \('completed', 'failed', 'cancelled'\)/gi) ?? []
      const agePredicates = sql.match(/updated_at < \?/gi) ?? []
      expect(statusPredicates).toHaveLength(2)
      expect(agePredicates).toHaveLength(2)
      expect(sql).not.toMatch(/deleted_at/i)
      expect(sql).not.toContain('pending')
      expect(sql).not.toContain('running')
      expect(sql).not.toContain('paused')
      expect(sql).not.toContain('sync_cursors')
      expect(sql).not.toContain('sync_mappings')
      expect(sql).not.toContain('sync_schedules')
      expect(params).toEqual([cutoff, 500, cutoff])
    })
  })

  describe('pruneDataSyncOperationalData', () => {
    it('runs the sync_runs rule with 90-day default, 500-row batch, and logs summary without ids or payloads', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 6 })
      const { em, transactional } = createMockEm(execute)
      const now = new Date('2026-12-14T03:00:00.000Z')
      const expectedCutoff = new Date(now.getTime() - 90 * DAY_MS)
      const info = jest.fn()
      const warn = jest.fn()
      const error = jest.fn()

      const result = await pruneDataSyncOperationalData({
        em,
        now,
        env: {},
        continuationQueue: null,
        logger: { info, warn, error },
      })

      expect(result.moduleId).toBe(DATA_SYNC_MODULE_ID)
      expect(result.totalAffected).toBe(6)
      expect(result.errors).toEqual([])
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(transactional).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledWith(
        expect.stringContaining('delete from sync_runs'),
        [expectedCutoff, DEFAULT_RETENTION_BATCH_SIZE, expectedCutoff],
        'run',
      )
      expect(info).toHaveBeenCalledTimes(1)
      expect(info.mock.calls[0]?.[1]).toMatchObject({
        moduleId: DATA_SYNC_MODULE_ID,
        table: SYNC_RUNS_TABLE,
        action: 'delete',
        windowDays: 90,
        cutoff: expectedCutoff.toISOString(),
        affected: 6,
        continuationQueued: false,
      })
    })

    it('honors 0 opt-off without opening a transaction or enqueueing a continuation', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn()

      const result = await pruneDataSyncOperationalData({
        em,
        env: { [SYNC_RUNS_RETENTION_ENV_VAR]: '0' },
        continuationQueue: { enqueue },
        logReport: false,
      })

      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(result.totalAffected).toBe(0)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(result.results[0]).toMatchObject({
        table: SYNC_RUNS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
        batches: 0,
      })
    })

    it('enqueues a single coalesced continuation when budget or maxBatches cap is hit', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 2 })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async (_payload: RetentionPrunePayload, _options?: unknown) => 'job-cont-1')

      let currentTime = 1_000
      const result = await pruneDataSyncOperationalData({
        em,
        batchSize: 2,
        budgetMs: 100,
        clock: () => {
          currentTime += 60
          return currentTime
        },
        env: {},
        continuationQueue: { enqueue },
        logReport: false,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: DATA_SYNC_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${DATA_SYNC_MODULE_ID}` } },
      )
    })
  })

  describe('registerDataSyncRetentionSchedule', () => {
    it('registers a system UTC daily cron schedule on retention-prune without setting isEnabled', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: (name: string) => {
          if (name === 'schedulerService') return { register }
          throw new Error(`unexpected resolve(${name})`)
        },
      }
      const txEm = {} as EntityManager
      const afterCommit = jest.fn()

      const res = await registerDataSyncRetentionSchedule(container, { em: txEm, afterCommit })

      expect(res).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(DATA_SYNC_RETENTION_SCHEDULE_KEY),
        key: DATA_SYNC_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration, txOptions] = register.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(DATA_SYNC_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: DATA_SYNC_MODULE_ID },
        sourceType: 'module',
        sourceModule: DATA_SYNC_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(txOptions).toEqual({ em: txEm, afterCommit })
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const res = await registerDataSyncRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(res).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(DATA_SYNC_RETENTION_SCHEDULE_KEY),
        key: DATA_SYNC_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
