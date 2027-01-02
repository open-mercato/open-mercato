import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readAccessSubject } from '@open-mercato/shared/lib/access/job'
import type { ProgressService } from '../../progress/lib/progressService'
import {
  CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE,
  bulkUpdateDealStageWithProgress,
  type CustomersDealsBulkUpdateStageJobPayload,
} from '../lib/bulkDeals'

export const metadata: WorkerMeta = {
  queue: CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE,
  id: 'customers:deals-bulk-update-stage',
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<CustomersDealsBulkUpdateStageJobPayload>,
  _ctx: JobContext,
): Promise<void> {
  const container = await createRequestContainer()

  try {
    await bulkUpdateDealStageWithProgress({
      container,
      progressJobId: job.payload.progressJobId,
      ids: job.payload.ids,
      pipelineStageId: job.payload.pipelineStageId,
      scope: job.payload.scope,
      accessSubject: readAccessSubject(job.payload),
    })
  } catch (error) {
    const tenantId = typeof job.payload.scope?.tenantId === 'string' ? job.payload.scope.tenantId.trim() : ''
    const organizationId = typeof job.payload.scope?.organizationId === 'string' ? job.payload.scope.organizationId.trim() : ''
    if (tenantId && organizationId) {
      const progressService = container.resolve('progressService') as ProgressService
      await progressService.failJob(
        job.payload.progressJobId,
        {
          errorMessage:
            error instanceof Error ? error.message : 'Bulk deal stage update failed',
        },
        {
          tenantId,
          organizationId,
          userId: job.payload.scope.userId,
        },
      )
    }
    throw error
  }
}
