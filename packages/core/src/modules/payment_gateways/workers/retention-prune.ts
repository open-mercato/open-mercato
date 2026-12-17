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
  getPaymentGatewaysRetentionContinuationQueue,
  PAYMENT_GATEWAYS_MODULE_ID,
  PAYMENT_GATEWAYS_RETENTION_WORKER_ID,
  prunePaymentGatewaysOperationalData,
} from '../lib/retention'

export type { RetentionPrunePayload as PaymentGatewaysRetentionPrunePayload }

const logger = createLogger(PAYMENT_GATEWAYS_MODULE_ID).child({ component: 'retention-worker' })

export const metadata: WorkerMeta = {
  queue: RETENTION_PRUNE_QUEUE,
  id: PAYMENT_GATEWAYS_RETENTION_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export interface HandlePaymentGatewaysRetentionPruneOptions {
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
    getPaymentGatewaysRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handlePaymentGatewaysRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandlePaymentGatewaysRetentionPruneOptions,
): Promise<RunRetentionModulePruneResult | null> {
  if (!matchesRetentionPruneModule(job.payload, PAYMENT_GATEWAYS_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  return prunePaymentGatewaysOperationalData({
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
  if (!matchesRetentionPruneModule(job.payload, PAYMENT_GATEWAYS_MODULE_ID)) {
    return
  }

  try {
    await handlePaymentGatewaysRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('Payment gateways operational retention prune handler failed', {
      moduleId: PAYMENT_GATEWAYS_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: PAYMENT_GATEWAYS_MODULE_ID,
      code: 'payment_gateways.retention_prune_failed',
    })
  }
}
