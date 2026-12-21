import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  reconcileTranslationReindexOutbox,
  TRANSLATIONS_REINDEX_OUTBOX_QUEUE,
} from '../lib/reindex-outbox'

const logger = createLogger('translations').child({ component: 'workers/reindex-outbox' })

export type ReindexOutboxTickPayload = {
  scope?: { tenantId?: string | null }
  tenantId?: string | null
}

export const metadata: WorkerMeta = {
  queue: TRANSLATIONS_REINDEX_OUTBOX_QUEUE,
  id: 'translations:reindex-outbox',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(
  job: QueuedJob<ReindexOutboxTickPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const raw = (job?.payload ?? {}) as ReindexOutboxTickPayload
  const rawTenantId = raw.scope?.tenantId !== undefined ? raw.scope.tenantId : raw.tenantId
  const tenantId = typeof rawTenantId === 'string' ? rawTenantId.trim() : rawTenantId
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    logger.warn('Skipping translation reindex outbox tick without an explicit tenantId')
    return
  }
  const baseEm = ctx.resolve<EntityManager>('em')
  const em = typeof baseEm?.fork === 'function' ? baseEm.fork() : baseEm

  const result = await reconcileTranslationReindexOutbox(em, { tenantId })
  if (result.processed > 0) {
    logger.info('Reconciled translation reindex outbox', {
      tenantId,
      processed: result.processed,
      succeeded: result.succeeded,
      failed: result.failed,
    })
  }
}
