import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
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
  AUDIT_LOGS_MODULE_ID,
  AUDIT_LOGS_RETENTION_WORKER_ID,
  getAuditLogsRetentionContinuationQueue,
  pruneAuditLogsOperationalData,
  type AuditLogsActionLogPruner,
  type PruneAuditLogsOperationalDataResult,
} from '../lib/retention'

export type { RetentionPrunePayload as AuditLogsRetentionPrunePayload }

const logger = createLogger(AUDIT_LOGS_MODULE_ID).child({ component: 'retention-worker' })

export const metadata: WorkerMeta = {
  queue: RETENTION_PRUNE_QUEUE,
  id: AUDIT_LOGS_RETENTION_WORKER_ID,
  concurrency: 1,
}

type HandlerContext = JobContext & SoftResolver & {
  resolve: <T = unknown>(name: string) => T
}

export interface HandleAuditLogsRetentionPruneOptions {
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  actionLogService?: AuditLogsActionLogPruner
  continuationQueue?: RetentionContinuationQueue<RetentionPrunePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

const lazyContinuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = {
  enqueue: (payload, enqueueOptions) =>
    getAuditLogsRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handleAuditLogsRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandleAuditLogsRetentionPruneOptions,
): Promise<PruneAuditLogsOperationalDataResult | null> {
  if (!matchesRetentionPruneModule(job.payload, AUDIT_LOGS_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  return pruneAuditLogsOperationalData({
    em,
    container: ctx,
    actionLogService: options?.actionLogService,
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
  if (!matchesRetentionPruneModule(job.payload, AUDIT_LOGS_MODULE_ID)) {
    return
  }

  try {
    await handleAuditLogsRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('Audit logs operational retention prune handler failed', {
      moduleId: AUDIT_LOGS_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: AUDIT_LOGS_MODULE_ID,
      code: 'audit_logs.retention_prune_failed',
    })
  }
}
