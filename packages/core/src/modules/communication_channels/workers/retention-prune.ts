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
  COMMUNICATION_CHANNELS_MODULE_ID,
  COMMUNICATION_CHANNELS_RETENTION_WORKER_ID,
  getCommunicationChannelsRetentionContinuationQueue,
  pruneCommunicationChannelsOperationalData,
} from '../lib/retention'

export type { RetentionPrunePayload as CommunicationChannelsRetentionPrunePayload }

const logger = createLogger(COMMUNICATION_CHANNELS_MODULE_ID).child({
  component: 'retention-worker',
})

export const metadata: WorkerMeta = {
  queue: RETENTION_PRUNE_QUEUE,
  id: COMMUNICATION_CHANNELS_RETENTION_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export interface HandleCommunicationChannelsRetentionPruneOptions {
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
    getCommunicationChannelsRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handleCommunicationChannelsRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandleCommunicationChannelsRetentionPruneOptions,
): Promise<RunRetentionModulePruneResult | null> {
  if (!matchesRetentionPruneModule(job.payload, COMMUNICATION_CHANNELS_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue =
    options?.continuationQueue !== undefined ? options.continuationQueue : lazyContinuationQueue

  return pruneCommunicationChannelsOperationalData({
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
  if (!matchesRetentionPruneModule(job.payload, COMMUNICATION_CHANNELS_MODULE_ID)) {
    return
  }

  try {
    await handleCommunicationChannelsRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('Communication channels operational retention prune handler failed', {
      moduleId: COMMUNICATION_CHANNELS_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: COMMUNICATION_CHANNELS_MODULE_ID,
      code: 'communication_channels.retention_prune_failed',
    })
  }
}
