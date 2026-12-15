import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  CalendarChannelSetup,
  CalendarConnection,
  CalendarEventLink,
} from '../data/entities'
import { readChannelsByIds } from '../lib/channel-reader'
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

export default async function handle(
  _job: QueuedJob<Record<string, unknown>>,
  ctx: HandlerContext,
): Promise<void> {
  const config = readCalendarSyncConfig()
  const em = (ctx.resolve('em') as EntityManager).fork()
  const now = new Date()

  // 1. Scan connections across all tenants (including null-org organization_required rows)
  const connections = await em.find(CalendarConnection, { deletedAt: null })
  const byTenant = new Map<string, CalendarConnection[]>()
  for (const conn of connections) {
    const list = byTenant.get(conn.tenantId) ?? []
    list.push(conn)
    byTenant.set(conn.tenantId, list)
  }

  for (const [tenantId, tenantConns] of byTenant.entries()) {
    const channelIds = [...new Set(tenantConns.map((c) => c.channelId))]
    const channels = await readChannelsByIds(em, channelIds, tenantId)

    for (const conn of tenantConns) {
      const channel = channels.get(conn.channelId) ?? null

      // Organization-required pinning trigger (throttled per errorRetryMinutes)
      if (!conn.organizationId || conn.lastError === 'organization_required') {
        const retryWindowMs = config.errorRetryMinutes * 60_000
        if (
          !conn.lastReconcileRequestedAt ||
          now.getTime() - conn.lastReconcileRequestedAt.getTime() >= retryWindowMs
        ) {
          await runHubReadCommittedTx(em.fork(), async (trx) => {
            const persisted = await trx.findOne(CalendarConnection, { id: conn.id })
            if (persisted) {
              persisted.lastReconcileRequestedAt = now
              await trx.flush()
            }
          })
          await enqueueLifecycleReconcile({ channelId: conn.channelId, tenantId })
        }
        continue
      }

      // Channel drift & unfinished cleanup safety net
      const desired = deriveDesiredConnectionState(channel, conn)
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

      // Automatic retry for sticky retryable sync errors
      if (
        conn.status === 'error' &&
        conn.lastError &&
        conn.lastError !== 'organization_required' &&
        conn.lastError !== 'channel_error' &&
        channel?.status === 'connected' &&
        now.getTime() - conn.statusChangedAt.getTime() >= config.errorRetryMinutes * 60_000
      ) {
        await runHubReadCommittedTx(em.fork(), async (trx) => {
          const persisted = await trx.findOne(CalendarConnection, { id: conn.id, status: 'error' })
          if (persisted) {
            persisted.status = 'active'
            persisted.lastError = null
            persisted.consecutiveFailures = 0
            persisted.statusChangedAt = now
            await trx.flush()
          }
        })
        await enqueueInboundSync({ connectionId: conn.id, tenantId })
        continue
      }

      // Normal active connection poll
      if (conn.status === 'active') {
        await enqueueInboundSync({ connectionId: conn.id, tenantId })
      }
    }
  }

  // 2. Pending setups eligible for retry
  const setups = await em.find(CalendarChannelSetup, {})
  for (const setup of setups) {
    if (isSetupAttemptEligible(setup, now, config.discoveryMaxAttempts)) {
      await enqueueLifecycleReconcile({ channelId: setup.channelId, tenantId: setup.tenantId })
    }
  }

  // 3. Stale-state sweep for 'deleting' links (safety net + abandonment)
  const staleCutoff = new Date(now.getTime() - config.staleStateMinutes * 60_000)
  const abandonCutoff = new Date(now.getTime() - config.deleteAbandonDays * 24 * 60 * 60 * 1000)
  const staleDeletingLinks = await em.find(
    CalendarEventLink,
    {
      state: 'deleting',
      deletedAt: null,
      stateChangedAt: { $lt: staleCutoff },
    },
    { populate: ['connection'], limit: 100 },
  )
  const demotionDeps = createRuntimeDemotionDeps(ctx, em)

  for (const link of staleDeletingLinks) {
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
      await runHubReadCommittedTx(em.fork(), async (trx) => {
        const persisted = await trx.findOne(CalendarEventLink, {
          id: link.id,
          state: 'deleting',
        })
        if (persisted) {
          persisted.state = 'unlinked'
          persisted.unlinkReason = 'provider_delete_abandoned'
          persisted.isPrimary = false
          persisted.stateChangedAt = now
          await trx.flush()
        }
      })
      await demotionDeps.events?.emit('calendar_sync.connection.failed', {
        tenantId: link.tenantId,
        organizationId: link.organizationId,
        connectionId: link.connection.id,
        linkId: link.id,
        reason: 'provider_delete_abandoned',
      })
    }
  }

  logger.debug({ connections: connections.length, setups: setups.length }, 'Completed calendar_sync poll-tick')
}
