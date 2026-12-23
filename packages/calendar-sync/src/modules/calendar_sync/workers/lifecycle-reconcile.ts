import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CALENDAR_SYNC_QUEUES, type LifecycleReconcileJobPayload } from '../lib/queues'
import { reconcileCalendarChannelLifecycle } from '../lib/lifecycle'
import type { CredentialsServiceLike } from '../lib/channel-reader'

const logger = createLogger('calendar_sync').child({ component: 'worker:lifecycle-reconcile' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.lifecycle,
  id: 'calendar_sync:lifecycle-reconcile',
  concurrency: 4,
}

type HandlerContext = JobContext & { resolve: <T = unknown>(name: string) => T }

export default async function handle(
  job: QueuedJob<LifecycleReconcileJobPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const payload = job.payload
  if (!payload?.channelId || !payload?.tenantId) {
    logger.warn('Skipping lifecycle reconcile job with missing channelId or tenantId')
    return
  }
  if (hasEnabledModulesRegistry() && !isModuleEnabled('integrations')) return
  const em = (ctx.resolve('em') as EntityManager).fork()
  const credentialsService = ctx.resolve<CredentialsServiceLike>('integrationCredentialsService')
  await reconcileCalendarChannelLifecycle(
    { em, credentialsService },
    { channelId: payload.channelId, tenantId: payload.tenantId },
  )
}
