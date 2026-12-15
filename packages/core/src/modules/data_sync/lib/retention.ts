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

export const DATA_SYNC_MODULE_ID = 'data_sync'
export const SYNC_RUNS_TABLE = 'sync_runs'
export const DATA_SYNC_RETENTION_WORKER_ID = 'data_sync:retention-prune'
export const DATA_SYNC_RETENTION_SCHEDULE_KEY = 'data_sync:retention-prune'

export const SYNC_RUNS_RETENTION_ENV_VAR = 'OM_DATA_SYNC_SYNC_RUNS_RETENTION_DAYS'
export const DEFAULT_SYNC_RUNS_RETENTION_DAYS = 90

export const TERMINAL_SYNC_RUN_STATUSES = ['completed', 'failed', 'cancelled'] as const
export const ACTIVE_SYNC_RUN_STATUSES = ['pending', 'running', 'paused'] as const

const logger = createLogger(DATA_SYNC_MODULE_ID).child({ component: 'retention' })

export function readSyncRunsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    SYNC_RUNS_RETENTION_ENV_VAR,
    DEFAULT_SYNC_RUNS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type DataSyncRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: DataSyncRetentionContinuationProducer | null = null

export function getDataSyncRetentionContinuationQueue(): DataSyncRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetDataSyncRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Deletes one bounded batch of terminal sync runs (`completed`, `failed`, `cancelled`,
 * including soft-deleted rows) whose `updated_at` timestamp is strictly older than `cutoff`.
 *
 * Active and non-terminal runs (`pending`, `running`, `paused`) are always preserved, and
 * `sync_cursors`, `sync_mappings`, and `sync_schedules` are never touched. The full
 * eligibility predicate is repeated on the outer DELETE so any row that changed state or
 * `updated_at` concurrently after selection is left alone.
 */
export async function deleteTerminalSyncRunsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from sync_runs
     where id in (
       select id from sync_runs
       where status in ('completed', 'failed', 'cancelled')
         and updated_at < ?
       limit ?
     )
       and status in ('completed', 'failed', 'cancelled')
       and updated_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneDataSyncOperationalDataOptions {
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

export async function pruneDataSyncOperationalData(
  options: PruneDataSyncOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const windowDays = readSyncRunsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: DATA_SYNC_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: DATA_SYNC_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: DATA_SYNC_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: SYNC_RUNS_TABLE,
        action: 'delete',
        windowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteTerminalSyncRunsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerDataSyncRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: DATA_SYNC_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: DATA_SYNC_RETENTION_SCHEDULE_KEY,
      name: 'Data sync operational retention prune',
      description: 'Prunes terminal data sync runs past their retention window on an installation-wide daily schedule.',
    },
    options,
  )
}
