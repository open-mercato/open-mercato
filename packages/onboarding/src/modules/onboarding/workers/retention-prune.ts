import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  matchesRetentionPruneModule,
  type PruneInBatchesResult,
  type RetentionContinuationQueue,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import {
  getOnboardingRetentionContinuationQueue,
  ONBOARDING_MODULE_ID,
  pruneOnboardingRequests,
} from '../lib/retention'

const logger = createLogger(ONBOARDING_MODULE_ID).child({ component: 'retention' })

export const metadata: WorkerMeta = {
  queue: 'retention-prune',
  id: 'onboarding:retention-prune',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export interface HandleOnboardingRetentionPruneOptions {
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
  enqueue: async (payload, enqueueOptions) => {
    const queue = await getOnboardingRetentionContinuationQueue()
    return queue.enqueue(payload, enqueueOptions)
  },
}

export async function handleOnboardingRetentionPruneJob(
  job: QueuedJob<unknown>,
  ctx: HandlerContext,
  options?: HandleOnboardingRetentionPruneOptions,
): Promise<PruneInBatchesResult | null> {
  if (!matchesRetentionPruneModule(job.payload, ONBOARDING_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  return pruneOnboardingRequests({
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
  job: QueuedJob<unknown>,
  ctx: HandlerContext,
): Promise<void> {
  if (!matchesRetentionPruneModule(job.payload, ONBOARDING_MODULE_ID)) {
    return
  }

  let em: EntityManager
  try {
    const rawEm = ctx.resolve<EntityManager>('em')
    em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm
  } catch (error) {
    logger.error('Failed to resolve EntityManager for onboarding retention prune', { err: error })
    reportTelemetryError(error, {
      module: ONBOARDING_MODULE_ID,
      code: 'retention.em_resolve_failed',
    })
    return
  }

  try {
    await pruneOnboardingRequests({
      em,
      continuationQueue: lazyContinuationQueue,
    })
  } catch {
    // pruneInBatches already logged and reported the telemetry error.
    // Isolate failures so other module handlers on the shared retention-prune queue are not blocked.
  }
}
