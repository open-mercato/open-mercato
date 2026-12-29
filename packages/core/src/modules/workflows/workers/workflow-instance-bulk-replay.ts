import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ProgressService } from '../../progress/lib/progressService'
import {
  WORKFLOW_INSTANCE_BULK_REPLAY_QUEUE,
  runBulkReplay,
  type BulkReplayJobPayload,
} from '../lib/bulk-replay'
import { reportErrorSafely } from '../lib/report-error-safely'
import { tryResolve } from '../lib/tryResolve'

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export const metadata: WorkerMeta = {
  queue: WORKFLOW_INSTANCE_BULK_REPLAY_QUEUE,
  id: 'workflows:instance-bulk-replay',
  // Replay re-executes real workflows; one batch at a time keeps a bulk retry
  // from becoming its own load spike.
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<BulkReplayJobPayload>,
  _ctx: HandlerContext
): Promise<void> {
  const container = await createRequestContainer()

  try {
    await runBulkReplay({
      container,
      progressJobId: job.payload.progressJobId,
      action: job.payload.action,
      ids: job.payload.ids,
      scope: job.payload.scope,
    })
  } catch (error) {
    reportErrorSafely(error, {
      module: 'workflows',
      code: 'workflows.bulk_replay.worker_failed',
    })
    const progressService = job.payload.progressJobId
      ? tryResolve<ProgressService>(container, 'progressService')
      : undefined
    if (progressService && job.payload.progressJobId) {
      await progressService.failJob(
        job.payload.progressJobId,
        {
          errorMessage: error instanceof Error ? error.message : 'Workflow bulk replay failed',
        },
        {
          tenantId: job.payload.scope.tenantId,
          organizationId: job.payload.scope.organizationId,
          userId: job.payload.scope.userId,
        }
      )
    }
    throw error
  } finally {
    if (typeof (container as { dispose?: () => Promise<void> }).dispose === 'function') {
      await (container as { dispose: () => Promise<void> }).dispose()
    }
  }
}
