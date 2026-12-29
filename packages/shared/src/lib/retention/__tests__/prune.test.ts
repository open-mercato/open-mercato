import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '../../telemetry/runtime'
import {
  createRetentionBudget,
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  enqueueRetentionContinuation,
  extractAffectedRowCount,
  matchesRetentionPruneModule,
  parseRetentionPrunePayload,
  pruneInBatches,
  RETENTION_PRUNE_QUEUE,
  retentionContinuationCoalesceKey,
  retentionPruneCoalesceKey,
  retentionTenantSettingsLockKey,
  runRetentionModulePrune,
  type RetentionContinuationQueue,
  type RetentionTransactionalEntityManager,
} from '../prune'

function createMockEm() {
  const txEms: Array<{ txIndex: number }> = []
  const transactional = jest.fn(async <T>(cb: (em: { txIndex: number }) => Promise<T>): Promise<T> => {
    const txEm = { txIndex: txEms.length }
    txEms.push(txEm)
    return cb(txEm)
  })
  return {
    em: { transactional } satisfies RetentionTransactionalEntityManager<{ txIndex: number }>,
    transactional,
    txEms,
  }
}

function createMockLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

describe('retention prune helpers', () => {
  afterEach(() => {
    resetTelemetryRuntime()
  })

  describe('payload validation and coalescing keys', () => {
    it('validates shared retention-prune payloads and matches owning modules', () => {
      expect(RETENTION_PRUNE_QUEUE).toBe('retention-prune')
      expect(parseRetentionPrunePayload({ module: 'auth' })).toEqual({ module: 'auth' })
      expect(parseRetentionPrunePayload({ module: '  webhooks  ' })).toEqual({ module: 'webhooks' })
      expect(parseRetentionPrunePayload({ module: '' })).toBeNull()
      expect(parseRetentionPrunePayload({})).toBeNull()
      expect(parseRetentionPrunePayload(null)).toBeNull()

      expect(matchesRetentionPruneModule({ module: 'auth' }, 'auth')).toBe(true)
      expect(matchesRetentionPruneModule({ module: 'webhooks' }, 'auth')).toBe(false)
      expect(matchesRetentionPruneModule({}, 'auth')).toBe(false)
    })

    it('derives stable queue-level coalescing keys per module and dedicated queue', () => {
      expect(retentionPruneCoalesceKey({ module: 'webhooks' })).toBe('retention-prune:webhooks')
      expect(retentionPruneCoalesceKey({ module: '' })).toBeNull()
      expect(retentionPruneCoalesceKey(undefined)).toBeNull()

      expect(retentionContinuationCoalesceKey('integration-log-pruner')).toBe('integration-log-pruner')
      expect(retentionContinuationCoalesceKey('forms-retention-purge', 'tenant-a')).toBe('forms-retention-purge:tenant-a')
      expect(() => retentionContinuationCoalesceKey('  ')).toThrow('[internal]')
    })

    it('enqueues continuations safely without combining delayMs with coalesce', async () => {
      const enqueue = jest.fn().mockResolvedValue('job-1')
      const queue: RetentionContinuationQueue = { enqueue }

      await enqueueRetentionContinuation({
        queue,
        payload: { module: 'auth' },
      })
      expect(enqueue).toHaveBeenLastCalledWith({ module: 'auth' })

      await enqueueRetentionContinuation({
        queue,
        payload: { module: 'auth' },
        coalesceKey: 'retention-prune:auth',
        delayMs: 1_000,
      })
      expect(enqueue).toHaveBeenLastCalledWith(
        { module: 'auth' },
        { coalesce: { key: 'retention-prune:auth' } },
      )

      await enqueueRetentionContinuation({
        queue,
        payload: { module: 'auth' },
        delayMs: 1_500,
      })
      expect(enqueue).toHaveBeenLastCalledWith(
        { module: 'auth' },
        { delayMs: 1_500 },
      )
    })
  })

  describe('extractAffectedRowCount', () => {
    it('normalizes counts across MikroORM, pg, RETURNING, and Kysely result shapes', () => {
      expect(extractAffectedRowCount(null)).toBe(0)
      expect(extractAffectedRowCount(undefined)).toBe(0)
      expect(extractAffectedRowCount(42)).toBe(42)
      expect(extractAffectedRowCount(-3)).toBe(0)
      expect(extractAffectedRowCount(15n)).toBe(15)
      expect(extractAffectedRowCount({ affectedRows: 12 })).toBe(12)
      expect(extractAffectedRowCount({ rowCount: 7 })).toBe(7)
      expect(extractAffectedRowCount({ numDeletedRows: 25n })).toBe(25)
      expect(extractAffectedRowCount({ numUpdatedRows: 9n })).toBe(9)
      expect(extractAffectedRowCount([{ numDeletedRows: 0n }])).toBe(0)
      expect(extractAffectedRowCount([{ numDeletedRows: 18n }])).toBe(18)
      expect(extractAffectedRowCount([{ numUpdatedRows: 6n }])).toBe(6)
      expect(extractAffectedRowCount([{ id: 'row-1' }, { id: 'row-2' }])).toBe(2)
      expect(extractAffectedRowCount([])).toBe(0)
    })
  })

  describe('pruneInBatches', () => {
    it('supports explicit opt-off (windowDays: null) without opening a transaction or enqueueing', async () => {
      const { em, transactional } = createMockEm()
      const runBatch = jest.fn()
      const enqueue = jest.fn()
      const logger = createMockLogger()

      const result = await pruneInBatches({
        moduleId: 'auth',
        table: 'sessions',
        windowDays: null,
        em,
        runBatch,
        continuation: { queue: { enqueue }, payload: { module: 'auth' } },
        logger,
      })

      expect(result).toMatchObject({
        moduleId: 'auth',
        table: 'sessions',
        action: 'delete',
        windowDays: null,
        cutoff: null,
        disabled: true,
        affected: 0,
        scanned: 0,
        batches: 0,
        budgetExhausted: false,
        hasMore: false,
        continuationQueued: false,
      })
      expect(transactional).not.toHaveBeenCalled()
      expect(runBatch).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledTimes(1)
    })

    it('runs one statement per transaction at default batchSize 500 and stops on a short batch', async () => {
      const { em, transactional } = createMockEm()
      const logger = createMockLogger()
      const enqueue = jest.fn()
      const now = new Date('2026-12-14T03:00:00.000Z')
      const counts = [DEFAULT_RETENTION_BATCH_SIZE, DEFAULT_RETENTION_BATCH_SIZE, 120]
      let timeMs = 1_000

      const runBatch = jest.fn(async ({ batchSize, batchIndex, cutoff }) => {
        expect(batchSize).toBe(500)
        expect(cutoff?.toISOString()).toBe('2026-11-14T03:00:00.000Z')
        timeMs += 50
        return counts[batchIndex]
      })

      const result = await pruneInBatches({
        moduleId: 'webhooks',
        table: 'webhook_deliveries',
        windowDays: 30,
        now,
        em,
        runBatch,
        clock: () => timeMs,
        continuation: { queue: { enqueue }, payload: { module: 'webhooks' } },
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(3)
      expect(runBatch).toHaveBeenCalledTimes(3)
      expect(enqueue).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        affected: 1_120,
        scanned: 1_120,
        batches: 3,
        durationMs: 150,
        disabled: false,
        budgetExhausted: false,
        maxBatchesReached: false,
        hasMore: false,
        continuationQueued: false,
      })

      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.info.mock.calls[0][1]).toEqual({
        moduleId: 'webhooks',
        table: 'webhook_deliveries',
        action: 'delete',
        windowDays: 30,
        cutoff: '2026-11-14T03:00:00.000Z',
        disabled: false,
        affected: 1_120,
        scanned: 1_120,
        batches: 3,
        durationMs: 150,
        budgetExhausted: false,
        maxBatchesReached: false,
        continuationQueued: false,
      })
    })

    it('is idempotent when a repeat run finds zero eligible rows', async () => {
      const { em, transactional } = createMockEm()
      const enqueue = jest.fn()
      const logger = createMockLogger()

      const result = await pruneInBatches({
        moduleId: 'payment_gateways',
        table: 'gateway_transactions',
        action: 'clear',
        windowDays: 90,
        em,
        runBatch: async () => 0,
        continuation: { queue: { enqueue }, payload: { module: 'payment_gateways' } },
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(1)
      expect(enqueue).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        action: 'clear',
        affected: 0,
        batches: 1,
        hasMore: false,
        continuationQueued: false,
      })
    })

    it('stops when the 30s time budget expires and enqueues one coalesced continuation', async () => {
      const { em, transactional } = createMockEm()
      const enqueue = jest.fn().mockResolvedValue('cont-1')
      const logger = createMockLogger()
      let timeMs = 0

      const runBatch = jest.fn(async () => {
        timeMs += 15_000
        return DEFAULT_RETENTION_BATCH_SIZE
      })

      const result = await pruneInBatches({
        moduleId: 'integrations',
        table: 'integration_logs',
        windowDays: 30,
        em,
        runBatch,
        budgetMs: DEFAULT_RETENTION_BUDGET_MS,
        clock: () => timeMs,
        continuation: {
          queue: { enqueue },
          payload: { module: 'integrations' },
          coalesceKey: retentionPruneCoalesceKey({ module: 'integrations' }) ?? undefined,
        },
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result).toMatchObject({
        affected: 1_000,
        batches: 2,
        durationMs: 30_000,
        budgetExhausted: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: 'integrations' },
        { coalesce: { key: 'retention-prune:integrations' } },
      )
    })

    it('does not enqueue a continuation if the last batch drained all remaining rows right at the budget boundary', async () => {
      const { em } = createMockEm()
      const enqueue = jest.fn()
      const logger = createMockLogger()
      let timeMs = 0

      const result = await pruneInBatches({
        moduleId: 'auth',
        table: 'password_resets',
        windowDays: 1,
        em,
        budgetMs: 1_000,
        clock: () => timeMs,
        runBatch: async () => {
          timeMs += 2_000
          return 12
        },
        continuation: { queue: { enqueue }, payload: { module: 'auth' } },
        logger,
      })

      expect(result.hasMore).toBe(false)
      expect(result.budgetExhausted).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(enqueue).not.toHaveBeenCalled()
    })

    it('supports bounded keyset paging when scanned rows are skipped and stops on stagnant cursors', async () => {
      const logger = createMockLogger()
      const enqueue = jest.fn().mockResolvedValue('job-page')
      const seenCursors: Array<string | undefined> = []

      const pagedResult = await pruneInBatches({
        moduleId: 'attachments',
        table: 'attachments',
        windowDays: 30,
        batchSize: 100,
        maxBatches: 2,
        runBatch: async ({ cursor, batchIndex }) => {
          seenCursors.push(cursor)
          if (batchIndex === 0) {
            return { affected: 0, scanned: 100, nextCursor: 'id-100' }
          }
          return { affected: 40, scanned: 100, nextCursor: 'id-200' }
        },
        continuation: { queue: { enqueue }, payload: { module: 'attachments' } },
        logger,
      })

      expect(seenCursors).toEqual([undefined, 'id-100'])
      expect(pagedResult).toMatchObject({
        affected: 40,
        scanned: 200,
        batches: 2,
        maxBatchesReached: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(enqueue).toHaveBeenCalledTimes(1)

      const stagnantLogger = createMockLogger()
      const stagnantResult = await pruneInBatches({
        moduleId: 'forms',
        table: 'forms_form_submission',
        batchSize: 100,
        runBatch: async () => ({ affected: 0, scanned: 100, nextCursor: 'stuck-id' }),
        logger: stagnantLogger,
      })

      expect(stagnantResult.batches).toBe(2)
      expect(stagnantResult.hasMore).toBe(false)
      expect(stagnantLogger.warn).toHaveBeenCalledTimes(1)
    })

    it('emits telemetry spans, metrics, and reports batch or continuation failures to telemetry', async () => {
      const recordedMetrics: TelemetryMetricPoint[] = []
      const reportedErrors: Array<{ error: unknown; context?: unknown }> = []
      const spanAttributes: Array<Record<string, unknown>> = []
      const runtime: TelemetryRuntime = {
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: (_carrier, _name, fn) => fn(),
        withSpan: (_name, fn) => fn({
          setAttributes: (attrs) => {
            spanAttributes.push(attrs)
          },
        }),
        recordMetric: (point) => {
          recordedMetrics.push(point)
        },
        recordHttpDuration: () => {},
        reportError: (error, context) => {
          reportedErrors.push({ error, context })
        },
        shutdown: async () => {},
      }
      registerTelemetryRuntime(runtime)

      const { em } = createMockEm()
      const logger = createMockLogger()
      const failingEnqueue = jest.fn().mockRejectedValue(new Error('redis unavailable'))
      let nowMs = 0

      const result = await pruneInBatches({
        moduleId: 'notifications',
        table: 'notifications',
        windowDays: 90,
        em,
        budgetMs: 100,
        clock: () => nowMs,
        runBatch: async () => {
          nowMs += 150
          return 500
        },
        continuation: { queue: { enqueue: failingEnqueue }, payload: { module: 'notifications' } },
        logger,
      })

      expect(result.affected).toBe(500)
      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(false)
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(reportedErrors).toHaveLength(1)
      expect(reportedErrors[0].context).toEqual({
        module: 'notifications',
        code: 'retention.continuation_enqueue_failed',
        attributes: { table: 'notifications', action: 'delete' },
      })
      expect(recordedMetrics.map((metric) => metric.name)).toEqual([
        'om.retention.rows_pruned',
        'om.retention.duration',
      ])
      expect(spanAttributes[0]).toMatchObject({
        'retention.module': 'notifications',
        'retention.table': 'notifications',
        'retention.affected': 500,
        'retention.continuation_queued': false,
      })

      const boom = new Error('statement timeout')
      await expect(
        pruneInBatches({
          moduleId: 'notifications',
          table: 'notifications',
          windowDays: 90,
          em,
          runBatch: async () => {
            throw boom
          },
          logger,
        }),
      ).rejects.toThrow('statement timeout')

      expect(reportedErrors).toHaveLength(2)
      expect(reportedErrors[1].context).toEqual({
        module: 'notifications',
        code: 'retention.prune_failed',
        attributes: { table: 'notifications', action: 'delete' },
      })
    })
  })

  describe('runRetentionModulePrune', () => {
    it('shares one time budget across tables, isolates per-table errors, and enqueues at most one continuation', async () => {
      const { em, transactional } = createMockEm()
      const enqueue = jest.fn().mockResolvedValue('cont-module')
      const logger = createMockLogger()
      let timeMs = 0

      const summary = await runRetentionModulePrune({
        moduleId: 'ai_assistant',
        em,
        budgetMs: 30_000,
        clock: () => timeMs,
        continuation: {
          queue: { enqueue },
          payload: { module: 'ai_assistant' },
        },
        logger,
        rules: [
          {
            table: 'ai_chat_conversations',
            windowDays: 30,
            runBatch: async () => {
              throw new Error('transient lock error')
            },
          },
          {
            table: 'ai_chat_messages',
            windowDays: 30,
            runBatch: async () => {
              timeMs += 30_000
              return DEFAULT_RETENTION_BATCH_SIZE
            },
          },
          {
            table: 'ai_pending_actions',
            windowDays: 90,
            runBatch: async () => 50,
          },
          {
            table: 'ai_moderation_flags',
            windowDays: null,
            runBatch: async () => 50,
          },
        ],
      })

      expect(summary.errors).toHaveLength(1)
      expect(summary.errors[0].table).toBe('ai_chat_conversations')
      // Transaction 0: failing conversations, Transaction 1: messages; pending_actions skipped due to exhausted budget, moderation_flags disabled.
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(summary.results).toHaveLength(3)
      expect(summary.results[0]).toMatchObject({
        table: 'ai_chat_messages',
        affected: 500,
        budgetExhausted: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(summary.results[1]).toMatchObject({
        table: 'ai_pending_actions',
        affected: 0,
        batches: 0,
        budgetExhausted: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(summary.results[2]).toMatchObject({
        table: 'ai_moderation_flags',
        disabled: true,
        hasMore: false,
        continuationQueued: false,
      })
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith({ module: 'ai_assistant' })
      expect(summary.hasMore).toBe(true)
      expect(summary.continuationQueued).toBe(true)
      expect(summary.totalAffected).toBe(500)
    })

    it('tracks budget helper elapsed and remaining time accurately', () => {
      let nowMs = 1_000
      const budget = createRetentionBudget(500, () => nowMs)

      expect(budget.elapsedMs()).toBe(0)
      expect(budget.remainingMs()).toBe(500)
      expect(budget.isExhausted()).toBe(false)

      nowMs = 1_300
      expect(budget.elapsedMs()).toBe(300)
      expect(budget.remainingMs()).toBe(200)
      expect(budget.isExhausted()).toBe(false)

      nowMs = 1_500
      expect(budget.remainingMs()).toBe(0)
      expect(budget.isExhausted()).toBe(true)
    })

    it('resolves lazy continuation payloads at enqueue time and builds normalized tenant settings lock keys', async () => {
      expect(retentionTenantSettingsLockKey('  ABC-123  ')).toBe('privacy_retention_settings:abc-123')

      let cursor = 'cursor-1'
      const enqueue = jest.fn().mockResolvedValue('job-1')
      await enqueueRetentionContinuation({
        queue: { enqueue },
        payload: () => ({ module: 'audit_logs', cursor }),
        coalesceKey: 'retention-prune:audit_logs',
      })
      cursor = 'cursor-2'
      expect(enqueue).toHaveBeenCalledWith(
        { module: 'audit_logs', cursor: 'cursor-1' },
        { coalesce: { key: 'retention-prune:audit_logs' } },
      )
    })
  })
})
