import type { EntityManager } from '@mikro-orm/postgresql'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_PUSH_NOTIFICATION_DELIVERIES_RETENTION_DAYS,
  deleteExpiredPushNotificationDeliveriesBatch,
  prunePushNotificationsOperationalData,
  PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR,
  PUSH_NOTIFICATION_DELIVERIES_TABLE,
  PUSH_NOTIFICATIONS_MODULE_ID,
  PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
  readPushNotificationDeliveriesRetentionDays,
  registerPushNotificationsRetentionSchedule,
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

describe('push_notifications operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('window env resolution', () => {
    it('defaults to 30 days when unset or blank', () => {
      expect(readPushNotificationDeliveriesRetentionDays({ env: {} })).toBe(
        DEFAULT_PUSH_NOTIFICATION_DELIVERIES_RETENTION_DAYS,
      )
      expect(
        readPushNotificationDeliveriesRetentionDays({
          env: { [PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR]: '   ' },
        }),
      ).toBe(30)
    })

    it('treats 0 as explicit opt-off (null) and accepts positive integers', () => {
      expect(
        readPushNotificationDeliveriesRetentionDays({
          env: { [PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
      expect(
        readPushNotificationDeliveriesRetentionDays({
          env: { [PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR]: '14' },
        }),
      ).toBe(14)
    })

    it('falls back to 30 days and warns once without logging raw invalid values', () => {
      const logger = createSilentLogger()
      expect(
        readPushNotificationDeliveriesRetentionDays({
          env: { [PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR]: 'bad-push-window' },
          logger,
        }),
      ).toBe(30)
      expect(
        readPushNotificationDeliveriesRetentionDays({
          env: { [PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR]: '-5' },
          logger,
        }),
      ).toBe(30)
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('bad-push-window')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          envVar: PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR,
          defaultValue: 30,
        }),
      )
    })
  })

  describe('batched delete statement', () => {
    it('repeats terminal-status and updated_at predicate on both subquery and outer DELETE', async () => {
      const execute = jest.fn(async () => ({ affectedRows: 7 }))
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const affected = await deleteExpiredPushNotificationDeliveriesBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(affected).toBe(7)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0]
      expect(sql).toContain('delete from push_notification_deliveries')
      expect(sql).toContain('select id from push_notification_deliveries')
      expect(sql.match(/status in \('sent', 'failed', 'skipped', 'expired'\)/g)).toHaveLength(2)
      expect(sql.match(/updated_at < \?/g)).toHaveLength(2)
      expect(sql).not.toContain('pending')
      expect(sql).not.toContain('sending')
      expect(sql).not.toContain('created_at')
      expect(params).toEqual([cutoff, 500, cutoff])
      expect(mode).toBe('run')
    })
  })

  describe('prunePushNotificationsOperationalData', () => {
    it('prunes terminal deliveries in bounded per-statement transactions with 30-day default cutoff', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const expectedCutoff = new Date(now.getTime() - 30 * DAY_MS)
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 1 })
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()

      const result = await prunePushNotificationsOperationalData({
        em,
        now,
        batchSize: 2,
        env: {},
        logger,
      })

      expect(result.moduleId).toBe(PUSH_NOTIFICATIONS_MODULE_ID)
      expect(result.errors).toEqual([])
      expect(result.totalAffected).toBe(3)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result.results).toEqual([
        expect.objectContaining({
          table: PUSH_NOTIFICATION_DELIVERIES_TABLE,
          action: 'delete',
          windowDays: 30,
          cutoff: expectedCutoff,
          affected: 3,
          batches: 2,
          disabled: false,
        }),
      ])
      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.info).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          moduleId: PUSH_NOTIFICATIONS_MODULE_ID,
          table: PUSH_NOTIFICATION_DELIVERIES_TABLE,
          windowDays: 30,
          affected: 3,
          continuationQueued: false,
        }),
      )
    })

    it('honors 0 opt-off without opening a transaction or enqueueing a continuation', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn(async () => 'should-not-run')
      const logger = createSilentLogger()

      const result = await prunePushNotificationsOperationalData({
        em,
        env: { [PUSH_NOTIFICATION_DELIVERIES_RETENTION_ENV_VAR]: '0' },
        continuationQueue: { enqueue },
        logger,
      })

      expect(transactional).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(result.totalAffected).toBe(0)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(result.results[0]).toMatchObject({
        table: PUSH_NOTIFICATION_DELIVERIES_TABLE,
        disabled: true,
        windowDays: null,
        cutoff: null,
        affected: 0,
      })
    })

    it('enqueues a coalesced continuation on retention-prune when bounded batching has more rows', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 2 })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async () => 'job-push-ret-1')
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }
      const logger = createSilentLogger()

      const result = await prunePushNotificationsOperationalData({
        em,
        batchSize: 2,
        maxBatches: 1,
        env: {},
        continuationQueue,
        logger,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(result.results[0]?.maxBatchesReached).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: PUSH_NOTIFICATIONS_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${PUSH_NOTIFICATIONS_MODULE_ID}` } },
      )
    })

    it('stops on budget exhaustion and enqueues a coalesced continuation', async () => {
      let ticks = 0
      const clock = () => {
        ticks += 1
        // 1: run start, 2: budget start, 3: batch 0 remainingMs, 4: isExhausted after batch 0
        return ticks >= 4 ? 35_000 : 0
      }
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 2 })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async () => 'job-push-ret-budget')
      const logger = createSilentLogger()

      const result = await prunePushNotificationsOperationalData({
        em,
        batchSize: 2,
        budgetMs: 30_000,
        clock,
        env: {},
        continuationQueue: { enqueue },
        logger,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(result.results[0]?.budgetExhausted).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
    })
  })

  describe('registerPushNotificationsRetentionSchedule', () => {
    it('registers system cron schedule on shared retention-prune queue without isEnabled and forwards transaction options', async () => {
      const register = jest.fn(async () => undefined)
      const afterCommit = jest.fn()
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: () => ({ register }),
      }

      const result = await registerPushNotificationsRetentionSchedule(container, { afterCommit })

      expect(result).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY),
        key: PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      const [registration, txOptions] = register.mock.calls[0]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: PUSH_NOTIFICATIONS_MODULE_ID },
        sourceType: 'module',
        sourceModule: PUSH_NOTIFICATIONS_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(txOptions).toEqual({ afterCommit })
    })

    it('returns scheduler_unavailable without resolving when schedulerService is not registered', async () => {
      const resolve = jest.fn()
      const result = await registerPushNotificationsRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY),
        key: PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
