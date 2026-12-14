import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { closeBackupConfigDrivers, resolveBackupConfig } from '../lib/config'
import { executeBackupDeletion } from '../lib/deletionService'
import { BACKUPS_RUN_QUEUE, executeBackupRun, type BackupRunJobPayload } from '../lib/runService'

export const metadata: WorkerMeta = {
  queue: BACKUPS_RUN_QUEUE,
  id: 'backups:run',
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<BackupRunJobPayload>,
  ctx: JobContext,
): Promise<void> {
  const container = await createRequestContainer()
  const payload = job.payload ?? {}
  if (payload.deletionId) {
    if (!payload.runId) return
    const config = await resolveBackupConfig()
    try {
      await executeBackupDeletion(
        container.resolve<EntityManager>('em'),
        {
          runId: payload.runId,
          deletionId: payload.deletionId,
          tenantId: payload.tenantId,
          userId: payload.userId,
        },
        config,
        { workerOwned: true },
      )
    } finally {
      await closeBackupConfigDrivers(config)
    }
    return
  }
  await executeBackupRun(container, payload, {
    deliveryJobId: ctx.jobId,
    throwOnDeferred: true,
  })
}
