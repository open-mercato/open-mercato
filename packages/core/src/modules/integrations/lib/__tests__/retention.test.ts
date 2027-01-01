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
import { Migration20261214220000_integrations } from '../../migrations/Migration20261214220000_integrations'
import {
  DEFAULT_INTEGRATION_CREDENTIALS_RETENTION_HOURS,
  DEFAULT_INTEGRATION_LOGS_RETENTION_DAYS,
  INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
  INTEGRATION_CREDENTIALS_PRUNER_SCHEDULE_KEY,
  INTEGRATION_CREDENTIALS_RETENTION_ENV_VAR,
  INTEGRATION_CREDENTIALS_TABLE,
  INTEGRATION_LOG_PRUNER_QUEUE,
  INTEGRATION_LOG_PRUNER_SCHEDULE_KEY,
  INTEGRATION_LOGS_RETENTION_ENV_VAR,
  INTEGRATION_LOGS_TABLE,
  INTEGRATIONS_MODULE_ID,
  integrationLogPrunerCoalesceKey,
  parseIntegrationLogPrunerPayload,
  pruneIntegrationLogs,
  pruneOrphanedIntegrationCredentials,
  readIntegrationCredentialsRetentionHours,
  readIntegrationLogsRetentionDays,
  registerIntegrationsRetentionSchedule,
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
    Migration20261214220000_integrations.prototype,
  ) as Migration20261214220000_integrations
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  migration[direction]()
  return statements
}

describe('integrations operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
    jest.clearAllMocks()
  })

  describe('parseIntegrationLogPrunerPayload', () => {
    it('accepts an empty system payload and scheduler-enveloped system payloads', () => {
      expect(parseIntegrationLogPrunerPayload({})).toEqual({ kind: 'system' })
      expect(
        parseIntegrationLogPrunerPayload({
          tenantId: null,
          organizationId: null,
          _idempotencyKey: 'scheduler-abc-123',
        }),
      ).toEqual({ kind: 'system' })
    })

    it('accepts legacy scoped payloads with positive retentionDays and complete scope', () => {
      expect(
        parseIntegrationLogPrunerPayload({
          retentionDays: 14,
          scope: { organizationId: 'org-1', tenantId: 'tenant-1' },
        }),
      ).toEqual({
        kind: 'scoped',
        retentionDays: 14,
        scope: { organizationId: 'org-1', tenantId: 'tenant-1' },
      })

      expect(
        parseIntegrationLogPrunerPayload({
          retentionDays: 0.5,
          scope: { organizationId: 'org-1', tenantId: 'tenant-1' },
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          _idempotencyKey: 'scheduler-legacy-1',
        }),
      ).toEqual({
        kind: 'scoped',
        retentionDays: 0.5,
        scope: { organizationId: 'org-1', tenantId: 'tenant-1' },
      })
    })

    it('rejects partial scopes, missing pairs, non-positive windows, and unknown fields', () => {
      const invalidPayloads: unknown[] = [
        null,
        undefined,
        'invalid',
        { scope: { organizationId: 'org-1' } },
        { scope: { tenantId: 'tenant-1' } },
        { retentionDays: 30, scope: { organizationId: 'org-1' } },
        { retentionDays: 30, scope: { tenantId: 'tenant-1' } },
        { retentionDays: 30, scope: { organizationId: '   ', tenantId: 'tenant-1' } },
        { retentionDays: 30, scope: { organizationId: 'org-1', tenantId: '' } },
        { retentionDays: 30 },
        { scope: { organizationId: 'org-1', tenantId: 'tenant-1' } },
        { retentionDays: 0, scope: { organizationId: 'org-1', tenantId: 'tenant-1' } },
        { retentionDays: -7, scope: { organizationId: 'org-1', tenantId: 'tenant-1' } },
        { retentionDays: Number.NaN, scope: { organizationId: 'org-1', tenantId: 'tenant-1' } },
        { tenantId: 'tenant-1', organizationId: null },
        { tenantId: null, organizationId: 'org-1' },
        { extra: true },
      ]

      for (const payload of invalidPayloads) {
        expect(() => parseIntegrationLogPrunerPayload(payload)).toThrow()
      }
    })
  })

  describe('readIntegrationLogsRetentionDays', () => {
    it('defaults to 30, returns null on 0, and warns once without value on invalid input', () => {
      const warn = jest.fn()

      expect(readIntegrationLogsRetentionDays({ env: {}, logger: { warn } })).toBe(
        DEFAULT_INTEGRATION_LOGS_RETENTION_DAYS,
      )
      expect(
        readIntegrationLogsRetentionDays({
          env: { [INTEGRATION_LOGS_RETENTION_ENV_VAR]: '14' },
          logger: { warn },
        }),
      ).toBe(14)
      expect(
        readIntegrationLogsRetentionDays({
          env: { [INTEGRATION_LOGS_RETENTION_ENV_VAR]: '0' },
          logger: { warn },
        }),
      ).toBeNull()

      expect(
        readIntegrationLogsRetentionDays({
          env: { [INTEGRATION_LOGS_RETENTION_ENV_VAR]: 'secret-bad-value' },
          logger: { warn },
        }),
      ).toBe(DEFAULT_INTEGRATION_LOGS_RETENTION_DAYS)
      expect(
        readIntegrationLogsRetentionDays({
          env: { [INTEGRATION_LOGS_RETENTION_ENV_VAR]: 'another-bad-value' },
          logger: { warn },
        }),
      ).toBe(DEFAULT_INTEGRATION_LOGS_RETENTION_DAYS)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(warn.mock.calls)).toContain(INTEGRATION_LOGS_RETENTION_ENV_VAR)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-bad-value')
    })
  })

  describe('integrationLogPrunerCoalesceKey', () => {
    it('coalesces system ticks by queue name and legacy runs by tenant, org, and window', () => {
      expect(integrationLogPrunerCoalesceKey({})).toBe(INTEGRATION_LOG_PRUNER_QUEUE)
      expect(
        integrationLogPrunerCoalesceKey({
          retentionDays: 14,
          scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
        }),
      ).toBe(`${INTEGRATION_LOG_PRUNER_QUEUE}:tenant-1:org-1:14`)
      expect(integrationLogPrunerCoalesceKey(null)).toBeNull()
    })
  })

  describe('pruneIntegrationLogs', () => {
    it('disables safely on env=0 without opening a transaction or enqueueing a continuation', async () => {
      const { em, transactional, execute } = createTransactionalEmStub([500])
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }
      const info = jest.fn()

      const result = await pruneIntegrationLogs({
        em,
        env: { [INTEGRATION_LOGS_RETENTION_ENV_VAR]: '0' },
        continuationQueue,
        logger: { info, warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        moduleId: INTEGRATIONS_MODULE_ID,
        table: INTEGRATION_LOGS_TABLE,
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
      const { em, transactional, execute } = createTransactionalEmStub([500, 500, 500])
      execute.mockImplementationOnce(async () => {
        clockMs += 16_000
        return { affectedRows: 500 }
      }).mockImplementationOnce(async () => {
        clockMs += 16_000
        return { affectedRows: 500 }
      })
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

      const result = await pruneIntegrationLogs({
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
        moduleId: INTEGRATIONS_MODULE_ID,
        table: INTEGRATION_LOGS_TABLE,
        windowDays: 30,
        affected: 1_000,
        batches: 2,
        budgetExhausted: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(result.cutoff).toEqual(new Date(now.getTime() - 30 * DAY_MS))
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(execute).toHaveBeenCalledTimes(2)
      expect(execute.mock.calls[0]?.[2]).toBe('run')
      expect(continuationQueue.enqueue).toHaveBeenCalledTimes(1)
      expect(continuationQueue.enqueue).toHaveBeenCalledWith(
        {},
        { coalesce: { key: INTEGRATION_LOG_PRUNER_QUEUE } },
      )
    })

    it('preserves explicit scope and retentionDays for legacy payloads and coalesces scoped continuations', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const { em, transactional, execute } = createTransactionalEmStub([10, 10])
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }
      const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }

      const result = await pruneIntegrationLogs({
        em,
        scope,
        retentionDays: 7,
        now,
        batchSize: 10,
        maxBatches: 1,
        env: { [INTEGRATION_LOGS_RETENTION_ENV_VAR]: '0' },
        continuationQueue,
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        windowDays: 7,
        disabled: false,
        affected: 10,
        batches: 1,
        maxBatchesReached: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(result.cutoff).toEqual(new Date(now.getTime() - 7 * DAY_MS))
      expect(transactional).toHaveBeenCalledTimes(1)
      expect(execute.mock.calls[0]?.[1]).toEqual([
        'org-1',
        'tenant-1',
        new Date(now.getTime() - 7 * DAY_MS),
        10,
        'org-1',
        'tenant-1',
        new Date(now.getTime() - 7 * DAY_MS),
      ])
      expect(continuationQueue.enqueue).toHaveBeenCalledWith(
        { retentionDays: 7, scope },
        { coalesce: { key: `${INTEGRATION_LOG_PRUNER_QUEUE}:tenant-1:org-1:7` } },
      )
    })
  })

  describe('registerIntegrationsRetentionSchedule', () => {
    it('registers a system UTC cron schedule on integration-log-pruner without isEnabled and preserves disabled state', async () => {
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

      const first = await registerIntegrationsRetentionSchedule(container)
      expect(first).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(INTEGRATION_LOG_PRUNER_SCHEDULE_KEY),
        key: INTEGRATION_LOG_PRUNER_SCHEDULE_KEY,
        queue: INTEGRATION_LOG_PRUNER_QUEUE,
      })
      expect('isEnabled' in register.mock.calls[0][0]).toBe(false)
      expect(register.mock.calls[0][0]).toMatchObject({
        id: stableScheduleUuid(INTEGRATION_LOG_PRUNER_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: DEFAULT_RETENTION_SCHEDULE_CRON,
        timezone: DEFAULT_RETENTION_SCHEDULE_TIMEZONE,
        targetType: 'queue',
        targetQueue: INTEGRATION_LOG_PRUNER_QUEUE,
        targetPayload: {},
        sourceType: 'module',
        sourceModule: INTEGRATIONS_MODULE_ID,
      })
      expect(stored.get(first.scheduleId)?.isEnabled).toBe(true)

      // Administrator disables the schedule; subsequent registration must keep it disabled.
      stored.get(first.scheduleId)!.isEnabled = false
      const em = { marker: 'tx' } as never
      const afterCommit = jest.fn()
      await registerIntegrationsRetentionSchedule(container, { em, afterCommit })

      expect(stored.get(first.scheduleId)?.isEnabled).toBe(false)
      expect(register.mock.calls[2]?.[1]).toEqual({ em, afterCommit })
      expect(register.mock.calls[1]?.[0]).toMatchObject({
        id: stableScheduleUuid(INTEGRATION_CREDENTIALS_PRUNER_SCHEDULE_KEY),
        targetQueue: INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
        targetPayload: {},
        sourceModule: INTEGRATIONS_MODULE_ID,
      })
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const result = await registerIntegrationsRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(INTEGRATION_LOG_PRUNER_SCHEDULE_KEY),
        key: INTEGRATION_LOG_PRUNER_SCHEDULE_KEY,
        queue: INTEGRATION_LOG_PRUNER_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })

  describe('readIntegrationCredentialsRetentionHours & pruneOrphanedIntegrationCredentials', () => {
    it('defaults to 1 hour, disables on 0, and warns once without value on invalid input', () => {
      const warn = jest.fn()
      expect(readIntegrationCredentialsRetentionHours({ env: {}, logger: { warn } })).toBe(
        DEFAULT_INTEGRATION_CREDENTIALS_RETENTION_HOURS,
      )
      expect(
        readIntegrationCredentialsRetentionHours({
          env: { [INTEGRATION_CREDENTIALS_RETENTION_ENV_VAR]: '4' },
          logger: { warn },
        }),
      ).toBe(4)
      expect(
        readIntegrationCredentialsRetentionHours({
          env: { [INTEGRATION_CREDENTIALS_RETENTION_ENV_VAR]: '0' },
          logger: { warn },
        }),
      ).toBeNull()
      expect(
        readIntegrationCredentialsRetentionHours({
          env: { [INTEGRATION_CREDENTIALS_RETENTION_ENV_VAR]: 'secret-bad-hours' },
          logger: { warn },
        }),
      ).toBe(DEFAULT_INTEGRATION_CREDENTIALS_RETENTION_HOURS)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-bad-hours')
    })

    it('disables safely on env=0 without touching the database or calling the channel purger', async () => {
      const { em, transactional, execute } = createTransactionalEmStub([5])
      const purgeOrphanedChannelCredentials = jest.fn(async () => 3)
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }

      const result = await pruneOrphanedIntegrationCredentials({
        em,
        env: { [INTEGRATION_CREDENTIALS_RETENTION_ENV_VAR]: '0' },
        purgeOrphanedChannelCredentials,
        continuationQueue,
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        moduleId: INTEGRATIONS_MODULE_ID,
        table: INTEGRATION_CREDENTIALS_TABLE,
        disabled: true,
        affected: 0,
      })
      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(purgeOrphanedChannelCredentials).not.toHaveBeenCalled()
      expect(continuationQueue.enqueue).not.toHaveBeenCalled()
    })

    it('hard-deletes expired soft-deleted rows inside a transaction and delegates orphaned channel credentials outside the transaction', async () => {
      const now = new Date('2026-12-27T12:00:00.000Z')
      const { em, transactional, execute } = createTransactionalEmStub([2])
      const purgeOrphanedChannelCredentials = jest.fn(async () => 3)

      const result = await pruneOrphanedIntegrationCredentials({
        em,
        now,
        batchSize: 10,
        env: {},
        purgeOrphanedChannelCredentials,
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        moduleId: INTEGRATIONS_MODULE_ID,
        table: INTEGRATION_CREDENTIALS_TABLE,
        disabled: false,
        affected: 5,
        batches: 1,
        hasMore: false,
      })
      expect(transactional).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(purgeOrphanedChannelCredentials).toHaveBeenCalledWith(
        expect.objectContaining({
          em,
          cutoff: new Date('2026-12-27T11:00:00.000Z'),
          batchSize: 8,
          now,
        }),
      )
    })

    it('threads keyset cursor across batches and halts cleanly when deferred rows make zero forward progress', async () => {
      const now = new Date('2026-12-27T12:00:00.000Z')
      const { em } = createTransactionalEmStub([0, 0, 0])
      const continuationQueue = { enqueue: jest.fn(async () => undefined) }
      const cursor1 = { updatedAt: '2026-12-27T10:00:00.000Z', id: '11111111-1111-4111-8111-111111111111' }
      const purgeOrphanedChannelCredentials = jest
        .fn()
        .mockResolvedValueOnce({ affected: 0, scanned: 25, hasMore: true, nextCursor: cursor1 })
        .mockResolvedValueOnce({ affected: 2, scanned: 2, hasMore: false })

      const result = await pruneOrphanedIntegrationCredentials({
        em,
        now,
        batchSize: 25,
        env: {},
        purgeOrphanedChannelCredentials,
        continuationQueue,
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })

      expect(result).toMatchObject({
        affected: 2,
        scanned: 27,
        batches: 2,
        hasMore: false,
        continuationQueued: false,
      })
      expect(purgeOrphanedChannelCredentials).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ cursor: null }),
      )
      expect(purgeOrphanedChannelCredentials).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ cursor: cursor1 }),
      )
      expect(continuationQueue.enqueue).not.toHaveBeenCalled()

      // Non-advancing cursor with zero deletions must stop immediately instead of spinning.
      const stuckPurger = jest.fn(async () => ({
        affected: 0,
        scanned: 25,
        hasMore: true,
        nextCursor: null,
      }))
      const stuckResult = await pruneOrphanedIntegrationCredentials({
        em,
        now,
        batchSize: 25,
        env: {},
        purgeOrphanedChannelCredentials: stuckPurger,
        continuationQueue,
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      })
      expect(stuckResult).toMatchObject({
        affected: 0,
        batches: 1,
        hasMore: false,
        continuationQueued: false,
      })
      expect(stuckPurger).toHaveBeenCalledTimes(1)
    })
  })

  describe('Migration20261214220000_integrations', () => {
    it('runs outside a transaction and builds the created_at index concurrently with invalid-stub drop', () => {
      expect(Migration20261214220000_integrations.prototype.isTransactional()).toBe(false)
      expect(collectMigrationSql('up')).toEqual([
        'drop index concurrently if exists "integration_logs_created_at_idx";',
        'create index concurrently "integration_logs_created_at_idx" on "integration_logs" ("created_at");',
      ])
      expect(collectMigrationSql('down')).toEqual([
        'drop index concurrently if exists "integration_logs_created_at_idx";',
      ])
    })
  })
})
