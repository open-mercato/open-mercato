import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { createLogger, type Logger } from '../logger'
import {
  recordTelemetryMetric,
  reportTelemetryError,
  withTelemetrySpan,
} from '../telemetry/runtime'
import { computeRetentionCutoff } from './windows'

export const RETENTION_PRUNE_QUEUE = 'retention-prune'
export const DEFAULT_RETENTION_BATCH_SIZE = 500
export const DEFAULT_RETENTION_BUDGET_MS = 30_000

const defaultLogger = createLogger('shared').child({ component: 'retention' })

export const retentionPrunePayloadSchema = z.object({
  module: z.string().trim().min(1),
})

export type RetentionPrunePayload = z.infer<typeof retentionPrunePayloadSchema>

export type RetentionPruneAction = 'delete' | 'clear'

export type RetentionPruneLogger = Pick<Logger, 'info' | 'warn' | 'error'>

/**
 * Narrow EntityManager seam compatible with MikroORM's `EntityManager`.
 * Each batch statement runs inside its own transaction when `em` is supplied.
 */
export interface RetentionTransactionalEntityManager<TEm = EntityManager> {
  transactional: <T>(callback: (em: TEm) => Promise<T>) => Promise<T>
  fork?: () => TEm
}

/**
 * Narrow queue enqueue options aligned with `@open-mercato/queue`'s `EnqueueOptions`.
 *
 * Do not combine `delayMs` with `coalesce`: local and async queue strategies resolve
 * delayed coalescing differently.
 */
export interface RetentionContinuationEnqueueOptions {
  coalesce?: { key: string }
  delayMs?: number
}

/**
 * Narrow queue seam structurally compatible with `@open-mercato/queue`'s `Queue<TPayload>`.
 */
export interface RetentionContinuationQueue<TPayload = RetentionPrunePayload> {
  enqueue: (payload: TPayload, options?: RetentionContinuationEnqueueOptions) => Promise<unknown>
}

export interface RetentionContinuationConfig<TPayload = RetentionPrunePayload> {
  queue: RetentionContinuationQueue<TPayload>
  payload: TPayload | (() => TPayload)
  /**
   * Optional per-enqueue coalescing key override. Prefer declaring `coalesceBy` on the
   * queue itself (for example `retentionPruneCoalesceKey`); when set here, `delayMs` is
   * intentionally omitted so local and async strategies preserve coalescing semantics.
   */
  coalesceKey?: string
  /** Optional delay in milliseconds (only forwarded when `coalesceKey` is not set). */
  delayMs?: number
}

/**
 * Accepted DB mutation result shapes from MikroORM (`nativeDelete`/`nativeUpdate`,
 * `connection.execute(..., 'run')`, `RETURNING` row arrays), `pg`, and Kysely
 * (`DeleteResult`/`UpdateResult`, single object or array).
 */
export type RetentionMutationResult =
  | number
  | bigint
  | readonly unknown[]
  | {
      affectedRows?: number | bigint | null
      rowCount?: number | bigint | null
      numDeletedRows?: number | bigint | null
      numUpdatedRows?: number | bigint | null
    }
  | null
  | undefined

export interface RetentionBudget {
  readonly startedAtMs: number
  readonly budgetMs: number
  elapsedMs(): number
  remainingMs(): number
  isExhausted(): boolean
}

export interface PruneBatchContext<TEm = EntityManager, TCursor = string> {
  em: TEm
  batchSize: number
  batchIndex: number
  cursor: TCursor | undefined
  cutoff: Date | null
  remainingBudgetMs: number
}

export interface PruneBatchStepResult<TCursor = string> {
  /** Number of rows deleted or cleared in this batch. */
  affected: number
  /** Number of candidate rows scanned in this page (defaults to `affected`). */
  scanned?: number
  /** Explicit signal when the batch already knows whether more eligible rows remain. */
  hasMore?: boolean
  /** Opaque keyset cursor for the next page (use `null` when the scan reached the end). */
  nextCursor?: TCursor | null
}

export type PruneBatchReturn<TCursor = string> = number | PruneBatchStepResult<TCursor>

export interface PruneInBatchesBaseOptions<TCursor = string, TContinuationPayload = RetentionPrunePayload> {
  /** Owning module id used for structured logs and telemetry attributes. */
  moduleId: string
  /** Target table or logical rule name recorded in the report log and metrics. */
  table: string
  /** Whether the rule deletes rows or clears columns in place. Defaults to `'delete'`. */
  action?: RetentionPruneAction
  /**
   * Resolved retention window in days (for example from `readRetentionDays`).
   * Passing `null` explicitly disables the rule without opening a transaction or
   * enqueueing a continuation.
   */
  windowDays?: number | null
  /**
   * Explicit cutoff override. When omitted and `windowDays` is a positive integer,
   * computed as `computeRetentionCutoff(windowDays, now)`.
   */
  cutoff?: Date | null
  /** Reference clock date for computing `cutoff` from `windowDays`. Defaults to `new Date()`. */
  now?: Date
  /** Maximum rows per batch statement. Defaults to 500. */
  batchSize?: number
  /** Maximum wall-clock milliseconds per handler run. Defaults to 30_000. */
  budgetMs?: number
  /** Shared budget across multiple tables in one handler run (overrides `budgetMs`). */
  budget?: RetentionBudget
  /** Optional hard cap on batch iterations in a single run. */
  maxBatches?: number
  /** Optional monotonic/wall clock in ms for deterministic testing. Defaults to `Date.now`. */
  clock?: () => number
  /**
   * Continuation queue configuration. When more rows remain after the budget or
   * `maxBatches` limit is reached, one continuation is enqueued.
   */
  continuation?: RetentionContinuationConfig<TContinuationPayload>
  /** Logger for the single summary info line and any failure diagnostics. */
  logger?: RetentionPruneLogger
  /** Set to `false` to suppress the automatic summary info log. Defaults to `true`. */
  logReport?: boolean
  /** Initial cursor for resumed scans. */
  initialCursor?: TCursor
}

export interface PruneInBatchesWithEmOptions<
  TEm = EntityManager,
  TCursor = string,
  TContinuationPayload = RetentionPrunePayload,
> extends PruneInBatchesBaseOptions<TCursor, TContinuationPayload> {
  em: RetentionTransactionalEntityManager<TEm>
  /**
   * Wraps each batch callback in `em.transactional(...)` (one statement per transaction).
   * Defaults to `true`. Set to `false` when the batch callback coordinates external
   * services or per-row transactions of its own.
   */
  transactional?: boolean
  runBatch: (ctx: PruneBatchContext<TEm, TCursor>) => Promise<PruneBatchReturn<TCursor>>
}

export interface PruneInBatchesWithoutEmOptions<
  TCursor = string,
  TContinuationPayload = RetentionPrunePayload,
> extends PruneInBatchesBaseOptions<TCursor, TContinuationPayload> {
  em?: undefined
  transactional?: false
  runBatch: (ctx: PruneBatchContext<undefined, TCursor>) => Promise<PruneBatchReturn<TCursor>>
}

export type PruneInBatchesOptions<
  TEm = EntityManager,
  TCursor = string,
  TContinuationPayload = RetentionPrunePayload,
> =
  | PruneInBatchesWithEmOptions<TEm, TCursor, TContinuationPayload>
  | PruneInBatchesWithoutEmOptions<TCursor, TContinuationPayload>

export interface PruneInBatchesResult {
  moduleId: string
  table: string
  action: RetentionPruneAction
  windowDays: number | null
  cutoff: Date | null
  disabled: boolean
  affected: number
  scanned: number
  batches: number
  durationMs: number
  budgetExhausted: boolean
  maxBatchesReached: boolean
  hasMore: boolean
  continuationQueued: boolean
}

export interface RetentionModuleRule<TEm = EntityManager, TCursor = string> {
  table: string
  action?: RetentionPruneAction
  windowDays?: number | null
  cutoff?: Date | null
  batchSize?: number
  maxBatches?: number
  transactional?: boolean
  initialCursor?: TCursor
  runBatch: (ctx: PruneBatchContext<TEm, TCursor>) => Promise<PruneBatchReturn<TCursor>>
}

export interface RunRetentionModulePruneOptions<
  TEm = EntityManager,
  TContinuationPayload = RetentionPrunePayload,
  TCursor = string,
> {
  moduleId: string
  em: RetentionTransactionalEntityManager<TEm>
  rules: readonly RetentionModuleRule<TEm, TCursor>[]
  now?: Date
  budgetMs?: number
  clock?: () => number
  continuation?: RetentionContinuationConfig<TContinuationPayload>
  logger?: RetentionPruneLogger
  logReport?: boolean
}

export interface RunRetentionModulePruneResult {
  moduleId: string
  results: PruneInBatchesResult[]
  errors: Array<{ table: string; error: unknown }>
  totalAffected: number
  totalScanned: number
  totalBatches: number
  durationMs: number
  hasMore: boolean
  continuationQueued: boolean
}

function toNonNegativeCount(value: number | bigint | null | undefined): number | null {
  if (typeof value === 'bigint') {
    if (value <= 0n) return 0
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value)
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value <= 0 ? 0 : Math.floor(value)
  }
  return null
}

function extractCountFromObject(value: object): number | null {
  const record = value as Record<string, unknown>
  for (const key of ['affectedRows', 'rowCount', 'numDeletedRows', 'numUpdatedRows'] as const) {
    const raw = record[key]
    if (typeof raw === 'number' || typeof raw === 'bigint') {
      const count = toNonNegativeCount(raw)
      if (count !== null) return count
    }
  }
  return null
}

/**
 * Extracts a normalized non-negative row count from MikroORM, `pg`, and Kysely
 * mutation results (`number`, `bigint`, `{ affectedRows }`, `{ rowCount }`,
 * `{ numDeletedRows }`, `{ numUpdatedRows }`, Kysely `[DeleteResult]`, or
 * `RETURNING` row arrays).
 */
export function extractAffectedRowCount(result: RetentionMutationResult): number {
  if (result == null) return 0
  if (typeof result === 'number' || typeof result === 'bigint') {
    return toNonNegativeCount(result) ?? 0
  }
  if (Array.isArray(result)) {
    if (result.length === 1 && result[0] && typeof result[0] === 'object') {
      const candidate = result[0] as Record<string, unknown>
      if ('numDeletedRows' in candidate || 'numUpdatedRows' in candidate) {
        const kyselyCount = extractCountFromObject(candidate)
        if (kyselyCount !== null) return kyselyCount
      }
    }
    return result.length
  }
  if (typeof result === 'object') {
    return extractCountFromObject(result) ?? 0
  }
  return 0
}

/**
 * Validates a job payload for the shared `retention-prune` queue.
 */
export function parseRetentionPrunePayload(payload: unknown): RetentionPrunePayload | null {
  const parsed = retentionPrunePayloadSchema.safeParse(payload)
  return parsed.success ? parsed.data : null
}

/**
 * Returns true when a shared `retention-prune` job targets `moduleId`.
 */
export function matchesRetentionPruneModule(payload: unknown, moduleId: string): boolean {
  const target = moduleId.trim()
  if (!target) return false
  const parsed = parseRetentionPrunePayload(payload)
  return parsed !== null && parsed.module === target
}

/**
 * Queue-level `coalesceBy` resolver for the shared `retention-prune` queue.
 * Collapses concurrent continuations per module id so at most one active plus
 * one pending continuation exists per module.
 */
export function retentionPruneCoalesceKey(
  payload: { module?: unknown } | null | undefined,
): string | null {
  const parsed = parseRetentionPrunePayload(payload)
  return parsed ? `${RETENTION_PRUNE_QUEUE}:${parsed.module}` : null
}

/**
 * Builds a stable coalescing key for dedicated retention queues (for example
 * `customer-accounts-cleanup-sessions`, `integration-log-pruner`, or
 * `forms-retention-purge`).
 */
export function retentionContinuationCoalesceKey(queue: string, scopeKey?: string): string {
  const normalizedQueue = queue.trim()
  if (!normalizedQueue) {
    throw new Error('[internal] Retention continuation queue name must be non-empty')
  }
  const normalizedScope = scopeKey?.trim()
  return normalizedScope ? `${normalizedQueue}:${normalizedScope}` : normalizedQueue
}

/**
 * Creates a wall-clock budget tracker that can be shared across multiple table rules
 * within a single retention handler run.
 */
export function createRetentionBudget(
  budgetMs: number = DEFAULT_RETENTION_BUDGET_MS,
  clock: () => number = () => Date.now(),
): RetentionBudget {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    throw new Error('[internal] Retention budgetMs must be a positive finite number')
  }
  const startedAtMs = clock()
  return {
    startedAtMs,
    budgetMs,
    elapsedMs(): number {
      return Math.max(0, clock() - startedAtMs)
    },
    remainingMs(): number {
      return Math.max(0, budgetMs - Math.max(0, clock() - startedAtMs))
    },
    isExhausted(): boolean {
      return Math.max(0, clock() - startedAtMs) >= budgetMs
    },
  }
}

/**
 * Builds the canonical PostgreSQL advisory lock key serializing tenant retention
 * policy writes against per-tenant retention prune batches.
 */
export function retentionTenantSettingsLockKey(tenantId: string): string {
  return `privacy_retention_settings:${tenantId.trim().toLowerCase()}`
}

/**
 * Enqueues a single continuation job on `config.queue`.
 *
 * When `coalesceKey` is provided, passes `{ coalesce: { key } }` and omits `delayMs`
 * so both local and async queue strategies honor coalescing consistently. When
 * `coalesceKey` is omitted, delegates coalescing to the queue's own `coalesceBy`.
 */
export async function enqueueRetentionContinuation<TPayload = RetentionPrunePayload>(
  config: RetentionContinuationConfig<TPayload>,
): Promise<boolean> {
  const payload = typeof config.payload === 'function'
    ? (config.payload as () => TPayload)()
    : config.payload
  const coalesceKey = config.coalesceKey?.trim()
  let enqueueOptions: RetentionContinuationEnqueueOptions | undefined
  if (coalesceKey) {
    enqueueOptions = { coalesce: { key: coalesceKey } }
  } else if (config.delayMs !== undefined && Number.isFinite(config.delayMs) && config.delayMs > 0) {
    enqueueOptions = { delayMs: Math.floor(config.delayMs) }
  }

  if (enqueueOptions) {
    await config.queue.enqueue(payload, enqueueOptions)
  } else {
    await config.queue.enqueue(payload)
  }
  return true
}

function normalizeBatchStep<TCursor>(
  raw: PruneBatchReturn<TCursor>,
): {
  affected: number
  scanned: number
  hasMore: boolean | undefined
  nextCursor: TCursor | null | undefined
} {
  if (typeof raw === 'number') {
    const affected = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
    return {
      affected,
      scanned: affected,
      hasMore: undefined,
      nextCursor: undefined,
    }
  }

  const affected = Number.isFinite(raw.affected) && raw.affected > 0 ? Math.floor(raw.affected) : 0
  const scanned = raw.scanned !== undefined && Number.isFinite(raw.scanned) && raw.scanned >= 0
    ? Math.floor(raw.scanned)
    : affected
  return {
    affected,
    scanned,
    hasMore: raw.hasMore,
    nextCursor: raw.nextCursor,
  }
}

function emitPruneReportAndMetrics(
  result: PruneInBatchesResult,
  logger: RetentionPruneLogger,
  logReport: boolean,
): void {
  if (logReport) {
    logger.info('Operational retention prune completed', {
      moduleId: result.moduleId,
      table: result.table,
      action: result.action,
      windowDays: result.windowDays,
      cutoff: result.cutoff ? result.cutoff.toISOString() : null,
      disabled: result.disabled,
      affected: result.affected,
      scanned: result.scanned,
      batches: result.batches,
      durationMs: result.durationMs,
      budgetExhausted: result.budgetExhausted,
      maxBatchesReached: result.maxBatchesReached,
      continuationQueued: result.continuationQueued,
    })
  }

  if (!result.disabled) {
    recordTelemetryMetric({
      kind: 'counter',
      name: 'om.retention.rows_pruned',
      value: result.affected,
      labels: {
        module: result.moduleId,
        table: result.table,
        action: result.action,
      },
    })
    recordTelemetryMetric({
      kind: 'histogram',
      name: 'om.retention.duration',
      value: result.durationMs / 1_000,
      unit: 's',
      labels: {
        module: result.moduleId,
        table: result.table,
        action: result.action,
        continuation_queued: result.continuationQueued,
      },
    })
  }
}

export async function pruneInBatches<
  TEm = EntityManager,
  TCursor = string,
  TContinuationPayload = RetentionPrunePayload,
>(
  options: PruneInBatchesWithEmOptions<TEm, TCursor, TContinuationPayload>,
): Promise<PruneInBatchesResult>
export async function pruneInBatches<
  TCursor = string,
  TContinuationPayload = RetentionPrunePayload,
>(
  options: PruneInBatchesWithoutEmOptions<TCursor, TContinuationPayload>,
): Promise<PruneInBatchesResult>
export async function pruneInBatches<
  TEm = EntityManager,
  TCursor = string,
  TContinuationPayload = RetentionPrunePayload,
>(
  options: PruneInBatchesOptions<TEm, TCursor, TContinuationPayload>,
): Promise<PruneInBatchesResult> {
  const moduleId = options.moduleId.trim()
  const table = options.table.trim()
  if (!moduleId) {
    throw new Error('[internal] pruneInBatches requires a non-empty moduleId')
  }
  if (!table) {
    throw new Error('[internal] pruneInBatches requires a non-empty table')
  }

  const action: RetentionPruneAction = options.action ?? 'delete'
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error('[internal] pruneInBatches batchSize must be a positive integer')
  }
  if (options.maxBatches !== undefined && (!Number.isSafeInteger(options.maxBatches) || options.maxBatches <= 0)) {
    throw new Error('[internal] pruneInBatches maxBatches must be a positive integer')
  }

  const clock = options.clock ?? (() => Date.now())
  const logger = options.logger ?? defaultLogger
  const logReport = options.logReport ?? true
  const windowDays = options.windowDays === undefined ? null : options.windowDays
  const explicitlyDisabled = options.windowDays === null

  if (explicitlyDisabled) {
    const disabledResult: PruneInBatchesResult = {
      moduleId,
      table,
      action,
      windowDays: null,
      cutoff: null,
      disabled: true,
      affected: 0,
      scanned: 0,
      batches: 0,
      durationMs: 0,
      budgetExhausted: false,
      maxBatchesReached: false,
      hasMore: false,
      continuationQueued: false,
    }
    emitPruneReportAndMetrics(disabledResult, logger, logReport)
    return disabledResult
  }

  const cutoff = options.cutoff !== undefined
    ? options.cutoff
    : typeof options.windowDays === 'number'
      ? computeRetentionCutoff(options.windowDays, options.now ?? new Date())
      : null

  const budget = options.budget ?? createRetentionBudget(options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS, clock)
  const runStartedAtMs = clock()

  return withTelemetrySpan(
    'retention.prune',
    async (span) => {
      let affected = 0
      let scanned = 0
      let batches = 0
      let budgetExhausted = false
      let maxBatchesReached = false
      let hasMore = false
      let cursor: TCursor | undefined = options.initialCursor

      try {
        if (budget.isExhausted()) {
          budgetExhausted = true
          hasMore = true
        } else {
          for (;;) {
            const batchIndex = batches
            const remainingBudgetMs = budget.remainingMs()

            const rawStep = options.em && options.transactional !== false
              ? await options.em.transactional((txEm) =>
                  options.runBatch({
                    em: txEm,
                    batchSize,
                    batchIndex,
                    cursor,
                    cutoff,
                    remainingBudgetMs,
                  }),
                )
              : await (options.runBatch as (ctx: PruneBatchContext<TEm | undefined, TCursor>) => Promise<PruneBatchReturn<TCursor>>)({
                  em: options.em as unknown as TEm | undefined,
                  batchSize,
                  batchIndex,
                  cursor,
                  cutoff,
                  remainingBudgetMs,
                })

            const step = normalizeBatchStep(rawStep)
            affected += step.affected
            scanned += step.scanned
            batches += 1

            const stepHasMore = step.hasMore !== undefined
              ? step.hasMore
              : step.nextCursor !== null && step.scanned >= batchSize

            if (!stepHasMore) {
              hasMore = false
              break
            }

            if (step.nextCursor !== undefined && step.nextCursor === cursor && step.affected === 0) {
              logger.warn('Stopping retention prune due to non-advancing pagination cursor', {
                moduleId,
                table,
                batches,
              })
              hasMore = false
              break
            }

            if (step.nextCursor !== undefined && step.nextCursor !== null) {
              cursor = step.nextCursor
            }

            if (budget.isExhausted()) {
              budgetExhausted = true
              hasMore = true
              break
            }

            if (options.maxBatches !== undefined && batches >= options.maxBatches) {
              maxBatchesReached = true
              hasMore = true
              break
            }
          }
        }
      } catch (error) {
        logger.error('Operational retention prune failed', {
          moduleId,
          table,
          action,
          batches,
          affected,
          err: error,
        })
        reportTelemetryError(error, {
          module: moduleId,
          code: 'retention.prune_failed',
          attributes: { table, action },
        })
        throw error
      }

      let continuationQueued = false
      if (hasMore && options.continuation) {
        try {
          continuationQueued = await enqueueRetentionContinuation(options.continuation)
        } catch (error) {
          logger.error('Failed to enqueue operational retention continuation', {
            moduleId,
            table,
            action,
            err: error,
          })
          reportTelemetryError(error, {
            module: moduleId,
            code: 'retention.continuation_enqueue_failed',
            attributes: { table, action },
          })
        }
      }

      const durationMs = Math.max(0, clock() - runStartedAtMs)
      const result: PruneInBatchesResult = {
        moduleId,
        table,
        action,
        windowDays,
        cutoff,
        disabled: false,
        affected,
        scanned,
        batches,
        durationMs,
        budgetExhausted,
        maxBatchesReached,
        hasMore,
        continuationQueued,
      }

      span.setAttributes({
        'retention.module': moduleId,
        'retention.table': table,
        'retention.action': action,
        'retention.affected': affected,
        'retention.batches': batches,
        'retention.budget_exhausted': budgetExhausted,
        'retention.continuation_queued': continuationQueued,
      })

      emitPruneReportAndMetrics(result, logger, logReport)
      return result
    },
    {
      kind: 'internal',
      attributes: {
        'retention.module': moduleId,
        'retention.table': table,
        'retention.action': action,
      },
    },
  )
}

/**
 * Runs all operational retention rules for one module under a single shared
 * handler-run time budget, isolating per-table errors so one failing table never
 * blocks the rest of the module (or other handlers on the shared queue), and
 * enqueues at most one coalesced continuation when any rule still has work left.
 */
export async function runRetentionModulePrune<
  TEm = EntityManager,
  TContinuationPayload = RetentionPrunePayload,
  TCursor = string,
>(
  options: RunRetentionModulePruneOptions<TEm, TContinuationPayload, TCursor>,
): Promise<RunRetentionModulePruneResult> {
  const moduleId = options.moduleId.trim()
  if (!moduleId) {
    throw new Error('[internal] runRetentionModulePrune requires a non-empty moduleId')
  }

  const clock = options.clock ?? (() => Date.now())
  const logger = options.logger ?? defaultLogger
  const now = options.now ?? new Date()
  const budget = createRetentionBudget(options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS, clock)
  const startedAtMs = clock()

  const logReport = options.logReport ?? true
  const results: PruneInBatchesResult[] = []
  const errors: Array<{ table: string; error: unknown }> = []

  for (const rule of options.rules) {
    try {
      const ruleResult = await pruneInBatches({
        moduleId,
        table: rule.table,
        action: rule.action,
        windowDays: rule.windowDays,
        cutoff: rule.cutoff,
        now,
        em: options.em,
        transactional: rule.transactional,
        batchSize: rule.batchSize,
        maxBatches: rule.maxBatches,
        initialCursor: rule.initialCursor,
        budget,
        clock,
        logger,
        logReport: false,
        runBatch: rule.runBatch,
      })
      results.push(ruleResult)
    } catch (error) {
      errors.push({ table: rule.table, error })
    }
  }

  const hasMore = results.some((entry) => entry.hasMore)
  let continuationQueued = false
  if (hasMore && options.continuation) {
    try {
      continuationQueued = await enqueueRetentionContinuation(options.continuation)
    } catch (error) {
      logger.error('Failed to enqueue operational retention continuation', {
        moduleId,
        err: error,
      })
      reportTelemetryError(error, {
        module: moduleId,
        code: 'retention.continuation_enqueue_failed',
      })
    }
  }

  let totalAffected = 0
  let totalScanned = 0
  let totalBatches = 0
  for (const entry of results) {
    if (entry.hasMore && continuationQueued) {
      entry.continuationQueued = true
    }
    if (logReport) {
      logger.info('Operational retention prune completed', {
        moduleId: entry.moduleId,
        table: entry.table,
        action: entry.action,
        windowDays: entry.windowDays,
        cutoff: entry.cutoff ? entry.cutoff.toISOString() : null,
        disabled: entry.disabled,
        affected: entry.affected,
        scanned: entry.scanned,
        batches: entry.batches,
        durationMs: entry.durationMs,
        budgetExhausted: entry.budgetExhausted,
        maxBatchesReached: entry.maxBatchesReached,
        continuationQueued: entry.continuationQueued,
      })
    }
    totalAffected += entry.affected
    totalScanned += entry.scanned
    totalBatches += entry.batches
  }

  return {
    moduleId,
    results,
    errors,
    totalAffected,
    totalScanned,
    totalBatches,
    durationMs: Math.max(0, clock() - startedAtMs),
    hasMore,
    continuationQueued,
  }
}
