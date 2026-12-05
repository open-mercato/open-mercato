import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { TEAMS_DELIVERIES_QUEUE, type TeamsDeliveryJob } from '../lib/queue'
import { processTeamsDeliveryJob } from '../lib/delivery'

const logger = createLogger('channel_teams')

export const metadata: WorkerMeta = {
  queue: TEAMS_DELIVERIES_QUEUE,
  id: 'channel_teams:send-teams',
  concurrency: 4,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob<TeamsDeliveryJob>, ctx: HandlerContext): Promise<void> {
  const em = (ctx.resolve('em') as EntityManager).fork()
  try {
    await processTeamsDeliveryJob(em, job.payload, ctx.resolve)
  } catch (error) {
    logger.error('send-teams job processing failed', {
      deliveryId: job.payload.deliveryId,
      tenantId: job.payload.tenantId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}
