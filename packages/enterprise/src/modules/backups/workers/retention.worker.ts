import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { executeBackupRetention } from '../lib/retentionService'
import { BACKUPS_RETENTION_QUEUE, type BackupRetentionJobPayload } from '../lib/runService'

export const metadata: WorkerMeta = {
  queue: BACKUPS_RETENTION_QUEUE,
  id: 'backups:retention',
  concurrency: 1,
  schedulerSafe: true,
}

export default async function handle(
  _job: QueuedJob<BackupRetentionJobPayload>,
  _ctx: JobContext,
): Promise<void> {
  const container = await createRequestContainer()
  await executeBackupRetention(container)
}
