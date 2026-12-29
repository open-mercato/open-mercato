import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { CredentialsServiceLike } from '../lib/channel-reader'
import { runOutboundSync } from '../lib/outbound-runner'
import { CALENDAR_SYNC_QUEUES, type OutboundJobPayload } from '../lib/queues'
import {
  createRuntimeApplyDeps,
  createRuntimeDemotionDeps,
  resolveIntegrationStateService,
  type ResolverLike,
} from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'worker:outbound' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.outbound,
  id: 'calendar_sync:outbound',
  concurrency: 4,
}

type HandlerContext = JobContext & ResolverLike

export default async function handle(
  job: QueuedJob<OutboundJobPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const payload = job.payload
  if (!payload?.linkId || !payload?.tenantId) {
    logger.warn('Skipping malformed outbound job')
    return
  }

  const em = (ctx.resolve('em') as EntityManager).fork()
  const credentialsService = ctx.resolve<CredentialsServiceLike>('integrationCredentialsService', {
    allowUnregistered: true,
  })
  const interactionAccess = ctx.resolve<{
    describeForUser?: (input: {
      interactionId: string
      userId: string
      tenantId: string
      organizationId: string
    }) => Promise<{ visible: boolean; baseKind: string | null }>
  }>('customerInteractionAccess', { allowUnregistered: true })

  await runOutboundSync(
    {
      em,
      applyDeps: createRuntimeApplyDeps(ctx, em),
      demotionDeps: createRuntimeDemotionDeps(ctx, em),
      credentialsService,
      integrationStateService: resolveIntegrationStateService(ctx),
      ...(interactionAccess?.describeForUser
        ? { describeInteraction: (input) => interactionAccess.describeForUser!(input) }
        : {}),
    },
    { linkId: payload.linkId, tenantId: payload.tenantId },
  )
}
