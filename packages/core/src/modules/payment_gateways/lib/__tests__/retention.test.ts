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
  CLEARABLE_GATEWAY_TRANSACTION_STATUSES,
  clearTerminalGatewayTransactionPayloadsBatch,
  DEFAULT_GATEWAY_TRANSACTIONS_RETENTION_DAYS,
  GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR,
  GATEWAY_TRANSACTIONS_TABLE,
  PAYMENT_GATEWAYS_MODULE_ID,
  PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY,
  prunePaymentGatewaysOperationalData,
  readGatewayTransactionsRetentionDays,
  registerPaymentGatewaysRetentionSchedule,
  resetPaymentGatewaysRetentionContinuationQueueForTests,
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

describe('payment_gateways retention library', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
    resetPaymentGatewaysRetentionContinuationQueueForTests()
  })

  describe('environment window parsing', () => {
    it('defaults gateway_transactions clearing window to 90 days when unset or blank', () => {
      expect(readGatewayTransactionsRetentionDays({ env: {} })).toBe(
        DEFAULT_GATEWAY_TRANSACTIONS_RETENTION_DAYS,
      )
      expect(
        readGatewayTransactionsRetentionDays({
          env: { [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: '   ' },
        }),
      ).toBe(90)
    })

    it('accepts positive integer windows and disables the rule on 0', () => {
      expect(
        readGatewayTransactionsRetentionDays({
          env: { [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: '45' },
        }),
      ).toBe(45)
      expect(
        readGatewayTransactionsRetentionDays({
          env: { [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
    })

    it('falls back to 90 days and warns once per variable without logging raw env values', () => {
      const warn = jest.fn()
      const logger = { warn }
      const rawBadValue = 'secret-not-a-number-pgw'

      expect(
        readGatewayTransactionsRetentionDays({
          env: { [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: rawBadValue },
          logger,
        }),
      ).toBe(90)
      expect(
        readGatewayTransactionsRetentionDays({
          env: { [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: '-10' },
          logger,
        }),
      ).toBe(90)
      expect(
        readGatewayTransactionsRetentionDays({
          env: { [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: '90.5' },
          logger,
        }),
      ).toBe(90)

      expect(warn).toHaveBeenCalledTimes(1)
      const serialized = JSON.stringify(warn.mock.calls)
      expect(serialized).toContain(GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR)
      expect(serialized).not.toContain(rawBadValue)
    })
  })

  describe('bounded batch SQL builder', () => {
    it('clears only gateway_metadata, client_secret, and redirect_url on failed/cancelled/expired rows with repeated outer predicate and non-null guard', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 7 })
      const cutoff = new Date('2026-09-15T00:00:00.000Z')

      const affected = await clearTerminalGatewayTransactionPayloadsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(affected).toBe(7)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, method] = execute.mock.calls[0] as [string, unknown[], string]
      expect(method).toBe('run')
      expect(params).toEqual([cutoff, 500, cutoff])
      expect(sql).toMatch(/update gateway_transactions/i)
      expect(sql).not.toMatch(/delete\s+from/i)
      expect(sql).toContain('gateway_metadata = null')
      expect(sql).toContain('client_secret = null')
      expect(sql).toContain('redirect_url = null')
      // Preserves amounts, evidence, statuses, reconciliation fields, and updated_at.
      expect(sql).not.toContain('webhook_log =')
      expect(sql).not.toContain('amount =')
      expect(sql).not.toContain('captured_amount =')
      expect(sql).not.toContain('updated_at =')
      expect(sql).not.toContain('gateway_payment_id =')
      expect(sql).not.toContain('gateway_refund_id =')
      // Repeats full status, age, and non-null predicate on both inner select and outer update.
      expect(sql.match(/unified_status in \('failed', 'cancelled', 'expired'\)/g)).toHaveLength(2)
      expect(sql.match(/updated_at < \?/g)).toHaveLength(2)
      expect(sql.match(/gateway_metadata is not null/g)).toHaveLength(2)
      expect(sql.match(/client_secret is not null/g)).toHaveLength(2)
      expect(sql.match(/redirect_url is not null/g)).toHaveLength(2)
      expect(CLEARABLE_GATEWAY_TRANSACTION_STATUSES).toEqual(['failed', 'cancelled', 'expired'])
    })
  })

  describe('prunePaymentGatewaysOperationalData', () => {
    it('runs the clear rule with default 90-day cutoff inside a transaction and emits action=clear', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 12 })
      const { em, transactional } = createMockEm(execute)
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

      const result = await prunePaymentGatewaysOperationalData({
        em,
        now,
        env: {},
        logger,
      })

      expect(result.moduleId).toBe(PAYMENT_GATEWAYS_MODULE_ID)
      expect(result.totalAffected).toBe(12)
      expect(result.errors).toEqual([])
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(result.results).toHaveLength(1)
      expect(result.results[0]).toMatchObject({
        moduleId: PAYMENT_GATEWAYS_MODULE_ID,
        table: GATEWAY_TRANSACTIONS_TABLE,
        action: 'clear',
        windowDays: 90,
        disabled: false,
        affected: 12,
        batches: 1,
      })
      expect(result.results[0]?.cutoff?.getTime()).toBe(now.getTime() - 90 * DAY_MS)
      expect(transactional).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledWith(
        expect.stringContaining('update gateway_transactions'),
        [new Date(now.getTime() - 90 * DAY_MS), DEFAULT_RETENTION_BATCH_SIZE, new Date(now.getTime() - 90 * DAY_MS)],
        'run',
      )
      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.info).toHaveBeenCalledWith(
        'Operational retention prune completed',
        expect.objectContaining({
          moduleId: PAYMENT_GATEWAYS_MODULE_ID,
          table: GATEWAY_TRANSACTIONS_TABLE,
          action: 'clear',
          windowDays: 90,
          affected: 12,
          continuationQueued: false,
        }),
      )
    })

    it('skips DB execution entirely when env var is set to 0', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn()

      const result = await prunePaymentGatewaysOperationalData({
        em,
        env: { [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: '0' },
        continuationQueue: { enqueue },
        logReport: false,
      })

      expect(result.results[0]).toMatchObject({
        table: GATEWAY_TRANSACTIONS_TABLE,
        action: 'clear',
        windowDays: null,
        cutoff: null,
        disabled: true,
        affected: 0,
        batches: 0,
      })
      expect(result.totalAffected).toBe(0)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
    })

    it('enqueues one coalesced continuation when time budget or maxBatches is reached with full batches', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 50 })
        .mockResolvedValueOnce({ affectedRows: 50 })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn().mockResolvedValue('job-cont-1')
      let clockMs = 1_000
      const clock = () => {
        clockMs += 20_000
        return clockMs
      }

      const result = await prunePaymentGatewaysOperationalData({
        em,
        env: { [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: '30' },
        batchSize: 50,
        budgetMs: 30_000,
        clock,
        continuationQueue: { enqueue },
        logReport: false,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(result.results[0]?.budgetExhausted).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: PAYMENT_GATEWAYS_MODULE_ID } satisfies RetentionPrunePayload,
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${PAYMENT_GATEWAYS_MODULE_ID}` } },
      )
    })
  })

  describe('registerPaymentGatewaysRetentionSchedule', () => {
    it('registers a system-scoped UTC cron schedule without isEnabled and forwards transaction options', async () => {
      const register = jest.fn().mockResolvedValue(undefined)
      const resolve = jest.fn((_name: string) => ({ register }))
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: <T = unknown>(name: string) => resolve(name) as unknown as T,
      }
      const afterCommit = jest.fn()
      const txOptions = { em: {} as EntityManager, afterCommit }

      const result = await registerPaymentGatewaysRetentionSchedule(container, txOptions)

      expect(result).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY),
        key: PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration, passedOptions] = register.mock.calls[0] as [
        Record<string, unknown>,
        unknown,
      ]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: PAYMENT_GATEWAYS_MODULE_ID },
        sourceType: 'module',
        sourceModule: PAYMENT_GATEWAYS_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(passedOptions).toBe(txOptions)
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const result = await registerPaymentGatewaysRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY),
        key: PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
