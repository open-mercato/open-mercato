import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { BACKUPS_VERIFY_QUEUE, type BackupVerifyJobPayload } from '../lib/runService'
import { executeBackupVerify } from '../lib/verifyService'

export const metadata: WorkerMeta = {
  queue: BACKUPS_VERIFY_QUEUE,
  id: 'backups:verify',
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<BackupVerifyJobPayload>,
  _ctx: JobContext,
): Promise<void> {
  if (!job.payload?.runId) return
  const container = await createRequestContainer()
  await executeBackupVerify(container, job.payload)
}
