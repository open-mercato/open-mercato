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
  clearExpiredWebhookPreviousSecretsBatch,
  DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS,
  DEFAULT_WEBHOOK_INBOUND_RECEIPTS_RETENTION_DAYS,
  DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS,
  deleteCompletedWebhookInboundReceiptsBatch,
  deleteTerminalWebhookDeliveriesBatch,
  deleteTerminalWebhookIngestionsBatch,
  pruneWebhooksOperationalData,
  readWebhookDeliveriesRetentionDays,
  readWebhookInboundReceiptsRetentionDays,
  readWebhookIngestionsRetentionDays,
  registerWebhooksRetentionSchedule,
  resetWebhooksRetentionContinuationQueueForTests,
  WEBHOOK_DELIVERIES_RETENTION_ENV_VAR,
  WEBHOOK_DELIVERIES_TABLE,
  WEBHOOK_INBOUND_RECEIPTS_RETENTION_ENV_VAR,
  WEBHOOK_INBOUND_RECEIPTS_TABLE,
  WEBHOOK_INGESTIONS_RETENTION_ENV_VAR,
  WEBHOOK_INGESTIONS_TABLE,
  WEBHOOKS_MODULE_ID,
  WEBHOOKS_RETENTION_SCHEDULE_KEY,
  WEBHOOKS_TABLE,
} from '../retention'
import { DEFAULT_WEBHOOK_SECRET_ROTATION_GRACE_MS } from '../secret-rotation'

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

describe('webhooks retention library', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
    resetWebhooksRetentionContinuationQueueForTests()
  })

  describe('environment window parsing', () => {
    it('defaults all webhook retention tables to 30 days when unset or blank', () => {
      expect(readWebhookDeliveriesRetentionDays({ env: {} })).toBe(DEFAULT_WEBHOOK_DELIVERIES_RETENTION_DAYS)
      expect(readWebhookDeliveriesRetentionDays({ env: { [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: '  ' } })).toBe(30)
      expect(readWebhookIngestionsRetentionDays({ env: {} })).toBe(DEFAULT_WEBHOOK_INGESTIONS_RETENTION_DAYS)
      expect(readWebhookIngestionsRetentionDays({ env: { [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: '' } })).toBe(30)
      expect(readWebhookInboundReceiptsRetentionDays({ env: {} })).toBe(DEFAULT_WEBHOOK_INBOUND_RECEIPTS_RETENTION_DAYS)
      expect(readWebhookInboundReceiptsRetentionDays({ env: { [WEBHOOK_INBOUND_RECEIPTS_RETENTION_ENV_VAR]: ' ' } })).toBe(30)
    })

    it('accepts positive integer windows and disables a rule on 0', () => {
      expect(
        readWebhookDeliveriesRetentionDays({
          env: { [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: '14' },
        }),
      ).toBe(14)
      expect(
        readWebhookDeliveriesRetentionDays({
          env: { [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
      expect(
        readWebhookIngestionsRetentionDays({
          env: { [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: '7' },
        }),
      ).toBe(7)
      expect(
        readWebhookIngestionsRetentionDays({
          env: { [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
      expect(
        readWebhookInboundReceiptsRetentionDays({
          env: { [WEBHOOK_INBOUND_RECEIPTS_RETENTION_ENV_VAR]: '45' },
        }),
      ).toBe(45)
      expect(
        readWebhookInboundReceiptsRetentionDays({
          env: { [WEBHOOK_INBOUND_RECEIPTS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
    })

    it('falls back to default and warns once per variable without logging raw env values', () => {
      const warn = jest.fn()
      const logger = { warn }
      const rawBadValue = 'secret-not-a-number-xyz'

      expect(
        readWebhookDeliveriesRetentionDays({
          env: { [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: rawBadValue },
          logger,
        }),
      ).toBe(30)
      expect(
        readWebhookDeliveriesRetentionDays({
          env: { [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: '-5' },
          logger,
        }),
      ).toBe(30)
      expect(
        readWebhookIngestionsRetentionDays({
          env: { [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: '30.5' },
          logger,
        }),
      ).toBe(30)
      expect(
        readWebhookIngestionsRetentionDays({
          env: { [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: 'bad-again' },
          logger,
        }),
      ).toBe(30)

      expect(warn).toHaveBeenCalledTimes(2)
      const serializedCalls = JSON.stringify(warn.mock.calls)
      expect(serializedCalls).toContain(WEBHOOK_DELIVERIES_RETENTION_ENV_VAR)
      expect(serializedCalls).toContain(WEBHOOK_INGESTIONS_RETENTION_ENV_VAR)
      expect(serializedCalls).not.toContain(rawBadValue)
    })
  })

  describe('bounded batch SQL builders', () => {
    it('deletes only terminal webhook_deliveries older than cutoff and repeats the full predicate on outer DELETE', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 12 })
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const deleted = await deleteTerminalWebhookDeliveriesBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(deleted).toBe(12)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0] as [string, unknown[], string]
      expect(mode).toBe('run')
      expect(sql).toMatch(/delete from webhook_deliveries/i)
      expect(sql).toMatch(/select id from webhook_deliveries/i)
      expect(sql).toMatch(/limit \?/i)
      const statusPredicates = sql.match(/status in \('delivered', 'failed', 'expired'\)/gi) ?? []
      const agePredicates = sql.match(/updated_at < \?/gi) ?? []
      expect(statusPredicates).toHaveLength(2)
      expect(agePredicates).toHaveLength(2)
      expect(sql).not.toContain('pending')
      expect(sql).not.toContain('sending')
      expect(sql).not.toContain('webhook_inbound_receipts')
      expect(params).toEqual([cutoff, 500, cutoff])
    })

    it('deletes only terminal webhook_ingestions older than cutoff and repeats the full predicate on outer DELETE', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 9 })
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const deleted = await deleteTerminalWebhookIngestionsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 250 },
      )

      expect(deleted).toBe(9)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0] as [string, unknown[], string]
      expect(mode).toBe('run')
      expect(sql).toMatch(/delete from webhook_ingestions/i)
      expect(sql).toMatch(/select id from webhook_ingestions/i)
      expect(sql).toMatch(/limit \?/i)
      const statusPredicates = sql.match(/status in \('processed', 'failed', 'duplicate'\)/gi) ?? []
      const agePredicates = sql.match(/updated_at < \?/gi) ?? []
      expect(statusPredicates).toHaveLength(2)
      expect(agePredicates).toHaveLength(2)
      expect(sql).not.toContain('received')
      expect(sql).not.toContain('processing')
      expect(sql).not.toContain('webhook_inbound_receipts')
      expect(params).toEqual([cutoff, 250, cutoff])
    })

    it('deletes only completed webhook_inbound_receipts older than cutoff and repeats the full predicate', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 5 })
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const deleted = await deleteCompletedWebhookInboundReceiptsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 100 },
      )

      expect(deleted).toBe(5)
      const [sql, params, mode] = execute.mock.calls[0] as [string, unknown[], string]
      expect(mode).toBe('run')
      expect(sql).toMatch(/delete from webhook_inbound_receipts/i)
      expect(sql.match(/dispatch_queued = true/gi)).toHaveLength(2)
      expect(sql.match(/received_event_published = true/gi)).toHaveLength(2)
      expect(sql.match(/delivery_claim_token is null/gi)).toHaveLength(2)
      expect(sql.match(/created_at < \?/gi)).toHaveLength(2)
      expect(params).toEqual([cutoff, 100, cutoff])
    })

    it('clears expired previous_secret values on webhooks past the rotation grace window', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 3 })
      const now = new Date('2026-12-14T03:00:00.000Z')
      const cutoff = new Date(now.getTime() - DEFAULT_WEBHOOK_SECRET_ROTATION_GRACE_MS)

      const cleared = await clearExpiredWebhookPreviousSecretsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, now, batchSize: 100 },
      )

      expect(cleared).toBe(3)
      const [sql, params, mode] = execute.mock.calls[0] as [string, unknown[], string]
      expect(mode).toBe('run')
      expect(sql).toMatch(/update webhooks/i)
      expect(sql).toMatch(/previous_secret = null/i)
      expect(sql).toMatch(/previous_secret_set_at = null/i)
      expect(params).toEqual([now, cutoff, 100, cutoff])
    })
  })

  describe('pruneWebhooksOperationalData', () => {
    it('runs all webhook retention rules with 30-day defaults, 500-row batches, and logs summary without ids or payloads', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 4 })
        .mockResolvedValueOnce({ affectedRows: 3 })
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 1 })
      const { em, transactional } = createMockEm(execute)
      const now = new Date('2026-12-14T03:00:00.000Z')
      const expectedCutoff = new Date(now.getTime() - 30 * DAY_MS)
      const expectedSecretCutoff = new Date(now.getTime() - DEFAULT_WEBHOOK_SECRET_ROTATION_GRACE_MS)
      const info = jest.fn()
      const warn = jest.fn()
      const error = jest.fn()

      const result = await pruneWebhooksOperationalData({
        em,
        now,
        env: {},
        continuationQueue: null,
        logger: { info, warn, error },
      })

      expect(result.moduleId).toBe(WEBHOOKS_MODULE_ID)
      expect(result.totalAffected).toBe(10)
      expect(result.errors).toEqual([])
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(transactional).toHaveBeenCalledTimes(4)
      expect(execute).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('delete from webhook_deliveries'),
        [expectedCutoff, DEFAULT_RETENTION_BATCH_SIZE, expectedCutoff],
        'run',
      )
      expect(execute).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('delete from webhook_ingestions'),
        [expectedCutoff, DEFAULT_RETENTION_BATCH_SIZE, expectedCutoff],
        'run',
      )
      expect(execute).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('delete from webhook_inbound_receipts'),
        [expectedCutoff, DEFAULT_RETENTION_BATCH_SIZE, expectedCutoff],
        'run',
      )
      expect(execute).toHaveBeenNthCalledWith(
        4,
        expect.stringContaining('update webhooks'),
        [now, expectedSecretCutoff, DEFAULT_RETENTION_BATCH_SIZE, expectedSecretCutoff],
        'run',
      )
      expect(info).toHaveBeenCalledTimes(4)
      expect(info.mock.calls[0]?.[1]).toMatchObject({
        moduleId: WEBHOOKS_MODULE_ID,
        table: WEBHOOK_DELIVERIES_TABLE,
        windowDays: 30,
        cutoff: expectedCutoff.toISOString(),
        affected: 4,
        continuationQueued: false,
      })
      expect(info.mock.calls[1]?.[1]).toMatchObject({
        moduleId: WEBHOOKS_MODULE_ID,
        table: WEBHOOK_INGESTIONS_TABLE,
        windowDays: 30,
        cutoff: expectedCutoff.toISOString(),
        affected: 3,
        continuationQueued: false,
      })
      expect(info.mock.calls[2]?.[1]).toMatchObject({
        moduleId: WEBHOOKS_MODULE_ID,
        table: WEBHOOK_INBOUND_RECEIPTS_TABLE,
        windowDays: 30,
        cutoff: expectedCutoff.toISOString(),
        affected: 2,
        continuationQueued: false,
      })
      expect(info.mock.calls[3]?.[1]).toMatchObject({
        moduleId: WEBHOOKS_MODULE_ID,
        table: WEBHOOKS_TABLE,
        cutoff: expectedSecretCutoff.toISOString(),
        affected: 1,
        continuationQueued: false,
      })
    })

    it('honors 0 opt-off independently per table without opening a transaction for disabled rules', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 0 })
      const { em, transactional } = createMockEm(execute)

      const result = await pruneWebhooksOperationalData({
        em,
        env: {
          [WEBHOOK_DELIVERIES_RETENTION_ENV_VAR]: '0',
          [WEBHOOK_INGESTIONS_RETENTION_ENV_VAR]: '15',
          [WEBHOOK_INBOUND_RECEIPTS_RETENTION_ENV_VAR]: '0',
        },
        continuationQueue: null,
        logReport: false,
      })

      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result.results[0]).toMatchObject({
        table: WEBHOOK_DELIVERIES_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
        batches: 0,
      })
      expect(result.results[1]).toMatchObject({
        table: WEBHOOK_INGESTIONS_TABLE,
        disabled: false,
        windowDays: 15,
        affected: 2,
        batches: 1,
      })
      expect(result.results[2]).toMatchObject({
        table: WEBHOOK_INBOUND_RECEIPTS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
        batches: 0,
      })
      expect(result.results[3]).toMatchObject({
        table: WEBHOOKS_TABLE,
        disabled: false,
        affected: 0,
        batches: 1,
      })
    })

    it('enqueues a single coalesced continuation when the shared time budget or maxBatches cap is hit', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 2 })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async (_payload: RetentionPrunePayload, _options?: unknown) => 'job-cont-1')

      let currentTime = 1_000
      const result = await pruneWebhooksOperationalData({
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
        { module: WEBHOOKS_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${WEBHOOKS_MODULE_ID}` } },
      )
    })

    it('isolates per-table failures so remaining rules still prune when webhook_deliveries fails', async () => {
      const execute = jest
        .fn()
        .mockRejectedValueOnce(new Error('deliveries lock timeout'))
        .mockResolvedValueOnce({ affectedRows: 5 })
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 1 })
      const { em } = createMockEm(execute)

      const result = await pruneWebhooksOperationalData({
        em,
        env: {},
        continuationQueue: null,
        logReport: false,
      })

      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]?.table).toBe(WEBHOOK_DELIVERIES_TABLE)
      expect(result.results).toHaveLength(3)
      expect(result.results[0]).toMatchObject({
        table: WEBHOOK_INGESTIONS_TABLE,
        affected: 5,
      })
      expect(result.results[1]).toMatchObject({
        table: WEBHOOK_INBOUND_RECEIPTS_TABLE,
        affected: 2,
      })
      expect(result.results[2]).toMatchObject({
        table: WEBHOOKS_TABLE,
        affected: 1,
      })
      expect(result.totalAffected).toBe(8)
    })
  })

  describe('registerWebhooksRetentionSchedule', () => {
    it('registers a system UTC daily cron schedule on retention-prune without setting isEnabled', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: (name: string) => {
          if (name === 'schedulerService') return { register }
          throw new Error(`unexpected resolve(${name})`)
        },
      }

      const res = await registerWebhooksRetentionSchedule(container)

      expect(res).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(WEBHOOKS_RETENTION_SCHEDULE_KEY),
        key: WEBHOOKS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const registration = register.mock.calls[0]?.[0] as Record<string, unknown>
      expect(registration).toMatchObject({
        id: stableScheduleUuid(WEBHOOKS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: WEBHOOKS_MODULE_ID },
        sourceType: 'module',
        sourceModule: WEBHOOKS_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const res = await registerWebhooksRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(res).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(WEBHOOKS_RETENTION_SCHEDULE_KEY),
        key: WEBHOOKS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
