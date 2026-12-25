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
  parseAuditLogsRetentionCursor,
  pruneAuditLogsOperationalData,
  type AuditLogsActionLogPruner,
  type AuditLogsRetentionCursor,
  type AuditLogsRetentionPrunePayload,
  type PruneAuditLogsOperationalDataResult,
} from '../lib/retention'

export type { AuditLogsRetentionCursor, AuditLogsRetentionPrunePayload }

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
  tenantPageSize?: number
  maxScanPages?: number
  cursor?: AuditLogsRetentionCursor | null
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  actionLogService?: AuditLogsActionLogPruner
  continuationQueue?: RetentionContinuationQueue<AuditLogsRetentionPrunePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

const lazyContinuationQueue: RetentionContinuationQueue<AuditLogsRetentionPrunePayload> = {
  enqueue: (payload, enqueueOptions) =>
    getAuditLogsRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

export async function handleAuditLogsRetentionPruneJob(
  job: QueuedJob<AuditLogsRetentionPrunePayload>,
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
  const cursor = options?.cursor !== undefined
    ? options.cursor
    : parseAuditLogsRetentionCursor((job.payload as { cursor?: unknown } | null | undefined)?.cursor)

  return pruneAuditLogsOperationalData({
    em,
    container: ctx,
    actionLogService: options?.actionLogService,
    now: options?.now,
    batchSize: options?.batchSize,
    budgetMs: options?.budgetMs,
    maxBatches: options?.maxBatches,
    tenantPageSize: options?.tenantPageSize,
    maxScanPages: options?.maxScanPages,
    cursor,
    clock: options?.clock,
    env: options?.env,
    continuationQueue,
    logger: options?.logger,
    logReport: options?.logReport,
  })
}

export default async function handle(
  job: QueuedJob<AuditLogsRetentionPrunePayload>,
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
