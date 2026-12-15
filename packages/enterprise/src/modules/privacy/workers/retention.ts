import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  PRIVACY_DATA_RETENTION_QUEUE,
  PRIVACY_DATA_RETENTION_WORKER_ID,
  PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
} from '../lib/constants'
import type {
  PrivacyRetentionJobPayload,
  PrivacyRetentionRunnerService,
} from '../lib/retentionRunnerService'

export const metadata: WorkerMeta = {
  queue: PRIVACY_DATA_RETENTION_QUEUE,
  id: PRIVACY_DATA_RETENTION_WORKER_ID,
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<PrivacyRetentionJobPayload | Record<string, unknown>>,
  _ctx: JobContext,
): Promise<void> {
  const container = await createRequestContainer()
  try {
    const service = container.resolve(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY) as PrivacyRetentionRunnerService
    const payload = (job?.payload ?? {}) as Partial<PrivacyRetentionJobPayload> & { operationId?: unknown }
    if (payload.mode === 'operation' && typeof payload.operationId === 'string' && payload.operationId.trim().length > 0) {
      await service.executeOperation(payload.operationId.trim())
      return
    }
    await service.runScheduledRetention()
  } finally {
    if (typeof (container as { dispose?: () => Promise<void> }).dispose === 'function') {
      await (container as { dispose: () => Promise<void> }).dispose()
    }
  }
}
