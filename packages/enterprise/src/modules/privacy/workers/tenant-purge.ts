import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  PRIVACY_TENANT_PURGE_QUEUE,
  PRIVACY_TENANT_PURGE_SERVICE_DI_KEY,
  PRIVACY_TENANT_PURGE_WORKER_ID,
} from '../lib/constants'
import type {
  PrivacyTenantPurgeJobPayload,
  PrivacyTenantPurgeService,
} from '../lib/tenantPurgeService'

export const metadata: WorkerMeta = {
  queue: PRIVACY_TENANT_PURGE_QUEUE,
  id: PRIVACY_TENANT_PURGE_WORKER_ID,
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<PrivacyTenantPurgeJobPayload | Record<string, unknown>>,
  _ctx: JobContext,
): Promise<void> {
  const container = await createRequestContainer()
  try {
    const service = container.resolve(PRIVACY_TENANT_PURGE_SERVICE_DI_KEY) as PrivacyTenantPurgeService
    const payload = (job?.payload ?? {}) as Partial<PrivacyTenantPurgeJobPayload> & { operationId?: unknown }
    if (payload.mode === 'operation' && typeof payload.operationId === 'string' && payload.operationId.trim().length > 0) {
      await service.executePurgeOperation(payload.operationId.trim())
      return
    }
    await service.reconcilePurgeOperations()
  } finally {
    if (typeof (container as { dispose?: () => Promise<void> }).dispose === 'function') {
      await (container as { dispose: () => Promise<void> }).dispose()
    }
  }
}
