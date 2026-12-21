import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ASSISTED_SELLING_RETENTION_QUEUE } from '../lib/scheduling'
import { sweepRetention } from '../lib/sweepers'

const logger = createLogger('assisted_selling').child({ component: 'retention-worker' })

export type AssistedSellingRetentionTickPayload = {
  scope?: { tenantId?: string | null; organizationId?: string | null }
}

export const metadata: WorkerMeta = {
  queue: ASSISTED_SELLING_RETENTION_QUEUE,
  id: 'assisted_selling:retention',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob<AssistedSellingRetentionTickPayload>, ctx: HandlerContext): Promise<void> {
  const tenantId = job?.payload?.scope?.tenantId ?? null
  const organizationId = job?.payload?.scope?.organizationId ?? null
  if (!tenantId || !organizationId) {
    logger.warn('assisted_selling:retention skipped a tick without tenantId and organizationId')
    return
  }
  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    const result = await sweepRetention(em, { tenantId, organizationId })
    if (result.erasedCount > 0) logger.info('assisted_selling:retention erased threads', { tenantId, organizationId, erasedCount: result.erasedCount })
  } catch (error) {
    logger.error('assisted_selling:retention tick failed', { tenantId, organizationId, err: error })
    reportTelemetryError(error, { module: 'assisted_selling', code: 'assisted_selling.retention_failed' })
    throw error
  }
}
