import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  markBackingChannelRequiresReauth,
  type CredentialsServiceLike,
} from '../lib/channel-reader'
import { runInboundSync } from '../lib/inbound-runner'
import { CALENDAR_SYNC_QUEUES, type InboundSyncJobPayload } from '../lib/queues'
import {
  createRuntimeApplyDeps,
  resolveIntegrationLogService,
  resolveIntegrationStateService,
  resolveProgressService,
  type ResolverLike,
} from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'worker:inbound' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.inbound,
  id: 'calendar_sync:inbound',
  concurrency: 4,
}

type HandlerContext = JobContext & ResolverLike

export default async function handle(
  job: QueuedJob<InboundSyncJobPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const payload = job.payload
  if (!payload?.connectionId || !payload?.tenantId) {
    logger.warn('Skipping inbound sync job with missing connectionId or tenantId')
    return
  }
  const em = (ctx.resolve('em') as EntityManager).fork()
  const credentialsService = ctx.resolve<CredentialsServiceLike>('integrationCredentialsService', {
    allowUnregistered: true,
  })
  const applyDeps = createRuntimeApplyDeps(ctx, em)

  await runInboundSync(
    {
      em,
      applyDeps,
      credentialsService,
      integrationStateService: resolveIntegrationStateService(ctx),
      integrationLogService: resolveIntegrationLogService(ctx),
      progressService: resolveProgressService(ctx),
      markChannelRequiresReauth: async (txEm, input) => {
        const res = await markBackingChannelRequiresReauth(txEm, input)
        return res.updated
      },
    },
    { connectionId: payload.connectionId, tenantId: payload.tenantId },
  )
}
