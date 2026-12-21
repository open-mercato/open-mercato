import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  matchesRetentionPruneModule,
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
  type RunRetentionModulePruneResult,
} from '@open-mercato/shared/lib/retention/prune'
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getProgressRetentionContinuationQueue,
  PROGRESS_MODULE_ID,
  PROGRESS_RETENTION_WORKER_ID,
  pruneProgressOperationalData,
} from '../lib/retention'

export type { RetentionPrunePayload as ProgressRetentionPrunePayload }

const logger = createLogger(PROGRESS_MODULE_ID).child({ component: 'retention-worker' })

export const metadata: WorkerMeta = {
  queue: RETENTION_PRUNE_QUEUE,
  id: PROGRESS_RETENTION_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export interface HandleProgressRetentionPruneOptions {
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

const lazyContinuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = {
  enqueue: (payload, enqueueOptions) =>
    getProgressRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handleProgressRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandleProgressRetentionPruneOptions,
): Promise<RunRetentionModulePruneResult | null> {
  if (!matchesRetentionPruneModule(job.payload, PROGRESS_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  return pruneProgressOperationalData({
    em,
    now: options?.now,
    batchSize: options?.batchSize,
    budgetMs: options?.budgetMs,
    maxBatches: options?.maxBatches,
    clock: options?.clock,
    env: options?.env,
    continuationQueue,
    logger: options?.logger,
    logReport: options?.logReport,
  })
}

export default async function handle(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
): Promise<void> {
  if (!matchesRetentionPruneModule(job.payload, PROGRESS_MODULE_ID)) {
    return
  }

  try {
    await handleProgressRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('Progress operational retention prune handler failed', {
      moduleId: PROGRESS_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: PROGRESS_MODULE_ID,
      code: 'progress.retention_prune_failed',
    })
  }
}
