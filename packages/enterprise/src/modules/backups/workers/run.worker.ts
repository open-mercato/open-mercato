import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { BACKUPS_RUN_QUEUE, executeBackupRun, type BackupRunJobPayload } from '../lib/runService'

export const metadata: WorkerMeta = {
  queue: BACKUPS_RUN_QUEUE,
  id: 'backups:run',
  concurrency: 1,
  schedulerSafe: true,
}

export default async function handle(
  job: QueuedJob<BackupRunJobPayload>,
  _ctx: JobContext,
): Promise<void> {
  const container = await createRequestContainer()
  await executeBackupRun(container, job.payload ?? {})
}
