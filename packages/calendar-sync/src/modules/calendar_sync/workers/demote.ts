import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { demoteInteractionToExternal } from '../lib/demotion'
import { CALENDAR_SYNC_QUEUES, type DemoteJobPayload } from '../lib/queues'
import { createRuntimeDemotionDeps, type ResolverLike } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'worker:demote' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.demote,
  id: 'calendar_sync:demote',
  concurrency: 4,
}

type HandlerContext = JobContext & ResolverLike

export default async function handle(
  job: QueuedJob<DemoteJobPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const payload = job.payload
  if (!payload?.interactionId || !payload?.tenantId || !payload?.organizationId) {
    logger.warn('Skipping malformed demote job')
    return
  }
  const em = (ctx.resolve('em') as EntityManager).fork()
  const deps = createRuntimeDemotionDeps(ctx, em)
  await demoteInteractionToExternal(deps, {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
    interactionId: payload.interactionId,
  })
}
