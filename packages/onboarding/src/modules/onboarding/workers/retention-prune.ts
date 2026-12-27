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
  ONBOARDING_REQUESTS_TABLE,
  pruneOnboardingOperationalData,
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

export type HandleOnboardingRetentionPruneResult = PruneInBatchesResult & {
  results: PruneInBatchesResult[]
  errors: Array<{ table: string; error: unknown }>
  totalAffected: number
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
): Promise<HandleOnboardingRetentionPruneResult | null> {
  if (!matchesRetentionPruneModule(job.payload, ONBOARDING_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  const combined = await pruneOnboardingOperationalData({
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

  const primaryResult =
    combined.results.find((entry) => entry.table === ONBOARDING_REQUESTS_TABLE)
    ?? combined.results[0]

  if (!primaryResult) {
    throw combined.errors[0]?.error ?? new Error('[internal] Onboarding retention prune failed')
  }

  return {
    ...primaryResult,
    hasMore: combined.hasMore,
    continuationQueued: combined.continuationQueued,
    results: combined.results,
    errors: combined.errors,
    totalAffected: combined.totalAffected,
  }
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
    await pruneOnboardingOperationalData({
      em,
      continuationQueue: lazyContinuationQueue,
    })
  } catch (error) {
    logger.error('Onboarding operational retention prune handler failed', { err: error })
    reportTelemetryError(error, {
      module: ONBOARDING_MODULE_ID,
      code: 'retention.prune_failed',
    })
  }
}
