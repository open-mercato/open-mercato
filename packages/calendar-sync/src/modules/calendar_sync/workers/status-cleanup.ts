import { calendarScheduleSchema } from '../data/validators'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CALENDAR_SYNC_QUEUES } from '../lib/queues'
import type { ResolverLike } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'worker:status-cleanup' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.statusCleanup,
  id: 'calendar_sync:status-cleanup',
  concurrency: 1,
}

type HandlerContext = JobContext & ResolverLike

export default async function handle(
  job: QueuedJob<Record<string, unknown>>,
  ctx: HandlerContext,
): Promise<void> {
  const scope = calendarScheduleSchema.parse(job.payload)
  const em = (ctx.resolve('em') as EntityManager).fork()
  const conn = typeof em.getConnection === 'function' ? em.getConnection() : null
  if (!conn || typeof conn.execute !== 'function') return

  await conn.execute(`
    delete from calendar_sync_interaction_statuses s
    where s.tenant_id = ? and s.organization_id = ?
    and not exists (
      select 1 from calendar_sync_event_links l
      where l.interaction_id = s.interaction_id
        and l.tenant_id = s.tenant_id
        and l.organization_id = s.organization_id
        and l.deleted_at is null
    )
    and s.updated_at < now() - interval '30 days'
  `, [scope.tenantId, scope.organizationId])
  logger.debug('Completed calendar_sync status-cleanup')
}
