import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  matchesRetentionPruneModule,
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getNotificationsRetentionContinuationQueue,
  NOTIFICATIONS_MODULE_ID,
  NOTIFICATIONS_RETENTION_WORKER_ID,
  pruneNotificationsOperationalData,
  type NotificationRetentionCacheContainer,
  type PruneNotificationsOperationalDataResult,
} from '../lib/retention'

export type { RetentionPrunePayload as NotificationsRetentionPrunePayload }

const logger = createLogger(NOTIFICATIONS_MODULE_ID).child({ component: 'retention-worker' })

export const metadata: WorkerMeta = {
  queue: RETENTION_PRUNE_QUEUE,
  id: NOTIFICATIONS_RETENTION_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
  container?: NotificationRetentionCacheContainer
}

export interface HandleNotificationsRetentionPruneOptions {
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  container?: NotificationRetentionCacheContainer | null
  continuationQueue?: RetentionContinuationQueue<RetentionPrunePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

const lazyContinuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = {
  enqueue: (payload, enqueueOptions) =>
    getNotificationsRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handleNotificationsRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandleNotificationsRetentionPruneOptions,
): Promise<PruneNotificationsOperationalDataResult | null> {
  if (!matchesRetentionPruneModule(job.payload, NOTIFICATIONS_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  const cacheContainer = options?.container !== undefined
    ? options.container
    : (ctx.container ?? ctx)

  return pruneNotificationsOperationalData({
    em,
    container: cacheContainer,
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
  if (!matchesRetentionPruneModule(job.payload, NOTIFICATIONS_MODULE_ID)) {
    return
  }

  try {
    await handleNotificationsRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('Notifications operational retention prune handler failed', {
      moduleId: NOTIFICATIONS_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: NOTIFICATIONS_MODULE_ID,
      code: 'notifications.retention_prune_failed',
    })
  }
}
