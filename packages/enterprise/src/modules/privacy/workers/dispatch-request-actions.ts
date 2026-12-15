import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { PRIVACY_DISPATCH_QUEUE } from '../lib/constants'
import type { PrivacyDispatchJobPayload, PrivacyRequestService } from '../lib/requestService'

export const metadata: WorkerMeta = {
  queue: PRIVACY_DISPATCH_QUEUE,
  id: 'privacy:dispatch-request-actions',
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<Partial<PrivacyDispatchJobPayload>>,
  _ctx: JobContext,
): Promise<void> {
  const container = await createRequestContainer()
  const service = container.resolve('privacyRequestService') as PrivacyRequestService
  if (job.payload?.actionId && typeof job.payload.actionId === 'string') {
    await service.dispatchActionById(job.payload.actionId)
    return
  }
  await service.recoverPendingDispatches()
}
