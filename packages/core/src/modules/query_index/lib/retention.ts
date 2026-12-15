import type { EntityManager } from '@mikro-orm/postgresql'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  extractAffectedRowCount,
  RETENTION_PRUNE_QUEUE,
  retentionPruneCoalesceKey,
  runRetentionModulePrune,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
  type RunRetentionModulePruneResult,
} from '@open-mercato/shared/lib/retention/prune'
import {
  registerRetentionSchedule,
  type RegisterRetentionScheduleResult,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'

export const QUERY_INDEX_MODULE_ID = 'query_index'
export const INDEXER_ERROR_LOGS_TABLE = 'indexer_error_logs'
export const INDEXER_ERROR_LOGS_OCCURRED_INDEX_NAME = 'indexer_error_logs_occurred_idx'
export const QUERY_INDEX_RETENTION_WORKER_ID = 'query_index:retention-prune'
export const QUERY_INDEX_RETENTION_SCHEDULE_KEY = 'query_index:retention-prune'

export const INDEXER_ERROR_LOGS_RETENTION_ENV_VAR = 'OM_QUERY_INDEX_INDEXER_ERROR_LOGS_RETENTION_DAYS'
export const DEFAULT_INDEXER_ERROR_LOGS_RETENTION_DAYS = 30

const logger = createLogger(QUERY_INDEX_MODULE_ID).child({ component: 'retention' })

export function readIndexerErrorLogsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    INDEXER_ERROR_LOGS_RETENTION_ENV_VAR,
    DEFAULT_INDEXER_ERROR_LOGS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type QueryIndexRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: QueryIndexRetentionContinuationProducer | null = null

export function getQueryIndexRetentionContinuationQueue(): QueryIndexRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetQueryIndexRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Deletes one bounded batch of `indexer_error_logs` rows whose `occurred_at`
 * timestamp is strictly older than `cutoff`, installation-wide (including both
 * tenant-scoped rows and platform-wide rows with `tenant_id IS NULL`).
 *
 * Active and soft-deleted `entity_indexes`, `search_tokens`, `entity_index_coverage`,
 * `entity_index_jobs`, and `indexer_status_logs` rows are intentionally untouched by
 * operational log retention. The full age predicate is repeated on the outer DELETE
 * so any row modified concurrently after selection is left alone.
 */
export async function deleteExpiredIndexerErrorLogsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from indexer_error_logs
     where id in (
       select id from indexer_error_logs
       where occurred_at < ?
       limit ?
     )
       and occurred_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneQueryIndexOperationalDataOptions {
  em: EntityManager
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<RetentionPrunePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

export async function pruneQueryIndexOperationalData(
  options: PruneQueryIndexOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const errorLogsWindowDays = readIndexerErrorLogsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: QUERY_INDEX_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: QUERY_INDEX_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: QUERY_INDEX_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: INDEXER_ERROR_LOGS_TABLE,
        action: 'delete',
        windowDays: errorLogsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredIndexerErrorLogsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerQueryIndexRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: QUERY_INDEX_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: QUERY_INDEX_RETENTION_SCHEDULE_KEY,
      name: 'Query index error logs retention prune',
      description: 'Prunes expired indexer error logs (tenant-scoped and tenant-less) past their retention window on an installation-wide daily schedule.',
    },
    options,
  )
}

/**
 * Uniform module-level alias for `configs.register-retention-schedules`.
 */
export const registerRetentionSchedules = registerQueryIndexRetentionSchedule
