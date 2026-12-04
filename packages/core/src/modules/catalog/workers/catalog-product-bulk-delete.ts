import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  CATALOG_PRODUCT_BULK_DELETE_QUEUE,
  deleteCatalogProductsWithProgress,
  type CatalogProductBulkDeleteJobPayload,
} from '../lib/bulkDelete'
import { skipJobWithoutProgress } from '../lib/bulkProgress'

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export const metadata: WorkerMeta = {
  queue: CATALOG_PRODUCT_BULK_DELETE_QUEUE,
  id: 'catalog:product-bulk-delete',
  concurrency: 1,
}

export default async function handle(
  job: QueuedJob<CatalogProductBulkDeleteJobPayload>,
  _ctx: HandlerContext,
): Promise<void> {
  const container = await createRequestContainer()
  if (skipJobWithoutProgress(container, { worker: metadata.id, progressJobId: job.payload.progressJobId })) return

  await deleteCatalogProductsWithProgress({
    container,
    progressJobId: job.payload.progressJobId,
    ids: job.payload.ids,
    scope: job.payload.scope,
  })
}
