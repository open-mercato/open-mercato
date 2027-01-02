import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readAccessSubject } from '@open-mercato/shared/lib/access/job'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ProgressService } from '../../progress/lib/progressService'
import {
  CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE,
  bulkUpdateDealStageWithProgress,
  toBulkDealsProgressUserId,
  type CustomersDealsBulkUpdateStageJobPayload,
} from '../lib/bulkDeals'

const logger = createLogger('customers')
const DEFAULT_ERROR_MESSAGE = 'Bulk deal stage update failed'

export const metadata: WorkerMeta = {
  queue: CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE,
  id: 'customers:deals-bulk-update-stage',
  concurrency: 1,
}

function toSafeProgressErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return DEFAULT_ERROR_MESSAGE
  const trimmed = error.message.trim()
  if (!trimmed || trimmed.startsWith('[internal]')) return DEFAULT_ERROR_MESSAGE
  return trimmed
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
    const progressJobId = typeof job.payload?.progressJobId === 'string' ? job.payload.progressJobId.trim() : ''
    const tenantId = typeof job.payload?.scope?.tenantId === 'string' ? job.payload.scope.tenantId.trim() : ''
    const organizationId = typeof job.payload?.scope?.organizationId === 'string' ? job.payload.scope.organizationId.trim() : ''
    if (progressJobId && tenantId && organizationId) {
      try {
        const progressService = container.resolve('progressService') as ProgressService
        await progressService.failJob(
          progressJobId,
          { errorMessage: toSafeProgressErrorMessage(error) },
          {
            tenantId,
            organizationId,
            userId: toBulkDealsProgressUserId(job.payload.scope.userId),
          },
        )
      } catch (failErr) {
        try {
          getTelemetryRuntime()?.reportError(failErr, {
            module: 'customers',
            code: 'customers.bulk_deal_stage_fail_job_failed',
            attributes: { progressJobId },
          })
        } catch (telemetryErr) {
          logger.warn('Failed to report bulk stage failJob error', {
            component: 'customers.deals.bulk-update-stage',
            err: telemetryErr,
          })
        }
        logger.warn('Failed to mark bulk deal stage progress job as failed', {
          component: 'customers.deals.bulk-update-stage',
          progressJobId,
          err: failErr,
        })
      }
    }
    throw error
  }
}
