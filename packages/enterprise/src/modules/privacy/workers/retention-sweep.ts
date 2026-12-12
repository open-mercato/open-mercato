import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { PRIVACY_RETENTION_QUEUE } from '../lib/constants'
import type { PrivacyRequestService } from '../lib/requestService'

export const metadata: WorkerMeta = {
  queue: PRIVACY_RETENTION_QUEUE,
  id: 'privacy:retention-sweep',
  concurrency: 1,
}

export default async function handle(_job: QueuedJob<Record<string, unknown>>, _ctx: JobContext): Promise<void> {
  const container = await createRequestContainer()
  const service = container.resolve('privacyRequestService') as PrivacyRequestService
  await service.runRetentionSweep()
}
