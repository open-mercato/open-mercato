import { acquireInteractionLock } from '../lib/meeting-locks'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { recoverInterruptedOperations } from '../lib/recovery'
import { raw, type EntityManager } from '@mikro-orm/postgresql'
import { scheduledPages, scheduledRows, scheduledPageSize } from '../lib/scheduled-pages'
import { calendarScheduleSchema } from '../data/validators'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  CalendarChannelSetup,
  CalendarConnection,
  CalendarEventLink,
} from '../data/entities'
import { findActiveCalendarOwnerIds, readChannelsByIds } from '../lib/channel-reader'
import { readCalendarSyncConfig } from '../lib/config'
import { handleInteractionRestored } from '../lib/demotion'
import {
  deriveDesiredConnectionState,
  isSetupAttemptEligible,
  runHubReadCommittedTx,
} from '../lib/lifecycle'
import {
  CALENDAR_SYNC_QUEUES,
  enqueueInboundSync,
  enqueueLifecycleReconcile,
} from '../lib/queues'
import { createRuntimeDemotionDeps, type ResolverLike } from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'worker:poll-tick' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.pollTick,
  id: 'calendar_sync:poll-tick',
  concurrency: 1,
}

type HandlerContext = JobContext & ResolverLike

function pollScope({ tenantId, organizationId }: { tenantId: string; organizationId: string }) {
  return {
    tenantId,
    $or: [
      { organizationId },
      {
        organizationId: null,
        [raw(alias => `exists (
          select 1 from users owner_user
          where owner_user.id = ${alias}.user_id
            and owner_user.tenant_id = ${alias}.tenant_id
            and owner_user.organization_id = ?
            and owner_user.deleted_at is null
            and owner_user.is_confirmed = true
        )`, [organizationId])]: [],
      },
    ],
  }
}

export default async function handle(
  job: QueuedJob<Record<string, unknown>>,
  ctx: HandlerContext,
): Promise<void> {
  const scope = calendarScheduleSchema.parse(job.payload)
  const config = readCalendarSyncConfig()
  const em = (ctx.resolve('em') as EntityManager).fork()
  const now = new Date()

  const { tenantId, organizationId } = scope
  try {
    await recoverInterruptedOperations(createRuntimeDemotionDeps(ctx, em), tenantId, organizationId)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'calendar_sync', code: 'calendar_sync.recovery_sweep_failed' })
  }
  const connections = scheduledPages(
    after => em.find(CalendarConnection, {
      ...pollScope(scope),
      deletedAt: null,
      ...(after ? { id: { $gt: after } } : {}),
    }, { orderBy: { id: 'asc' }, limit: scheduledPageSize }),
    connection => connection.id,
  )
  for await (const tenantConns of connections) {
    const channelIds = [...new Set(tenantConns.map(connection => connection.channelId))]
    const channels = await readChannelsByIds(em, channelIds, tenantId, organizationId)
    const activeOwnerIds = await findActiveCalendarOwnerIds(
      em,
      tenantConns.map(connection => connection.userId),
      tenantId,
    )

    for (const conn of tenantConns) {
      const channel = channels.get(conn.channelId) ?? null
      const ownerActive = conn.userId ? activeOwnerIds.has(conn.userId) : true

      // Organization-required pinning trigger (throttled per errorRetryMinutes)
      if (!conn.organizationId || conn.lastError === 'organization_required') {
        if (!ownerActive) {
          if (conn.status !== 'paused') {
            await enqueueLifecycleReconcile({ channelId: conn.channelId, tenantId })
          }
          continue
        }
        const retryWindowMs = config.errorRetryMinutes * 60_000
        if (
          !conn.lastReconcileRequestedAt ||
          now.getTime() - conn.lastReconcileRequestedAt.getTime() >= retryWindowMs
        ) {
          const changed = await runHubReadCommittedTx(em.fork(), async (trx) => {
            const persisted = await trx.findOne(CalendarConnection, { ...pollScope(scope), id: conn.id, deletedAt: null })
            if (persisted) {
              persisted.lastReconcileRequestedAt = now
              await trx.flush()
            }
            return Boolean(persisted)
          })
          if (changed) await enqueueLifecycleReconcile({ channelId: conn.channelId, tenantId })
        }
        continue
      }

      // Channel drift & unfinished cleanup safety net
      const desired = deriveDesiredConnectionState(channel, conn, { ownerActive })
      const generationDrift =
        channel != null && String(channel.lifecycleGeneration) !== String(conn.channelGeneration)
      const unfinishedCleanup =
        conn.status === 'paused' &&
        conn.cleanupEpoch !== conn.leaseEpoch &&
        conn.cleanupAttempts < config.cleanupMaxAttempts

      if (desired.status !== conn.status || generationDrift || unfinishedCleanup) {
        await enqueueLifecycleReconcile({ channelId: conn.channelId, tenantId })
        continue
      }

      // Never sync or retry connections whose owner is deactivated
      if (!ownerActive) continue

      // Automatic retry for sticky retryable sync errors
      if (
        conn.status === 'error' &&
        conn.lastError &&
        conn.lastError !== 'organization_required' &&
        conn.lastError !== 'channel_error' &&
        channel?.status === 'connected' &&
        now.getTime() - conn.statusChangedAt.getTime() >= config.errorRetryMinutes * 60_000
      ) {
        const changed = await runHubReadCommittedTx(em.fork(), async (trx) => {
          const persisted = await trx.findOne(CalendarConnection, { ...scope, id: conn.id, status: 'error', deletedAt: null })
          if (persisted) {
            persisted.status = 'active'
            persisted.lastError = null
            persisted.consecutiveFailures = 0
            persisted.statusChangedAt = now
            await trx.flush()
          }
          return Boolean(persisted)
        })
        if (changed) await enqueueInboundSync({ connectionId: conn.id, tenantId })
        continue
      }

      // Normal active connection poll
      if (conn.status === 'active') {
        await enqueueInboundSync({ connectionId: conn.id, tenantId })
      }
    }
  }

  // 2. Pending setups eligible for retry
  const setupPages = scheduledPages(
    after => em.find(CalendarChannelSetup, {
      ...pollScope(scope),
      ...(after ? { channelId: { $gt: after } } : {}),
    }, { orderBy: { channelId: 'asc' }, limit: scheduledPageSize }),
    setup => setup.channelId,
  )
  for await (const page of setupPages) {
    const activeSetupOwners = await findActiveCalendarOwnerIds(
      em,
      page.map(setup => setup.userId),
      tenantId,
    )
    for (const setup of page) {
      if (setup.userId && !activeSetupOwners.has(setup.userId)) continue
      if (isSetupAttemptEligible(setup, now, config)) {
        await enqueueLifecycleReconcile({ channelId: setup.channelId, tenantId: setup.tenantId })
      }
    }
  }

  // 3. Stale-state sweep for 'deleting' links (safety net + abandonment)
  const staleCutoff = new Date(now.getTime() - config.staleStateMinutes * 60_000)
  const abandonCutoff = new Date(now.getTime() - config.deleteAbandonDays * 24 * 60 * 60 * 1000)
  const staleDeletingLinks = scheduledRows(
    after => em.find(CalendarEventLink, {
      ...scope,
      connection: scope,
      state: 'deleting',
      deletedAt: null,
      stateChangedAt: { $lt: staleCutoff },
      ...(after ? { id: { $gt: after } } : {}),
    }, { populate: ['connection'], orderBy: { id: 'asc' }, limit: scheduledPageSize }),
    link => link.id,
  )
  const demotionDeps = createRuntimeDemotionDeps(ctx, em)

  for await (const link of staleDeletingLinks) {
    if (!link.interactionId) continue
    const row = await demotionDeps.interactions.findById({
      interactionId: link.interactionId,
      tenantId: link.tenantId,
      organizationId: link.organizationId,
      includeDeleted: true,
    })
    if (row && !row.deletedAt) {
      // Safety net: interaction is live -> restore link
      await handleInteractionRestored(demotionDeps, {
        tenantId: link.tenantId,
        organizationId: link.organizationId,
        interactionId: link.interactionId,
      })
      continue
    }

    // Abandonment check
    const connInactiveTooLong =
      link.connection.status !== 'active' &&
      link.connection.statusChangedAt.getTime() < abandonCutoff.getTime()
    const linkDeletingTooLong = link.stateChangedAt.getTime() < abandonCutoff.getTime()
    if (connInactiveTooLong || linkDeletingTooLong) {
      const interactionId = link.interactionId
      const changed = await runHubReadCommittedTx(em.fork(), async (trx) => {
        await acquireInteractionLock(trx, interactionId)
        const current = await demotionDeps.interactions.findById({ ...scope, interactionId, includeDeleted: true, em: trx })
        if (current && !current.deletedAt) return false
        const persisted = await trx.findOne(CalendarEventLink, {
          ...scope, interactionId, stateChangedAt: link.stateChangedAt,
          id: link.id,
          deletedAt: null,
          state: 'deleting',
        })
        if (persisted) {
          persisted.state = 'unlinked'
          persisted.unlinkReason = 'provider_delete_abandoned'
          persisted.isPrimary = false
          persisted.stateChangedAt = now
          await trx.flush()
        }
        return Boolean(persisted)
      })
      if (!changed) continue
      await demotionDeps.events?.emit('calendar_sync.connection.failed', {
        tenantId: link.tenantId,
        organizationId: link.organizationId,
        connectionId: link.connection.id,
        linkId: link.id,
        reason: 'provider_delete_abandoned',
      })
    }
  }

  logger.debug('Completed calendar_sync poll-tick')
}
