import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ReportMaterialization } from '../data/entities'
import { findDueMaterializations, refreshMaterialization } from '../lib/materialize'
import { REPORTS_MATERIALIZE_REFRESH_QUEUE, readJobTenantId, type MaterializeRefreshJob } from '../lib/queues'

const logger = createLogger('reports').child({ component: 'workers/materialize-refresh' })

export const metadata = {
  queue: REPORTS_MATERIALIZE_REFRESH_QUEUE,
  id: 'reports:materialize-refresh',
  concurrency: 2,
}

type HandlerContext = { resolve: <T = unknown>(name: string) => T }

const TICK_BATCH = 20

/**
 * Materialisation refresh (`async` tier). Payload:
 * - `{ materializationId }` — refresh one row now (manual refresh, new policy)
 * - `{ reportId, tenantId }` — refresh every row of a report
 * - scheduler tick (`{ tenantId }` from the per-tenant registration) — refresh due rows
 */
export default async function handle(job: { payload?: MaterializeRefreshJob }, ctx: HandlerContext): Promise<void> {
  const payload = job.payload ?? {}
  const em = (ctx.resolve('em') as EntityManager).fork()
  const now = new Date()
  let ids: string[]
  if (payload.materializationId) {
    ids = [payload.materializationId]
  } else if (payload.reportId && payload.tenantId) {
    const rows = await em.find(
      ReportMaterialization,
      { tenantId: payload.tenantId, reportId: payload.reportId, deletedAt: null } as Record<string, unknown>,
      { fields: ['id'] as never },
    )
    ids = rows.map((row) => row.id)
  } else {
    ids = (await findDueMaterializations(em, readJobTenantId(job), now, TICK_BATCH)).map((row) => row.id)
  }
  for (const id of ids) {
    try {
      await refreshMaterialization(ctx, em.fork(), id, now)
    } catch (err) {
      logger.warn('Materialisation refresh crashed', { materializationId: id, err })
    }
  }
}
