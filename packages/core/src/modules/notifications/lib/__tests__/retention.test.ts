import type { EntityManager } from '@mikro-orm/postgresql'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  DAY_MS,
  resetRetentionWindowWarnings,
} from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  DEFAULT_NOTIFICATIONS_RETENTION_DAYS,
  deleteExpiredOrResolvedNotificationsBatch,
  invalidateNotificationRetentionCaches,
  NOTIFICATIONS_MODULE_ID,
  NOTIFICATIONS_RETENTION_ENV_VAR,
  NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
  NOTIFICATIONS_TABLE,
  pruneNotificationsOperationalData,
  readNotificationsRetentionDays,
  registerNotificationsRetentionSchedule,
} from '../retention'
import { NOTIFICATION_RESOURCE_KIND } from '../routeHelpers'

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

function createMockEm(
  batches: Array<Array<{ tenant_id: string; organization_id: string | null }>>,
) {
  let index = 0
  const execute = jest.fn(async () => batches[index++] ?? [])
  const txEm = { execute } as unknown as EntityManager
  const transactional = jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) => cb(txEm))
  const em = {
    transactional,
    execute,
  } as unknown as EntityManager
  return { em, txEm, execute, transactional }
}

describe('notifications operational retention helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetRetentionWindowWarnings()
  })

  describe('readNotificationsRetentionDays', () => {
    it('defaults to 90 days when unset or blank', () => {
      expect(readNotificationsRetentionDays({ env: {} })).toBe(DEFAULT_NOTIFICATIONS_RETENTION_DAYS)
      expect(
        readNotificationsRetentionDays({ env: { [NOTIFICATIONS_RETENTION_ENV_VAR]: '   ' } }),
      ).toBe(90)
    })

    it('returns null when explicitly set to 0 (opt-off)', () => {
      expect(
        readNotificationsRetentionDays({ env: { [NOTIFICATIONS_RETENTION_ENV_VAR]: '0' } }),
      ).toBeNull()
    })

    it('parses valid positive integers', () => {
      expect(
        readNotificationsRetentionDays({ env: { [NOTIFICATIONS_RETENTION_ENV_VAR]: '30' } }),
      ).toBe(30)
    })

    it('falls back to default 90 and warns once without logging raw invalid values', () => {
      const warn = jest.fn()
      const logger = { warn }
      const env = { [NOTIFICATIONS_RETENTION_ENV_VAR]: 'secret-invalid-val' }

      expect(readNotificationsRetentionDays({ env, logger })).toBe(90)
      expect(readNotificationsRetentionDays({ env, logger })).toBe(90)

      expect(warn).toHaveBeenCalledTimes(1)
      const [message, meta] = warn.mock.calls[0]
      expect(message).toContain('Invalid retention window')
      expect(meta).toMatchObject({
        envVar: NOTIFICATIONS_RETENTION_ENV_VAR,
        defaultValue: 90,
        unit: 'days',
      })
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-invalid-val')
    })
  })

  describe('deleteExpiredOrResolvedNotificationsBatch', () => {
    it('executes bounded DELETE with full outer predicate and RETURNING tenant_id, organization_id', async () => {
      const cutoff = new Date('2026-09-15T00:00:00.000Z')
      const { txEm, execute } = createMockEm([
        [
          { tenant_id: 'tenant-a', organization_id: 'org-a1' },
          { tenant_id: 'tenant-a', organization_id: 'org-a1' },
          { tenant_id: 'tenant-a', organization_id: null },
          { tenant_id: 'tenant-b', organization_id: 'org-b1' },
        ],
      ])

      const result = await deleteExpiredOrResolvedNotificationsBatch(txEm, {
        cutoff,
        batchSize: 500,
      })

      expect(result.affected).toBe(4)
      expect(result.affectedScopes).toEqual([
        { tenantId: 'tenant-a', organizationId: 'org-a1' },
        { tenantId: 'tenant-a', organizationId: null },
        { tenantId: 'tenant-b', organizationId: 'org-b1' },
      ])

      expect(execute).toHaveBeenCalledTimes(1)
      const [sqlText, params, mode] = execute.mock.calls[0] as unknown as [string, unknown[], string]
      expect(sqlText).toContain('delete from notifications')
      expect(sqlText).toContain("status in ('read', 'actioned', 'dismissed')")
      expect(sqlText).toContain('created_at < ?')
      expect(sqlText).toContain('expires_at is not null')
      expect(sqlText).toContain('expires_at < ?')
      expect(sqlText).toContain('returning tenant_id, organization_id')
      expect(params).toEqual([cutoff, 500, cutoff, 500, 500, cutoff, cutoff])
      expect(mode).toBe('all')
    })
  })

  describe('invalidateNotificationRetentionCaches', () => {
    it('deduplicates scopes and invalidates each distinct tenant+organization once with deleted reason', async () => {
      const container = { resolve: jest.fn() }
      const count = await invalidateNotificationRetentionCaches(container, [
        { tenantId: 'tenant-a', organizationId: 'org-1' },
        { tenantId: 'tenant-a', organizationId: 'org-1' },
        { tenantId: 'tenant-a', organizationId: null },
        { tenantId: 'tenant-b', organizationId: 'org-2' },
      ])

      expect(count).toBe(3)
      expect(invalidateCrudCache).toHaveBeenCalledTimes(3)
      expect(invalidateCrudCache).toHaveBeenNthCalledWith(
        1,
        container,
        NOTIFICATION_RESOURCE_KIND,
        { tenantId: 'tenant-a', organizationId: 'org-1' },
        'tenant-a',
        'deleted',
      )
      expect(invalidateCrudCache).toHaveBeenNthCalledWith(
        2,
        container,
        NOTIFICATION_RESOURCE_KIND,
        { tenantId: 'tenant-a', organizationId: null },
        'tenant-a',
        'deleted',
      )
      expect(invalidateCrudCache).toHaveBeenNthCalledWith(
        3,
        container,
        NOTIFICATION_RESOURCE_KIND,
        { tenantId: 'tenant-b', organizationId: 'org-2' },
        'tenant-b',
        'deleted',
      )
    })

    it('isolates cache errors per scope, reports telemetry, and still invalidates remaining scopes', async () => {
      const container = { resolve: jest.fn() }
      const boom = new Error('redis down')
      jest.mocked(invalidateCrudCache)
        .mockRejectedValueOnce(boom)
        .mockResolvedValueOnce(undefined)
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

      const count = await invalidateNotificationRetentionCaches(
        container,
        [
          { tenantId: 'tenant-a', organizationId: 'org-1' },
          { tenantId: 'tenant-b', organizationId: 'org-2' },
        ],
        logger,
      )

      expect(count).toBe(1)
      expect(invalidateCrudCache).toHaveBeenCalledTimes(2)
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(reportTelemetryError).toHaveBeenCalledWith(boom, {
        module: NOTIFICATIONS_MODULE_ID,
        code: 'notifications.retention_cache_invalidate_failed',
      })
    })

    it('no-ops cleanly when container is absent or scopes are empty', async () => {
      expect(
        await invalidateNotificationRetentionCaches(null, [{ tenantId: 'tenant-a', organizationId: null }]),
      ).toBe(0)
      expect(
        await invalidateNotificationRetentionCaches({ resolve: jest.fn() }, []),
      ).toBe(0)
      expect(invalidateCrudCache).not.toHaveBeenCalled()
    })
  })

  describe('pruneNotificationsOperationalData', () => {
    it('drains batches, computes 90-day cutoff, and invalidates affected scopes once after commit', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const { em, transactional } = createMockEm([
        [
          { tenant_id: 'tenant-a', organization_id: 'org-a1' },
          { tenant_id: 'tenant-b', organization_id: 'org-b1' },
        ],
        [
          { tenant_id: 'tenant-a', organization_id: 'org-a1' },
        ],
      ])
      const container = { resolve: jest.fn() }
      const enqueue = jest.fn(async () => 'job-1')
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

      const result = await pruneNotificationsOperationalData({
        em,
        container,
        now,
        batchSize: 2,
        env: {},
        continuationQueue: { enqueue },
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result.totalAffected).toBe(3)
      expect(result.totalBatches).toBe(2)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(enqueue).not.toHaveBeenCalled()
      expect(result.results[0]).toMatchObject({
        table: NOTIFICATIONS_TABLE,
        windowDays: 90,
        cutoff: new Date(now.getTime() - 90 * DAY_MS),
        disabled: false,
        affected: 3,
      })
      expect(result.affectedScopes).toEqual([
        { tenantId: 'tenant-a', organizationId: 'org-a1' },
        { tenantId: 'tenant-b', organizationId: 'org-b1' },
      ])
      expect(result.invalidatedScopeCount).toBe(2)
      expect(invalidateCrudCache).toHaveBeenCalledTimes(2)
      // Cache invalidation happened after both DB batch transactions resolved
      expect(transactional.mock.invocationCallOrder[1]).toBeLessThan(
        jest.mocked(invalidateCrudCache).mock.invocationCallOrder[0],
      )
    })

    it('skips SQL and cache invalidation when retention env var is 0', async () => {
      const { em, transactional, execute } = createMockEm([])
      const container = { resolve: jest.fn() }
      const enqueue = jest.fn(async () => 'job-1')
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

      const result = await pruneNotificationsOperationalData({
        em,
        container,
        env: { [NOTIFICATIONS_RETENTION_ENV_VAR]: '0' },
        continuationQueue: { enqueue },
        logger,
      })

      expect(result.totalAffected).toBe(0)
      expect(result.results[0]?.disabled).toBe(true)
      expect(result.invalidatedScopeCount).toBe(0)
      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(invalidateCrudCache).not.toHaveBeenCalled()
    })

    it('enqueues one coalesced continuation when budget or maxBatches is hit and still invalidates committed batch scopes', async () => {
      const { em } = createMockEm([
        [
          { tenant_id: 'tenant-a', organization_id: 'org-a1' },
          { tenant_id: 'tenant-a', organization_id: 'org-a1' },
        ],
      ])
      const container = { resolve: jest.fn() }
      const enqueue = jest.fn(async () => 'cont-1')
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

      const result = await pruneNotificationsOperationalData({
        em,
        container,
        batchSize: 2,
        maxBatches: 1,
        env: {},
        continuationQueue: { enqueue },
        logger,
      })

      expect(result.totalAffected).toBe(2)
      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: NOTIFICATIONS_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${NOTIFICATIONS_MODULE_ID}` } },
      )
      expect(result.invalidatedScopeCount).toBe(1)
      expect(invalidateCrudCache).toHaveBeenCalledTimes(1)
    })
  })

  describe('registerNotificationsRetentionSchedule', () => {
    it('registers system cron schedule omitting isEnabled and forwarding transaction options', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: () => ({ register }),
      }
      const txOptions = { afterCommit: jest.fn() }

      const res = await registerNotificationsRetentionSchedule(container, txOptions)

      expect(res).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(NOTIFICATIONS_RETENTION_SCHEDULE_KEY),
        key: NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({
          id: stableScheduleUuid(NOTIFICATIONS_RETENTION_SCHEDULE_KEY),
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 3 * * *',
          timezone: 'UTC',
          targetType: 'queue',
          targetQueue: RETENTION_PRUNE_QUEUE,
          targetPayload: { module: NOTIFICATIONS_MODULE_ID },
          sourceType: 'module',
          sourceModule: NOTIFICATIONS_MODULE_ID,
        }),
        txOptions,
      )
      expect('isEnabled' in (register.mock.calls[0]?.[0] as Record<string, unknown>)).toBe(false)
    })

    it('returns scheduler_unavailable without touching resolve when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const res = await registerNotificationsRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(res.registered).toBe(false)
      expect(res.reason).toBe('scheduler_unavailable')
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
