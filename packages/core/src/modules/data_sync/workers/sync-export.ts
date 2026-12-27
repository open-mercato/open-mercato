import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { finalizeFailedRun } from '../lib/failed-run'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveProgressService } from '../lib/resolve-progress-service'
import type { SyncEngine } from '../lib/sync-engine'
import type { SyncRunService } from '../lib/sync-run-service'
import {
  DATA_SYNC_EXPORT_QUEUE,
  DATA_SYNC_LOCK_DURATION_MS,
  DATA_SYNC_MAX_STALLED_COUNT,
} from '../lib/queue-policy'
import { failAbandonedRun } from '../lib/abandoned-run'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readAccessSubject } from '@open-mercato/shared/lib/access/job'

const logger = createLogger('data_sync').child({ component: 'sync-export' })

type SyncJobPayload = {
  runId: string
  batchSize: number
  scope: {
    organizationId: string
    tenantId: string
    userId?: string | null
  }
}

export const metadata: WorkerMeta = {
  queue: DATA_SYNC_EXPORT_QUEUE,
  id: 'data-sync:export',
  concurrency: 5,
  lockDuration: DATA_SYNC_LOCK_DURATION_MS,
  maxStalledCount: DATA_SYNC_MAX_STALLED_COUNT,
  // Declared on the worker, not on the enqueueing queue: the abandonment this reports is a worker
  // restart, and the process that restarts never constructs the producer's queue instance.
  onJobAbandoned: failAbandonedRun,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob<SyncJobPayload>, ctx: HandlerContext): Promise<void> {
  try {
    const engine = ctx.resolve<SyncEngine>('dataSyncEngine')
    await engine.runExport(job.payload.runId, job.payload.batchSize, job.payload.scope, {
      accessSubject: readAccessSubject(job.payload),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Data sync export worker failed'
    const errorStack = error instanceof Error ? error.stack : undefined

    try {
      const syncRunService = ctx.resolve<SyncRunService>('dataSyncRunService')
      const progressService = resolveProgressService(ctx)
      await finalizeFailedRun(syncRunService, progressService, job.payload.runId, job.payload.scope, message, errorStack)
    } catch (finalizeError) {
      reportTelemetryError(finalizeError, { module: 'data_sync', code: 'data_sync.worker_finalization_failed' })
      logger.error('Failed to finalize crashed export worker job', { err: finalizeError })
    }

    throw error
  }
}
