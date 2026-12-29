/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DEFAULT_RETENTION_SCHEDULE_CRON,
  DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
  stableScheduleUuid,
  type RetentionScheduleContainer,
  type RetentionScheduleRegistration,
} from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import { Migration20261214231000_onboarding } from '../../migrations/Migration20261214231000_onboarding'
import {
  DEFAULT_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS,
  DEFAULT_ONBOARDING_REQUESTS_RETENTION_DAYS,
  ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR,
  ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE,
  ONBOARDING_MODULE_ID,
  ONBOARDING_REQUESTS_RETENTION_ENV_VAR,
  ONBOARDING_REQUESTS_TABLE,
  ONBOARDING_RETENTION_QUEUE,
  ONBOARDING_RETENTION_SCHEDULE_KEY,
  deleteExpiredOnboardingRequestsBatch,
  deleteStaleExistingAccountNoticesBatch,
  pruneOnboardingExistingAccountNotices,
  pruneOnboardingOperationalData,
  pruneOnboardingRequests,
  readOnboardingExistingAccountNoticesRetentionDays,
  readOnboardingRequestsRetentionDays,
  registerOnboardingRetentionSchedule,
} from '../retention'

function createTransactionalEmStub(affectedPerBatch: number[]) {
  const execute = jest.fn(async () => ({
    affectedRows: affectedPerBatch.shift() ?? 0,
  }))
  const txEm = { execute } as unknown as EntityManager
  const transactional = jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) => cb(txEm))
  const em = { transactional } as unknown as EntityManager
  return { em, transactional, execute }
}

function collectMigrationSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261214231000_onboarding.prototype,
  ) as Migration20261214231000_onboarding
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  migration[direction]()
  return statements
}

describe('onboarding operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
    jest.clearAllMocks()
  })

  describe('readOnboardingRequestsRetentionDays', () => {
    it('defaults to 7, accepts positive overrides, returns null on 0, and warns once without logging value on invalid input', () => {
      const warn = jest.fn()

      expect(readOnboardingRequestsRetentionDays({ env: {}, logger: { warn } })).toBe(
        DEFAULT_ONBOARDING_REQUESTS_RETENTION_DAYS,
      )
      expect(
        readOnboardingRequestsRetentionDays({
          env: { [ONBOARDING_REQUESTS_RETENTION_ENV_VAR]: '   ' },
          logger: { warn },
        }),
      ).toBe(DEFAULT_ONBOARDING_REQUESTS_RETENTION_DAYS)
      expect(
        readOnboardingRequestsRetentionDays({
          env: { [ONBOARDING_REQUESTS_RETENTION_ENV_VAR]: '14' },
          logger: { warn },
        }),
      ).toBe(14)
      expect(
        readOnboardingRequestsRetentionDays({
          env: { [ONBOARDING_REQUESTS_RETENTION_ENV_VAR]: '0' },
          logger: { warn },
        }),
      ).toBeNull()

      expect(
        readOnboardingRequestsRetentionDays({
          env: { [ONBOARDING_REQUESTS_RETENTION_ENV_VAR]: 'secret-bad-window' },
          logger: { warn },
        }),
      ).toBe(DEFAULT_ONBOARDING_REQUESTS_RETENTION_DAYS)
      expect(
        readOnboardingRequestsRetentionDays({
          env: { [ONBOARDING_REQUESTS_RETENTION_ENV_VAR]: '-5' },
          logger: { warn },
        }),
      ).toBe(DEFAULT_ONBOARDING_REQUESTS_RETENTION_DAYS)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(warn.mock.calls)).toContain(ONBOARDING_REQUESTS_RETENTION_ENV_VAR)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-bad-window')
    })
  })

  describe('deleteExpiredOnboardingRequestsBatch', () => {
    it('repeats the pending/expired status and expires_at cutoff predicate in both inner select and outer delete', async () => {
      const cutoff = new Date('2026-12-07T12:00:00.000Z')
      const execute = jest.fn(async () => ({ affectedRows: 3 }))
      const em = { execute } as unknown as EntityManager

      const deleted = await deleteExpiredOnboardingRequestsBatch(em, { cutoff, batchSize: 500 })

      expect(deleted).toBe(3)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, method] = execute.mock.calls[0] as [string, unknown[], string]
      expect(method).toBe('run')
      expect(params).toEqual([cutoff, 500, cutoff])
      const statusPredicates = sql.match(/status in \('pending', 'expired'\)/g) ?? []
      const expiresPredicates = sql.match(/expires_at < \?/g) ?? []
      expect(statusPredicates).toHaveLength(2)
      expect(expiresPredicates).toHaveLength(2)
      expect(sql).not.toContain("'completed'")
      expect(sql).not.toContain("'processing'")
    })
  })

  describe('pruneOnboardingRequests', () => {
    it('disables safely on env=0 without opening a transaction or enqueueing a continuation', async () => {
      const { em, transactional, execute } = createTransactionalEmStub([500])
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }
      const info = jest.fn()

      const result = await pruneOnboardingRequests({
        em,
        env: { [ONBOARDING_REQUESTS_RETENTION_ENV_VAR]: '0' },
        continuationQueue,
        logger: { info, warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        moduleId: ONBOARDING_MODULE_ID,
        table: ONBOARDING_REQUESTS_TABLE,
        action: 'delete',
        windowDays: null,
        cutoff: null,
        disabled: true,
        affected: 0,
        batches: 0,
        hasMore: false,
        continuationQueued: false,
      })
      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(continuationQueue.enqueue).not.toHaveBeenCalled()
      expect(info).toHaveBeenCalledTimes(1)
    })

    it('runs bounded transactional batches and enqueues one coalesced continuation when budget expires', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      let clockMs = 1_000
      const { em, transactional, execute } = createTransactionalEmStub([])
      execute
        .mockImplementationOnce(async () => {
          clockMs += 16_000
          return { affectedRows: 500 }
        })
        .mockImplementationOnce(async () => {
          clockMs += 16_000
          return { affectedRows: 500 }
        })
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

      const result = await pruneOnboardingRequests({
        em,
        now,
        batchSize: 500,
        budgetMs: 30_000,
        clock: () => clockMs,
        env: {},
        continuationQueue,
        logger,
      })

      expect(result).toMatchObject({
        moduleId: ONBOARDING_MODULE_ID,
        table: ONBOARDING_REQUESTS_TABLE,
        action: 'delete',
        windowDays: 7,
        affected: 1_000,
        batches: 2,
        budgetExhausted: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(result.cutoff).toEqual(new Date(now.getTime() - 7 * DAY_MS))
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(execute).toHaveBeenCalledTimes(2)
      expect(continuationQueue.enqueue).toHaveBeenCalledTimes(1)
      expect(continuationQueue.enqueue).toHaveBeenCalledWith(
        { module: ONBOARDING_MODULE_ID },
        { coalesce: { key: `${ONBOARDING_RETENTION_QUEUE}:${ONBOARDING_MODULE_ID}` } },
      )
      expect(logger.info).toHaveBeenCalledTimes(1)
    })

    it('stops cleanly without enqueueing a continuation when a batch returns fewer rows than batchSize', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const { em, transactional, execute } = createTransactionalEmStub([500, 12])
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }

      const result = await pruneOnboardingRequests({
        em,
        now,
        batchSize: 500,
        env: {},
        continuationQueue,
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        affected: 512,
        batches: 2,
        hasMore: false,
        continuationQueued: false,
      })
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(execute).toHaveBeenCalledTimes(2)
      expect(continuationQueue.enqueue).not.toHaveBeenCalled()
    })
  })

  describe('readOnboardingExistingAccountNoticesRetentionDays', () => {
    it('defaults to 1, accepts positive overrides, returns null on 0, and warns once without logging value on invalid input', () => {
      const warn = jest.fn()

      expect(readOnboardingExistingAccountNoticesRetentionDays({ env: {}, logger: { warn } })).toBe(
        DEFAULT_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS,
      )
      expect(
        readOnboardingExistingAccountNoticesRetentionDays({
          env: { [ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR]: '   ' },
          logger: { warn },
        }),
      ).toBe(DEFAULT_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS)
      expect(
        readOnboardingExistingAccountNoticesRetentionDays({
          env: { [ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR]: '3' },
          logger: { warn },
        }),
      ).toBe(3)
      expect(
        readOnboardingExistingAccountNoticesRetentionDays({
          env: { [ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR]: '0' },
          logger: { warn },
        }),
      ).toBeNull()

      expect(
        readOnboardingExistingAccountNoticesRetentionDays({
          env: { [ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR]: 'secret-bad-notice-window' },
          logger: { warn },
        }),
      ).toBe(DEFAULT_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(warn.mock.calls)).toContain(ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-bad-notice-window')
    })
  })

  describe('deleteStaleExistingAccountNoticesBatch', () => {
    it('repeats created_at, updated_at, and last_notice_sent_at cutoff predicates in both inner select and outer delete', async () => {
      const cutoff = new Date('2026-12-13T12:00:00.000Z')
      const execute = jest.fn(async () => ({ affectedRows: 2 }))
      const em = { execute } as unknown as EntityManager

      const deleted = await deleteStaleExistingAccountNoticesBatch(em, { cutoff, batchSize: 500 })

      expect(deleted).toBe(2)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, method] = execute.mock.calls[0] as [string, unknown[], string]
      expect(method).toBe('run')
      expect(params).toEqual([cutoff, cutoff, cutoff, 500, cutoff, cutoff, cutoff])
      expect(sql.match(/created_at < \?/g) ?? []).toHaveLength(2)
      expect(sql.match(/\(updated_at is null or updated_at < \?\)/g) ?? []).toHaveLength(2)
      expect(sql.match(/\(last_notice_sent_at is null or last_notice_sent_at < \?\)/g) ?? []).toHaveLength(2)
    })
  })

  describe('pruneOnboardingExistingAccountNotices', () => {
    it('disables safely on env=0 without opening a transaction', async () => {
      const { em, transactional, execute } = createTransactionalEmStub([10])
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }

      const result = await pruneOnboardingExistingAccountNotices({
        em,
        env: { [ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR]: '0' },
        continuationQueue,
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        moduleId: ONBOARDING_MODULE_ID,
        table: ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE,
        action: 'delete',
        windowDays: null,
        cutoff: null,
        disabled: true,
        affected: 0,
      })
      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(continuationQueue.enqueue).not.toHaveBeenCalled()
    })

    it('prunes stale notice rows using the 1-day default window', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const { em, transactional, execute } = createTransactionalEmStub([7])

      const result = await pruneOnboardingExistingAccountNotices({
        em,
        now,
        batchSize: 500,
        env: {},
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        moduleId: ONBOARDING_MODULE_ID,
        table: ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE,
        action: 'delete',
        windowDays: 1,
        affected: 7,
        batches: 1,
        hasMore: false,
      })
      expect(result.cutoff).toEqual(new Date(now.getTime() - DAY_MS))
      expect(transactional).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
    })
  })

  describe('pruneOnboardingOperationalData', () => {
    it('prunes both onboarding_requests and onboarding_existing_account_notices under one shared budget and coalesced continuation', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const { em, execute } = createTransactionalEmStub([2, 1])
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }

      const result = await pruneOnboardingOperationalData({
        em,
        now,
        batchSize: 2,
        maxBatches: 1,
        env: {},
        continuationQueue,
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })

      expect(result.errors).toEqual([])
      expect(result.totalAffected).toBe(3)
      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(result.results.map((entry) => ({ table: entry.table, affected: entry.affected }))).toEqual([
        { table: ONBOARDING_REQUESTS_TABLE, affected: 2 },
        { table: ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE, affected: 1 },
      ])
      expect(execute).toHaveBeenCalledTimes(2)
      expect(continuationQueue.enqueue).toHaveBeenCalledTimes(1)
    })
  })

  describe('registerOnboardingRetentionSchedule', () => {
    it('registers a system UTC cron schedule on retention-prune without isEnabled and preserves disabled state', async () => {
      const stored = new Map<string, RetentionScheduleRegistration & { isEnabled: boolean }>()
      const register = jest.fn(async (registration: RetentionScheduleRegistration & { isEnabled?: boolean }) => {
        const existing = stored.get(registration.id)
        const nextIsEnabled = registration.isEnabled !== undefined
          ? registration.isEnabled
          : (existing?.isEnabled ?? true)
        stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
      })
      const container: RetentionScheduleContainer = {
        hasRegistration: (name) => name === 'schedulerService',
        resolve: () => ({ register }),
      }

      const first = await registerOnboardingRetentionSchedule(container)
      expect(first).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(ONBOARDING_RETENTION_SCHEDULE_KEY),
        key: ONBOARDING_RETENTION_SCHEDULE_KEY,
        queue: ONBOARDING_RETENTION_QUEUE,
      })
      expect('isEnabled' in register.mock.calls[0][0]).toBe(false)
      expect(register.mock.calls[0][0]).toMatchObject({
        id: stableScheduleUuid(ONBOARDING_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: DEFAULT_RETENTION_SCHEDULE_CRON,
        timezone: DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
        targetType: 'queue',
        targetQueue: ONBOARDING_RETENTION_QUEUE,
        targetPayload: { module: ONBOARDING_MODULE_ID },
        sourceType: 'module',
        sourceModule: ONBOARDING_MODULE_ID,
      })
      expect(stored.get(first.scheduleId)?.isEnabled).toBe(true)

      stored.get(first.scheduleId)!.isEnabled = false
      const em = { marker: 'tx' } as never
      const afterCommit = jest.fn()
      await registerOnboardingRetentionSchedule(container, { em, afterCommit })

      expect(stored.get(first.scheduleId)?.isEnabled).toBe(false)
      expect(register.mock.calls[1]?.[1]).toEqual({ em, afterCommit })
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const result = await registerOnboardingRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(ONBOARDING_RETENTION_SCHEDULE_KEY),
        key: ONBOARDING_RETENTION_SCHEDULE_KEY,
        queue: ONBOARDING_RETENTION_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })

  describe('Migration20261214231000_onboarding', () => {
    it('runs outside a transaction and builds the partial expires_at index concurrently with invalid-stub drop', () => {
      expect(Migration20261214231000_onboarding.prototype.isTransactional()).toBe(false)
      expect(collectMigrationSql('up')).toEqual([
        'drop index concurrently if exists "onboarding_requests_retention_expires_at_idx";',
        `create index concurrently "onboarding_requests_retention_expires_at_idx" on "onboarding_requests" ("expires_at") where "status" in ('pending', 'expired');`,
      ])
      expect(collectMigrationSql('down')).toEqual([
        'drop index concurrently if exists "onboarding_requests_retention_expires_at_idx";',
      ])
    })
  })
})
