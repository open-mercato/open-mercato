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
  getQueryIndexRetentionContinuationQueue,
  pruneQueryIndexOperationalData,
  QUERY_INDEX_MODULE_ID,
  QUERY_INDEX_RETENTION_WORKER_ID,
} from '../lib/retention'

export type { RetentionPrunePayload as QueryIndexRetentionPrunePayload }

const logger = createLogger(QUERY_INDEX_MODULE_ID).child({ component: 'retention-worker' })

export const metadata: WorkerMeta = {
  queue: RETENTION_PRUNE_QUEUE,
  id: QUERY_INDEX_RETENTION_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export interface HandleQueryIndexRetentionPruneOptions {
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
    getQueryIndexRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handleQueryIndexRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandleQueryIndexRetentionPruneOptions,
): Promise<RunRetentionModulePruneResult | null> {
  if (!matchesRetentionPruneModule(job.payload, QUERY_INDEX_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  return pruneQueryIndexOperationalData({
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
  if (!matchesRetentionPruneModule(job.payload, QUERY_INDEX_MODULE_ID)) {
    return
  }

  try {
    await handleQueryIndexRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('Query index operational retention prune handler failed', {
      moduleId: QUERY_INDEX_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: QUERY_INDEX_MODULE_ID,
      code: 'query_index.retention_prune_failed',
    })
  }
}
