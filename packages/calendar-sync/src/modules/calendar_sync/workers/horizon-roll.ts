import { scheduledPages, scheduledRows, scheduledPageSize } from '../lib/scheduled-pages'
import { calendarScheduleSchema } from '../data/validators'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CalendarConnection, CalendarEventLink } from '../data/entities'
import { findActiveCalendarOwnerIds } from '../lib/channel-reader'
import { readCalendarSyncConfig } from '../lib/config'
import { acquireExpandLock } from '../lib/meeting-locks'
import { runHubReadCommittedTx } from '../lib/lifecycle'
import {
  CALENDAR_SYNC_QUEUES,
  enqueueInboundSync,
  enqueueInboundWork,
} from '../lib/queues'
import type { ResolverLike } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'worker:horizon-roll' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.horizonRoll,
  id: 'calendar_sync:horizon-roll',
  concurrency: 1,
}

type HandlerContext = JobContext & ResolverLike

export default async function handle(
  job: QueuedJob<Record<string, unknown>>,
  ctx: HandlerContext,
): Promise<void> {
  const scope = calendarScheduleSchema.parse(job.payload)
  const config = readCalendarSyncConfig()
  const em = (ctx.resolve('em') as EntityManager).fork()
  const now = new Date()
  const targetHorizonEnd = new Date(now.getTime() + config.horizonDays * 24 * 60 * 60 * 1000)
  const lagThreshold = new Date(targetHorizonEnd.getTime() - 24 * 60 * 60 * 1000)

  const activeConnectionPages = scheduledPages(
    after => em.find(CalendarConnection, {
      ...scope,
      status: 'active',
      deletedAt: null,
      ...(after ? { id: { $gt: after } } : {}),
    }, { orderBy: { id: 'asc' }, limit: scheduledPageSize }),
    connection => connection.id,
  )

  let rolled = 0
  for await (const page of activeConnectionPages) {
    const activeOwnerIds = await findActiveCalendarOwnerIds(
      em,
      page.map(connection => connection.userId),
      scope.tenantId,
    )
    for (const conn of page) {
      if (conn.userId && !activeOwnerIds.has(conn.userId)) continue
      const masters = scheduledRows(
        after => em.find(CalendarEventLink, {
          ...scope,
          connection: conn.id,
          placement: 'skipped',
          skipReason: 'series_master',
          deletedAt: null,
          retiredAt: null,
          expansionFailedAt: null,
          ...(after ? { id: { $gt: after } } : {}),
        }, { orderBy: { id: 'asc' }, limit: scheduledPageSize }),
        master => master.id,
      )

      for await (const master of masters) {
        if (!master.expandedUntil) continue
        if (master.expandedUntil.getTime() >= lagThreshold.getTime()) continue
        if (master.recurrenceEndsAt && master.recurrenceEndsAt.getTime() <= master.expandedUntil.getTime()) {
          continue
        }

        const changed = await runHubReadCommittedTx(em.fork(), async (trx) => {
          await acquireExpandLock(trx, master.id)
          const persisted = await trx.findOne(CalendarEventLink, { ...scope, id: master.id, deletedAt: null })
          if (!persisted || persisted.expansionStartedAt || persisted.expansionRequestedAt || persisted.retiredAt ||
            persisted.expansionFailedAt || !persisted.expandedUntil || persisted.expandedUntil >= lagThreshold) return false
          persisted.expansionGeneration = String(BigInt(persisted.expansionGeneration || '0') + 1n)
          persisted.expansionRequestedAt = now
          persisted.expansionRequestedFrom = persisted.expandedUntil ?? now
          persisted.expansionRequestedTo = targetHorizonEnd
          persisted.expansionNextAt = now
          await trx.flush()
          return true
        })
        if (!changed) continue
        await enqueueInboundWork({
          kind: 'expand',
          connectionId: conn.id,
          tenantId: conn.tenantId,
          linkId: master.id,
        })
        rolled += 1
      }

      await enqueueInboundSync({ connectionId: conn.id, tenantId: conn.tenantId })
    }
  }

  logger.debug('Completed calendar_sync horizon-roll', { rolled })
}
