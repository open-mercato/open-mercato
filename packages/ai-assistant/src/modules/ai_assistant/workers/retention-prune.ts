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
  AI_ASSISTANT_MODULE_ID,
  AI_ASSISTANT_RETENTION_WORKER_ID,
  getAiAssistantRetentionContinuationQueue,
  pruneAiAssistantOperationalData,
} from '../lib/retention'

export type { RetentionPrunePayload as AiAssistantRetentionPrunePayload }

const logger = createLogger(AI_ASSISTANT_MODULE_ID).child({ component: 'retention-worker' })

export const metadata: WorkerMeta = {
  queue: RETENTION_PRUNE_QUEUE,
  id: AI_ASSISTANT_RETENTION_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export interface HandleAiAssistantRetentionPruneOptions {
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
    const queue = await getAiAssistantRetentionContinuationQueue()
    return queue.enqueue(payload, enqueueOptions)
  },
}

export async function handleAiAssistantRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandleAiAssistantRetentionPruneOptions,
): Promise<RunRetentionModulePruneResult | null> {
  if (!matchesRetentionPruneModule(job.payload, AI_ASSISTANT_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue =
    options?.continuationQueue !== undefined
      ? options.continuationQueue
      : lazyContinuationQueue

  return pruneAiAssistantOperationalData({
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
  if (!matchesRetentionPruneModule(job.payload, AI_ASSISTANT_MODULE_ID)) {
    return
  }

  try {
    await handleAiAssistantRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('AI assistant operational retention prune handler failed', {
      moduleId: AI_ASSISTANT_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: AI_ASSISTANT_MODULE_ID,
      code: 'ai_assistant.retention_prune_failed',
    })
  }
}
