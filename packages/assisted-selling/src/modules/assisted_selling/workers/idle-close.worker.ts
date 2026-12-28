import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ASSISTED_SELLING_IDLE_CLOSE_QUEUE } from '../lib/scheduling'
import { sweepIdleThreads } from '../lib/sweepers'

const logger = createLogger('assisted_selling').child({ component: 'idle-close-worker' })

export type AssistedSellingIdleCloseTickPayload = {
  scope?: { tenantId?: string | null; organizationId?: string | null }
}

export const metadata: WorkerMeta = {
  queue: ASSISTED_SELLING_IDLE_CLOSE_QUEUE,
  id: 'assisted_selling:idle-close',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob<AssistedSellingIdleCloseTickPayload>, ctx: HandlerContext): Promise<void> {
  const tenantId = job?.payload?.scope?.tenantId ?? null
  const organizationId = job?.payload?.scope?.organizationId ?? null
  if (!tenantId || !organizationId) {
    logger.warn('assisted_selling:idle-close skipped a tick without tenantId and organizationId')
    return
  }
  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    const result = await sweepIdleThreads(em, { tenantId, organizationId })
    if (result.closedCount > 0) logger.info('assisted_selling:idle-close closed idle threads', { tenantId, organizationId, closedCount: result.closedCount })
  } catch (error) {
    logger.error('assisted_selling:idle-close tick failed', { tenantId, organizationId, err: error })
    reportTelemetryError(error, { module: 'assisted_selling', code: 'assisted_selling.idle_close_failed' })
    throw error
  }
}
