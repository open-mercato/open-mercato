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

export const PROGRESS_MODULE_ID = 'progress'
export const PROGRESS_JOBS_TABLE = 'progress_jobs'
export const PROGRESS_RETENTION_WORKER_ID = 'progress:retention-prune'
export const PROGRESS_RETENTION_SCHEDULE_KEY = 'progress:retention-prune'

export const PROGRESS_JOBS_RETENTION_ENV_VAR = 'OM_PROGRESS_PROGRESS_JOBS_RETENTION_DAYS'
export const DEFAULT_PROGRESS_JOBS_RETENTION_DAYS = 90

export const TERMINAL_PROGRESS_JOB_STATUSES = ['completed', 'failed', 'cancelled'] as const

const logger = createLogger(PROGRESS_MODULE_ID).child({ component: 'retention' })

export function readProgressJobsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    PROGRESS_JOBS_RETENTION_ENV_VAR,
    DEFAULT_PROGRESS_JOBS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type ProgressRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: ProgressRetentionContinuationProducer | null = null

export function getProgressRetentionContinuationQueue(): ProgressRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetProgressRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

export interface DeleteTerminalProgressJobsBatchResult {
  affected: number
  /**
   * True when at least one deleted row had a non-null `parent_job_id`, indicating
   * a parent row may have just lost its last remaining child and become eligible
   * on the next bounded batch.
   */
  deletedChildRows: boolean
}

/**
 * Deletes one bounded batch of terminal progress jobs (`completed`, `failed`,
 * `cancelled`) whose `finished_at` timestamp is strictly older than `cutoff` and
 * which currently have no remaining child rows referencing them via `parent_job_id`.
 *
 * Active `pending` and `running` jobs, terminal jobs with null or in-window
 * `finished_at`, and parent jobs with any remaining child row (active or terminal)
 * are always preserved. The full eligibility predicate — including the child
 * `not exists` check — is repeated on the outer DELETE so a row that was revived
 * from `failed` back to `running` or gained a child concurrently after selection
 * is left alone.
 */
export async function deleteTerminalProgressJobsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<DeleteTerminalProgressJobsBatchResult> {
  const { cutoff, batchSize } = options
  const result = await em.execute<Array<{ parent_job_id?: string | null }>>(
    `delete from progress_jobs as p
     where p.id in (
       select cand.id
       from progress_jobs as cand
       where cand.status in ('completed', 'failed', 'cancelled')
         and cand.finished_at is not null
         and cand.finished_at < ?
         and not exists (
           select 1
           from progress_jobs as child
           where child.parent_job_id = cand.id
         )
       limit ?
     )
       and p.status in ('completed', 'failed', 'cancelled')
       and p.finished_at is not null
       and p.finished_at < ?
       and not exists (
         select 1
         from progress_jobs as child
         where child.parent_job_id = p.id
       )
     returning p.parent_job_id`,
    [cutoff, batchSize, cutoff],
    'all',
  )

  if (Array.isArray(result)) {
    return {
      affected: result.length,
      deletedChildRows: result.some((row) => row?.parent_job_id != null),
    }
  }

  return {
    affected: extractAffectedRowCount(result as unknown as RetentionMutationResult),
    deletedChildRows: false,
  }
}

export interface PruneProgressOperationalDataOptions {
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

export async function pruneProgressOperationalData(
  options: PruneProgressOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const jobsWindowDays = readProgressJobsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: PROGRESS_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: PROGRESS_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: PROGRESS_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: PROGRESS_JOBS_TABLE,
        action: 'delete',
        windowDays: jobsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return { affected: 0, hasMore: false }
          const step = await deleteTerminalProgressJobsBatch(txEm, { cutoff, batchSize: limit })
          return {
            affected: step.affected,
            hasMore: step.affected >= limit || step.deletedChildRows,
          }
        },
      },
    ],
  })
}

export async function registerProgressRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: PROGRESS_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: PROGRESS_RETENTION_SCHEDULE_KEY,
      name: 'Progress jobs operational retention prune',
      description: 'Prunes terminal progress jobs past their retention window once no child rows remain on an installation-wide daily schedule.',
    },
    options,
  )
}
