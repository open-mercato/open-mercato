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
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  getSyncExcelRetentionContinuationQueue,
  pruneSyncExcelUploads,
  SYNC_EXCEL_MODULE_ID,
  type SyncExcelAttachmentReleaser,
  type SyncExcelRunStatusReader,
} from '../lib/retention'

export type { RetentionPrunePayload as SyncExcelRetentionPrunePayload }

const logger = createLogger(SYNC_EXCEL_MODULE_ID).child({ component: 'retention-worker' })

export const metadata: WorkerMeta = {
  queue: 'retention-prune',
  id: 'sync_excel:retention-prune',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  hasRegistration?: (name: string) => boolean
  resolve: <T = unknown>(name: string) => T
}

export interface HandleSyncExcelRetentionPruneOptions {
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<RetentionPrunePayload> | null
  attachmentService?: SyncExcelAttachmentReleaser | null
  syncRunService?: SyncExcelRunStatusReader | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

const lazyContinuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = {
  enqueue: (payload, enqueueOptions) =>
    getSyncExcelRetentionContinuationQueue().enqueue(payload, enqueueOptions),
}

function tryResolveService<T>(ctx: HandlerContext, name: string): T | null {
  if (typeof ctx.hasRegistration === 'function' && !ctx.hasRegistration(name)) {
    return null
  }
  try {
    return ctx.resolve<T>(name) ?? null
  } catch {
    return null
  }
}

export async function handleSyncExcelRetentionPruneJob(
  job: QueuedJob<RetentionPrunePayload>,
  ctx: HandlerContext,
  options?: HandleSyncExcelRetentionPruneOptions,
): Promise<PruneInBatchesResult | null> {
  if (!matchesRetentionPruneModule(job.payload, SYNC_EXCEL_MODULE_ID)) {
    return null
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  const attachmentService = options?.attachmentService !== undefined
    ? options.attachmentService
    : tryResolveService<SyncExcelAttachmentReleaser>(ctx, 'attachmentService')

  const syncRunService = options?.syncRunService !== undefined
    ? options.syncRunService
    : tryResolveService<SyncExcelRunStatusReader>(ctx, 'dataSyncRunService')

  const continuationQueue = options?.continuationQueue !== undefined
    ? options.continuationQueue
    : lazyContinuationQueue

  return pruneSyncExcelUploads({
    em,
    attachmentService,
    syncRunService,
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
  if (!matchesRetentionPruneModule(job.payload, SYNC_EXCEL_MODULE_ID)) {
    return
  }

  try {
    await handleSyncExcelRetentionPruneJob(job, ctx)
  } catch (error) {
    logger.error('Sync Excel operational retention prune handler failed', {
      moduleId: SYNC_EXCEL_MODULE_ID,
      err: error,
    })
    reportTelemetryError(error, {
      module: SYNC_EXCEL_MODULE_ID,
      code: 'sync_excel.retention_prune_failed',
    })
  }
}
