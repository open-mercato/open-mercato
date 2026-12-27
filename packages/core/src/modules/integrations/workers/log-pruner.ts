import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type {
  PruneInBatchesResult,
  RetentionContinuationQueue,
  RetentionPruneLogger,
} from '@open-mercato/shared/lib/retention/prune'
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import type { IntegrationLogService } from '../lib/log-service'
import {
  getIntegrationLogPrunerContinuationQueue,
  INTEGRATION_LOG_PRUNER_QUEUE,
  INTEGRATION_LOG_PRUNER_WORKER_ID,
  parseIntegrationLogPrunerPayload,
  pruneIntegrationLogs,
  type IntegrationLogPrunerPayload,
} from '../lib/retention'

export type { IntegrationLogPrunerPayload }

export const metadata: WorkerMeta = {
  queue: INTEGRATION_LOG_PRUNER_QUEUE,
  id: INTEGRATION_LOG_PRUNER_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export interface HandleIntegrationLogPrunerOptions {
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<IntegrationLogPrunerPayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

const lazyContinuationQueue: RetentionContinuationQueue<IntegrationLogPrunerPayload> = {
  enqueue: (payload, enqueueOptions) =>
    getIntegrationLogPrunerContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handleIntegrationLogPrunerJob(
  job: QueuedJob<IntegrationLogPrunerPayload>,
  ctx: HandlerContext,
  options?: HandleIntegrationLogPrunerOptions,
): Promise<PruneInBatchesResult> {
  const parsed = parseIntegrationLogPrunerPayload(job.payload)
  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  const result = await pruneIntegrationLogs({
    em,
    ...(parsed.kind === 'scoped'
      ? { scope: parsed.scope, retentionDays: parsed.retentionDays }
      : {}),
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

  if (parsed.kind === 'scoped' && result.affected > 0) {
    const logService = ctx.resolve<IntegrationLogService>('integrationLogService')
    const scopedLogger = logService.scoped('integrations', parsed.scope)
    await scopedLogger.info(
      `Pruned ${result.affected} log entries older than ${parsed.retentionDays} days`,
    )
  }

  return result
}

export default async function handle(
  job: QueuedJob<IntegrationLogPrunerPayload>,
  ctx: HandlerContext,
): Promise<void> {
  await handleIntegrationLogPrunerJob(job, ctx)
}
