import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readAccessSubject } from '@open-mercato/shared/lib/access/job'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ProgressService } from '../../progress/lib/progressService'
import {
  CUSTOMERS_DEALS_BULK_UPDATE_OWNER_QUEUE,
  bulkUpdateDealOwnerWithProgress,
  toBulkDealsProgressUserId,
  type CustomersDealsBulkUpdateOwnerJobPayload,
} from '../lib/bulkDeals'

const logger = createLogger('customers')
const DEFAULT_ERROR_MESSAGE = 'Bulk deal owner update failed'

export const metadata: WorkerMeta = {
  queue: CUSTOMERS_DEALS_BULK_UPDATE_OWNER_QUEUE,
  id: 'customers:deals-bulk-update-owner',
  concurrency: 1,
}

function toSafeProgressErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return DEFAULT_ERROR_MESSAGE
  const trimmed = error.message.trim()
  if (!trimmed || trimmed.startsWith('[internal]')) return DEFAULT_ERROR_MESSAGE
  return trimmed
}

export default async function handle(
  job: QueuedJob<CustomersDealsBulkUpdateOwnerJobPayload>,
  _ctx: JobContext,
): Promise<void> {
  const container = await createRequestContainer()

  try {
    await bulkUpdateDealOwnerWithProgress({
      container,
      progressJobId: job.payload.progressJobId,
      ids: job.payload.ids,
      ownerUserId: job.payload.ownerUserId,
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
            code: 'customers.bulk_deal_owner_fail_job_failed',
            attributes: { progressJobId },
          })
        } catch (telemetryErr) {
          logger.warn('Failed to report bulk owner failJob error', {
            component: 'customers.deals.bulk-update-owner',
            err: telemetryErr,
          })
        }
        logger.warn('Failed to mark bulk deal owner progress job as failed', {
          component: 'customers.deals.bulk-update-owner',
          progressJobId,
          err: failErr,
        })
      }
    }
    throw error
  }
}
