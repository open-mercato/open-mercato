import { calculateBackoffDelayMs } from '@open-mercato/shared/lib/delivery/retry'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { scheduledPages, scheduledPageSize } from './scheduled-pages'
import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarSeriesIdentity,
} from '../data/entities'
import {
  applyGoneCopyRule,
  applyNormalizedEvent,
  type ApplyEventDeps,
} from './apply-normalized-event'
import {
  isCalendarOwnerActive,
  readChannelForShare,
  readChannelForUpdate,
  resolveCalendarProviderCredentials,
  type ChannelRowSnapshot,
  type CredentialsServiceLike,
} from './channel-reader'
import {
  CALENDAR_SYNC_BACKSTOP_GRACE_MS,
  CALENDAR_SYNC_LEASE_DURATION_MS,
  readCalendarSyncConfig,
} from './config'
import { runHubReadCommittedTx } from './lifecycle'
import {
  acquireExpandLock,
  CalendarFenceLostError,
  checkHubFence,
  type LeaseFenceSpec,
  type HubFenceSpec,
} from './meeting-locks'
import {
  CalendarAuthError,
  CalendarExpansionRestartRequiredError,
  CalendarProviderUnavailableError,
  CalendarRateLimitError,
} from './provider/errors'
import { getCalendarProviderAdapter } from './provider/registry'
import type { CalendarProviderAdapter, CalendarProviderContext, NormalizedCalendarEvent } from './provider/types'
import {
  type InboundWorkJobPayload,
  enqueueInboundSync,
  enqueueInboundWork,
  enqueueLifecycleReconcile,
} from './queues'
import type {
  IntegrationLogServiceLike,
  IntegrationStateServiceLike,
  ProgressServiceLike,
} from './runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'inbound-runner' })

export type InboundRunDeps = {
  em: EntityManager
  applyDeps: ApplyEventDeps
  credentialsService?: CredentialsServiceLike | null
  integrationStateService?: IntegrationStateServiceLike | null
  integrationLogService?: IntegrationLogServiceLike | null
  progressService?: ProgressServiceLike | null
  getAdapter?: (providerKey: string) => CalendarProviderAdapter | null
  markChannelRequiresReauth?: (
    em: EntityManager,
    input: { channelId: string; tenantId: string; organizationId: string | null; reason: string },
  ) => Promise<boolean | { emitAfterCommit: () => Promise<void> }>
  enqueueInbound?: typeof enqueueInboundSync
  enqueueWork?: typeof enqueueInboundWork
  enqueueReconcile?: typeof enqueueLifecycleReconcile
  now?: () => Date
}

export type InboundRunResult = {
  acquired: boolean
  pagesProcessed: number
  eventsApplied: number
  completedTraversal: boolean
  outcome:
    | 'not_acquired'
    | 'integration_disabled'
    | 'no_adapter'
    | 'completed'
    | 'budget_exhausted'
    | 'full_resync_requested'
    | 'rate_limited'
    | 'requires_reauth'
    | 'error'
    | 'fence_lost'
}

export type AcquiredLease = {
  connection: CalendarConnection
  owner: string
  epoch: string
  generation: string
  channelId: string
  accountIdentifier: string | null
  credentialKey: string | null
  channel?: ChannelRowSnapshot
}

function defaultNow(): Date {
  return new Date()
}

export async function acquireInboundLease(
  deps: InboundRunDeps,
  input: { connectionId: string; tenantId: string },
): Promise<AcquiredLease | null> {
  const now = (deps.now ?? defaultNow)()
  const owner = randomUUID()
  const leaseUntil = new Date(now.getTime() + CALENDAR_SYNC_LEASE_DURATION_MS)
  let needsReconcileChannelId: string | null = null

  const acquired = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    const conn = await trx.findOne(
      CalendarConnection,
      { id: input.connectionId, tenantId: input.tenantId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    if (!conn || conn.status !== 'active' || !conn.organizationId) {
      return null
    }
    if (conn.syncLeaseUntil && conn.syncLeaseUntil.getTime() >= now.getTime()) {
      return null
    }

    if (conn.userId && !(await isCalendarOwnerActive(trx, conn.userId, input.tenantId))) {
      needsReconcileChannelId = conn.channelId
      return null
    }

    const channel = await readChannelForShare(trx, conn.channelId, input.tenantId)
    if (channel) {
      if (
        channel.deletedAt != null ||
        !channel.isActive ||
        channel.status !== 'connected' ||
        String(channel.lifecycleGeneration) !== String(conn.channelGeneration)
      ) {
        needsReconcileChannelId = conn.channelId
        return null
      }
    }

    const nextEpoch = String(BigInt(conn.leaseEpoch || '0') + 1n)
    conn.leaseEpoch = nextEpoch
    conn.syncLeaseOwner = owner
    conn.syncLeaseUntil = leaseUntil
    await trx.flush()

    return {
      connection: conn,
      owner,
      epoch: nextEpoch,
      generation: String(conn.channelGeneration),
      channelId: conn.channelId,
      accountIdentifier: channel?.externalIdentifier ?? conn.externalCalendarId ?? null,
      credentialKey: channel ? `${channel.providerKey}:${channel.id}` : null,
      ...(channel ? { channel } : {}),
    }
  })

  if (!acquired && needsReconcileChannelId) {
    await (deps.enqueueReconcile ?? enqueueLifecycleReconcile)({
      channelId: needsReconcileChannelId,
      tenantId: input.tenantId,
    })
  }
  return acquired
}

async function renewLease(
  em: EntityManager,
  fence: LeaseFenceSpec,
  now: Date,
): Promise<void> {
  const leaseUntil = new Date(now.getTime() + CALENDAR_SYNC_LEASE_DURATION_MS)
  await runHubReadCommittedTx(em.fork(), async (trx) => {
    const { connection } = await checkHubFence(trx, fence)
    connection.syncLeaseUntil = leaseUntil
    await trx.flush()
  })
}

async function releaseLease(em: EntityManager, fence: LeaseFenceSpec): Promise<void> {
  try {
    await runHubReadCommittedTx(em.fork(), async (trx) => {
      const conn = await trx.findOne(CalendarConnection, {
        id: fence.connectionId,
        tenantId: fence.tenantId,
        syncLeaseOwner: fence.owner,
        leaseEpoch: fence.epoch,
      })
      if (conn) {
        conn.syncLeaseOwner = null
        conn.syncLeaseUntil = null
        await trx.flush()
      }
    })
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, { module: 'calendar_sync', code: 'calendar_sync.lease_release_failed' })
    logger.warn('Failed to release calendar sync lease', { connectionId: fence.connectionId, err })
  }
}

export function buildProviderContext(input: {
  accessToken: string | null
  credentials: Record<string, unknown>
  accountIdentifier: string | null
  externalCalendarId: string
  timeoutMs: number
}): { ctx: CalendarProviderContext; cleanup: () => void } {
  const controller = new AbortController()
  const deadline = Date.now() + input.timeoutMs
  const timer = setTimeout(
    () => controller.abort(new Error('calendar_sync adapter call timeout')),
    input.timeoutMs + CALENDAR_SYNC_BACKSTOP_GRACE_MS,
  )
  return {
    ctx: {
      accessToken: input.accessToken,
      credentials: input.credentials,
      accountIdentifier: input.accountIdentifier,
      externalCalendarId: input.externalCalendarId,
      signal: controller.signal,
      deadline,
    },
    cleanup: () => clearTimeout(timer),
  }
}

export function inboundRetryDelay(attempt: number): number {
  return Math.min(calculateBackoffDelayMs(attempt, { baseDelayMs: 60_000 }), 3_600_000)
}

function rethrowConnectionFailure(error: unknown) {
  if (error instanceof CalendarFenceLostError || error instanceof CalendarAuthError || error instanceof CalendarRateLimitError) {
    throw error
  }
}

async function retryEvent(
  error: unknown,
  connection: CalendarConnection,
  externalId: string,
  enqueue: typeof enqueueInboundWork,
) {
  rethrowConnectionFailure(error)
  getTelemetryRuntime()?.reportError(error, { module: 'calendar_sync', code: 'calendar_sync.event_apply_failed' })
  await enqueue({ kind: 'apply', connectionId: connection.id, tenantId: connection.tenantId, externalId, attempt: 1 })
}

export async function runInboundSync(
  deps: InboundRunDeps,
  input: { connectionId: string; tenantId: string },
): Promise<InboundRunResult> {
  const nowFn = deps.now ?? defaultNow
  const config = readCalendarSyncConfig()
  const getAdapterFn = deps.getAdapter ?? getCalendarProviderAdapter
  const enqueueInboundFn = deps.enqueueInbound ?? enqueueInboundSync
  const enqueueWorkFn = deps.enqueueWork ?? enqueueInboundWork

  // Pre-check integration enabled state before acquiring lease
  const preEm = deps.em.fork()
  const preConn = await preEm.findOne(CalendarConnection, {
    id: input.connectionId,
    tenantId: input.tenantId,
    deletedAt: null,
  })
  if (!preConn || preConn.status !== 'active' || !preConn.organizationId) {
    return { acquired: false, pagesProcessed: 0, eventsApplied: 0, completedTraversal: false, outcome: 'not_acquired' }
  }
  if (preConn.userId && !(await isCalendarOwnerActive(preEm, preConn.userId, preConn.tenantId))) {
    await (deps.enqueueReconcile ?? enqueueLifecycleReconcile)({
      channelId: preConn.channelId,
      tenantId: preConn.tenantId,
    })
    return { acquired: false, pagesProcessed: 0, eventsApplied: 0, completedTraversal: false, outcome: 'not_acquired' }
  }
  if (deps.integrationStateService) {
    const enabled = await deps.integrationStateService.isEnabled(`channel_${preConn.providerKey}`, {
      tenantId: preConn.tenantId,
      organizationId: preConn.organizationId,
    })
    if (!enabled) {
      return { acquired: false, pagesProcessed: 0, eventsApplied: 0, completedTraversal: false, outcome: 'integration_disabled' }
    }
  }

  const adapter = getAdapterFn(preConn.providerKey)
  if (!adapter) {
    return { acquired: false, pagesProcessed: 0, eventsApplied: 0, completedTraversal: false, outcome: 'no_adapter' }
  }

  const lease = await acquireInboundLease(deps, input)
  if (!lease) {
    return { acquired: false, pagesProcessed: 0, eventsApplied: 0, completedTraversal: false, outcome: 'not_acquired' }
  }

  const fence: LeaseFenceSpec = {
    kind: 'lease',
    connectionId: lease.connection.id,
    tenantId: lease.connection.tenantId,
    owner: lease.owner,
    epoch: lease.epoch,
    generation: lease.generation,
  }

  let pagesProcessed = 0
  let eventsApplied = 0
  let lastRenewedMs = nowFn().getTime()
  const conn = lease.connection

  async function reportFailure(reason: string, progressJobId?: string | null) {
    const scope = { tenantId: conn.tenantId, organizationId: conn.organizationId, userId: conn.userId }
    await deps.applyDeps.events?.emit('calendar_sync.connection.failed', { ...scope, connectionId: conn.id, reason })
    if (progressJobId && deps.progressService?.failJob) {
      await deps.progressService.failJob(progressJobId, { errorMessage: reason }, scope).catch(error => {
        getTelemetryRuntime()?.reportError(error, { module: 'calendar_sync', code: 'calendar_sync.progress_failure_failed' })
      })
    }
  }

  try {
    await recoverInboundIntents(deps.em, fence, nowFn(), enqueueWorkFn)

    // Initialize or continue traversal state
    const traversal = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      const { connection } = await checkHubFence(trx, fence)
      const now = nowFn()
      const wantsFull = Boolean(connection.fullResyncRequestedAt) || connection.providerState == null

      if (connection.traversalMode === 'incremental' && wantsFull) {
        // Full request arrived mid-incremental traversal -> invalidate incremental page state
        connection.traversalMode = null
        connection.traversalRunId = null
        connection.traversalStartedAt = null
        connection.traversalHorizonFrom = null
        connection.traversalHorizonTo = null
        connection.providerPageState = null
      }

      if (!connection.traversalMode) {
        const mode: 'full' | 'incremental' = wantsFull ? 'full' : 'incremental'
        const horizonFrom = new Date(now.getTime() - config.importLookbackDays * 24 * 60 * 60 * 1000)
        const horizonTo = new Date(now.getTime() + config.horizonDays * 24 * 60 * 60 * 1000)
        connection.traversalMode = mode
        connection.traversalRunId = randomUUID()
        connection.traversalStartedAt = now
        connection.traversalHorizonFrom = horizonFrom
        connection.traversalHorizonTo = horizonTo
        connection.providerPageState = null
        await trx.flush()
      }

      return {
        mode: connection.traversalMode as 'full' | 'incremental',
        startedAt: connection.traversalStartedAt ?? now,
        horizonFrom:
          connection.traversalHorizonFrom ??
          new Date(now.getTime() - config.importLookbackDays * 24 * 60 * 60 * 1000),
        horizonTo:
          connection.traversalHorizonTo ??
          new Date(now.getTime() + config.horizonDays * 24 * 60 * 60 * 1000),
        state: connection.providerState ?? null,
        pageState: connection.providerPageState ?? null,
        progressJobId: connection.fullResyncProgressJobId ?? null,
      }
    })

    const creds = await resolveCalendarProviderCredentials(deps.credentialsService, lease.channel)
    let pageState: unknown = traversal.pageState
    let state: unknown = traversal.state
    let hasMore = true

    while (hasMore && pagesProcessed < config.pageBudget) {
      // Renew lease before adapter call
      const currentNow = nowFn()
      if (currentNow.getTime() - lastRenewedMs > 60_000) {
        await renewLease(deps.em, fence, currentNow)
        lastRenewedMs = currentNow.getTime()
      }

      const { ctx: providerCtx, cleanup } = buildProviderContext({
        accessToken: creds.accessToken,
        credentials: creds.credentials,
        accountIdentifier: lease.accountIdentifier,
        externalCalendarId: conn.externalCalendarId,
        timeoutMs: config.adapterCallTimeoutMs,
      })

      let pageResult
      try {
        pageResult = await adapter.listChanges(providerCtx, {
          state,
          pageState,
          mode: traversal.mode,
          horizon: {
            from: traversal.horizonFrom,
            to: traversal.horizonTo,
          },
        })
      } finally {
        cleanup()
      }

      pagesProcessed += 1

      if (pageResult.fullResyncRequired) {
        const invalidation = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
          const { connection } = await checkHubFence(trx, fence)
          const now = nowFn()
          connection.traversalInvalidations = (connection.traversalInvalidations ?? 0) + 1
          connection.traversalMode = null
          connection.traversalRunId = null
          connection.traversalStartedAt = null
          connection.traversalHorizonFrom = null
          connection.traversalHorizonTo = null
          connection.providerPageState = null
          if (connection.traversalInvalidations >= 3) {
            connection.consecutiveFailures = (connection.consecutiveFailures ?? 0) + 1
            if (connection.consecutiveFailures >= config.errorThreshold) {
              connection.status = 'error'
              connection.lastError = 'stale_sync_state'
              connection.statusChangedAt = now
              connection.fullResyncProgressJobId = null
            }
            await trx.flush()
            return connection.status === 'error' ? 'failed' : 'exceeded'
          }
          connection.fullResyncRequestedAt = now
          await trx.flush()
          return 'retry'
        })

        if (invalidation === 'failed') await reportFailure('stale_sync_state', traversal.progressJobId)
        if (invalidation === 'retry') {
          await enqueueInboundFn({ connectionId: conn.id, tenantId: conn.tenantId })
        }
        return {
          acquired: true,
          pagesProcessed,
          eventsApplied,
          completedTraversal: false,
          outcome: invalidation === 'retry' ? 'full_resync_requested' : 'error',
        }
      }

      // Apply events in page
      for (const item of pageResult.events) {
        // Renew lease periodically during large page applies
        const tickNow = nowFn()
        if (tickNow.getTime() - lastRenewedMs > 60_000) {
          await renewLease(deps.em, fence, tickNow)
          lastRenewedMs = tickNow.getTime()
        }

        const fullItem = 'minimal' in item && item.minimal === true ? null : (item as NormalizedCalendarEvent)
        // Identity-pending check: occurrence with seriesExternalId and null icalUid
        if (fullItem && fullItem.seriesExternalId && !fullItem.icalUid) {
          const resolvedUid = await resolveOrQueueSeriesIdentity(deps, conn, fullItem.seriesExternalId, fence, tickNow, enqueueWorkFn)
          if (!resolvedUid) continue
          fullItem.icalUid = resolvedUid
        }

        try {
          await applyNormalizedEvent(deps.applyDeps, {
            connection: conn,
            rawEvent: item,
            runMode: traversal.mode,
            fence,
            lookbackCutoff: traversal.horizonFrom,
          })
          eventsApplied += 1
        } catch (err) {
          await retryEvent(err, conn, item.externalId, enqueueWorkFn)
          continue
        }

        // Series master fan-out (if provider-owned recurring master & budget remains)
        if (fullItem && fullItem.isSeriesMaster && fullItem.status !== 'cancelled') {
          if (pagesProcessed < config.pageBudget) {
            const masterLink = await deps.em.fork().findOne(CalendarEventLink, {
              connection: conn.id,
              externalEventId: item.externalId,
              deletedAt: null,
            })
            if (masterLink?.skipReason === 'series_master' && !masterLink.expansionFailedAt) {
              if (masterLink.expansionNextAt && masterLink.expansionNextAt > tickNow) continue
              pagesProcessed += 1
              try {
                const fanout = await runMasterExpansionPage(deps, {
                  connection: conn,
                  adapter,
                  masterLink,
                  creds,
                  accountIdentifier: lease.accountIdentifier,
                  windowFrom: traversal.horizonFrom,
                  windowTo: traversal.horizonTo,
                  masterVersion: fullItem.version ?? '',
                  runMode: traversal.mode,
                  fence,
                  enqueueWork: enqueueWorkFn,
                })
                eventsApplied += fanout.instancesApplied
              } catch (error) {
                rethrowConnectionFailure(error)
                getTelemetryRuntime()?.reportError(error, { module: 'calendar_sync', code: 'calendar_sync.expansion_failed' })
                await deferMasterExpansion(
                  deps.em, conn, item.externalId, traversal.horizonFrom, traversal.horizonTo,
                  fence, nowFn(), enqueueWorkFn, false, masterLink.expansionGeneration,
                )
              }
            }
          } else {
            // Defer expansion to inbound-work queue
            await deferMasterExpansion(deps.em, conn, item.externalId, traversal.horizonFrom, traversal.horizonTo, fence, tickNow, enqueueWorkFn)
          }
        }
      }

      // Handle deletedExternalIds
      for (const deletedExtId of pageResult.deletedExternalIds) {
        try {
          const link = await deps.em.fork().findOne(CalendarEventLink, {
            connection: conn.id,
            externalEventId: deletedExtId,
            deletedAt: null,
          })
          if (!link) continue
          if (link.placement === 'skipped' && link.skipReason === 'series_master') {
            await markSeriesMasterRetired(deps.em, conn, link, fence, nowFn(), enqueueWorkFn)
            continue
          }
          await applyNormalizedEvent(deps.applyDeps, {
            connection: conn,
            rawEvent: {
              minimal: true,
              externalId: deletedExtId,
              seriesExternalId: link.externalSeriesId ?? null,
              instanceKey: link.instanceKey || null,
              status: 'cancelled',
              updatedAt: null,
              version: null,
            },
            runMode: traversal.mode,
            fromDeletedIds: true,
            fence,
          })
          const armed = await deps.em.fork().findOne(CalendarEventLink, {
            id: link.id, connection: conn.id, tenantId: conn.tenantId, deletedAt: null,
            recheckNextAt: { $lte: nowFn() }, recheckFailedAt: null, cancelledKeptSince: { $ne: null },
          })
          if (armed) {
            await enqueueWorkFn({
              kind: 'recheck', connectionId: conn.id, tenantId: conn.tenantId, linkId: armed.id,
              recheckVersion: armed.recheckVersion,
            })
          }
        } catch (error) {
          await retryEvent(error, conn, deletedExtId, enqueueWorkFn)
        }
      }

      hasMore = pageResult.hasMore
      pageState = pageResult.nextPageState
      if (!hasMore) {
        state = pageResult.nextState
      }

      // Commit page progress (or complete traversal when hasMore === false)
      if (!hasMore && traversal.mode === 'full') {
        const unseen = scheduledPages(
          after => deps.em.fork().find(CalendarEventLink, {
            connection: conn.id,
            tenantId: conn.tenantId,
            organizationId: conn.organizationId!,
            deletedAt: null,
            state: { $nin: ['unlinked', 'deleting'] },
            externalEventId: { $ne: null },
            $and: [
              { $or: [{ startsAt: null }, { startsAt: { $gte: traversal.horizonFrom, $lt: traversal.horizonTo } }] },
              { externalIdentityAt: { $lt: traversal.startedAt } },
              { $or: [{ lastSeenAt: null }, { lastSeenAt: { $lt: traversal.startedAt } }] },
            ],
            ...(after ? { id: { $gt: after } } : {}),
          }, { fields: ['id', 'externalSeriesId'], orderBy: { id: 'asc' }, limit: scheduledPageSize }),
          link => link.id,
        )
        for await (const page of unseen) {
          const series = [...new Set(page.flatMap(link => link.externalSeriesId ? [link.externalSeriesId] : []))]
          const deferred = series.length ? await deps.em.fork().find(CalendarEventLink, {
            connection: conn.id, tenantId: conn.tenantId, organizationId: conn.organizationId!,
            externalEventId: { $in: series }, deletedAt: null, skipReason: 'series_master',
            expansionNextAt: { $ne: null }, expansionFailedAt: null, retiredAt: null,
          }, { fields: ['externalEventId'] }) : []
          const pending = new Set(deferred.map(master => master.externalEventId))
          for (const link of page) {
            if (link.externalSeriesId && pending.has(link.externalSeriesId)) continue
            await enqueueWorkFn({
              kind: 'confirm', connectionId: conn.id, tenantId: conn.tenantId, linkId: link.id, attempt: 1,
            })
          }
        }
      }
      await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
        const { connection } = await checkHubFence(trx, fence)
        const now = nowFn()
        connection.lastProviderSuccessAt = now
        connection.rateLimitedSince = null
        connection.consecutiveFailures = 0

        if (hasMore) {
          connection.providerPageState = (pageState as Record<string, unknown> | null) ?? null
        } else {
          connection.providerState = (state as Record<string, unknown> | null) ?? null
          connection.providerPageState = null
          connection.traversalInvalidations = 0
          connection.lastListingCompletedStartedAt = traversal.startedAt
          if (traversal.mode === 'full') {
            connection.lastFullSyncAt = now
            if (
              connection.fullResyncRequestedAt &&
              connection.fullResyncRequestedAt.getTime() <= traversal.startedAt.getTime()
            ) {
              connection.fullResyncRequestedAt = null
            }
          } else {
            connection.lastIncrementalSyncAt = now
          }

          connection.traversalMode = null
          connection.traversalRunId = null
          connection.traversalStartedAt = null
          connection.traversalHorizonFrom = null
          connection.traversalHorizonTo = null
        }
        await trx.flush()
      })

      if (traversal.progressJobId && deps.progressService?.updateProgress) {
        await deps.progressService.updateProgress(
          traversal.progressJobId,
          { processedCount: eventsApplied },
          { tenantId: conn.tenantId, organizationId: conn.organizationId, userId: conn.userId },
        )
      }
    }

    if (hasMore) {
      await enqueueInboundFn({ connectionId: conn.id, tenantId: conn.tenantId })
      return {
        acquired: true,
        pagesProcessed,
        eventsApplied,
        completedTraversal: false,
        outcome: 'budget_exhausted',
      }
    }

    // Complete progress job if one was running
    if (traversal.progressJobId && deps.progressService?.completeJob) {
      await deps.progressService.completeJob(
        traversal.progressJobId,
        { resultSummary: { pagesProcessed, eventsApplied } },
        { tenantId: conn.tenantId, organizationId: conn.organizationId, userId: conn.userId },
      )
      await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
        const { connection } = await checkHubFence(trx, fence)
        if (connection.fullResyncProgressJobId === traversal.progressJobId) {
          connection.fullResyncProgressJobId = null
          await trx.flush()
        }
      })
    }

    // Periodic external retention sweep (once per day)
    await runExternalRetentionSweep(deps.em, conn, fence, config.externalRetentionDays, nowFn())
    await deps.applyDeps.events?.emit('calendar_sync.connection.synced', {
      connectionId: conn.id, organizationId: conn.organizationId, tenantId: conn.tenantId, userId: conn.userId,
    })

    return {
      acquired: true,
      pagesProcessed,
      eventsApplied,
      completedTraversal: true,
      outcome: 'completed',
    }
  } catch (err) {
    if (err instanceof CalendarFenceLostError) {
      return { acquired: true, pagesProcessed, eventsApplied, completedTraversal: false, outcome: 'fence_lost' }
    }

    getTelemetryRuntime()?.reportError(err, { module: 'calendar_sync', code: 'calendar_sync.inbound_failed' })
    if (err instanceof CalendarAuthError) {
      await handleInboundAuthError(deps, lease, fence, err)
      return { acquired: true, pagesProcessed, eventsApplied, completedTraversal: false, outcome: 'requires_reauth' }
    }

    if (err instanceof CalendarRateLimitError) {
      const delayMs = Math.max(5_000, err.retryAfter !== undefined ? err.retryAfter * 1000 : 60_000)
      await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
        const { connection } = await checkHubFence(trx, fence)
        const now = nowFn()
        if (!connection.rateLimitedSince) connection.rateLimitedSince = now
        await trx.flush()
      })
      await enqueueInboundFn({ connectionId: conn.id, tenantId: conn.tenantId }, { delayMs })
      return { acquired: true, pagesProcessed, eventsApplied, completedTraversal: false, outcome: 'rate_limited' }
    }

    // Other provider / transient error -> increment consecutiveFailures under lease fence
    const errorCode = err instanceof CalendarProviderUnavailableError ? 'provider_unavailable' : 'sync_failed'
    const failed = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      const { connection } = await checkHubFence(trx, fence)
      const now = nowFn()
      connection.consecutiveFailures = (connection.consecutiveFailures ?? 0) + 1
      if (connection.consecutiveFailures >= config.errorThreshold) {
        connection.status = 'error'
        connection.lastError = errorCode
        connection.statusChangedAt = now
        connection.leaseEpoch = String(BigInt(connection.leaseEpoch || '0') + 1n)
        connection.syncLeaseOwner = null
        connection.syncLeaseUntil = null
        const progressJobId = connection.fullResyncProgressJobId
        connection.fullResyncProgressJobId = null
        await trx.flush()
        return { progressJobId }
      }
      await trx.flush()
      return null
    })
    if (failed) await reportFailure(errorCode, failed.progressJobId)

    return { acquired: true, pagesProcessed, eventsApplied, completedTraversal: false, outcome: 'error' }
  } finally {
    await releaseLease(deps.em, fence)
  }
}

async function handleInboundAuthError(
  deps: InboundRunDeps,
  lease: AcquiredLease,
  fence: LeaseFenceSpec,
  err: CalendarAuthError,
): Promise<void> {
  const now = (deps.now ?? defaultNow)()
  const marked = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    const conn = await trx.findOne(
      CalendarConnection,
      {
        id: fence.connectionId,
        tenantId: fence.tenantId,
        status: 'active',
        syncLeaseOwner: fence.owner,
        leaseEpoch: fence.epoch,
        deletedAt: null,
      },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    if (!conn) return
    const channel = await readChannelForUpdate(trx, conn.channelId, fence.tenantId)
    if (
      channel &&
      (channel.deletedAt != null ||
        channel.status !== 'connected' ||
        String(channel.lifecycleGeneration) !== String(fence.generation))
    ) {
      return
    }
    conn.status = 'requires_reauth'
    conn.lastError = 'requires_reauth'
    conn.statusChangedAt = now
    conn.leaseEpoch = String(BigInt(conn.leaseEpoch || '0') + 1n)
    conn.syncLeaseOwner = null
    conn.syncLeaseUntil = null
    await trx.flush()

    if (deps.markChannelRequiresReauth) {
      return deps.markChannelRequiresReauth(trx, {
        channelId: conn.channelId,
        tenantId: conn.tenantId,
        organizationId: conn.organizationId ?? null,
        reason: err.message || 'Calendar access revoked',
      })
    }
    return true
  })

  if (typeof marked === 'object') {
    await marked.emitAfterCommit()
  } else if (marked) {
    await deps.applyDeps.events?.emit('communication_channels.channel.requires_reauth', {
      channelId: lease.channelId,
      tenantId: lease.connection.tenantId,
      organizationId: lease.connection.organizationId ?? null,
    })
  }
}

async function recoverInboundIntents(
  em: EntityManager,
  fence: LeaseFenceSpec,
  now: Date,
  enqueue: typeof enqueueInboundWork,
): Promise<void> {
  const overdue = { $lt: new Date(now.getTime() - 15 * 60_000) }
  const jobs = await runHubReadCommittedTx(em.fork(), async trx => {
    const { connection } = await checkHubFence(trx, fence)
    const target = { connectionId: connection.id, tenantId: connection.tenantId }
    const scope = { tenantId: connection.tenantId, organizationId: connection.organizationId! }
    const pending: InboundWorkJobPayload[] = []
    const links = { ...scope, connection: connection.id, deletedAt: null, state: { $nin: ['unlinked', 'deleting'] as CalendarEventLink['state'][] } }
    const expansions = await trx.find(CalendarEventLink, {
      ...links, expansionNextAt: overdue, expansionFailedAt: null, retiredAt: null,
      $or: [{ expansionStartedAt: { $ne: null } }, { expansionRequestedAt: { $ne: null } }],
    }, { fields: ['id'], orderBy: { expansionNextAt: 'asc' }, limit: scheduledPageSize })
    for (const link of expansions) pending.push({ ...target, kind: 'expand', linkId: link.id })
    const rechecks = await trx.find(CalendarEventLink, {
      ...links, recheckNextAt: overdue, recheckFailedAt: null, cancelledKeptSince: { $ne: null },
    }, { fields: ['id', 'recheckVersion'], orderBy: { recheckNextAt: 'asc' }, limit: scheduledPageSize })
    for (const link of rechecks) pending.push({ ...target, kind: 'recheck', linkId: link.id, recheckVersion: link.recheckVersion })
    const conferences = await trx.find(CalendarEventLink, {
      ...links, state: 'linked', conferencePending: true, externalEventId: { $ne: null }, lastSyncedAt: overdue,
    }, { fields: ['id', 'externalEventId'], orderBy: { lastSyncedAt: 'asc' }, limit: scheduledPageSize })
    for (const link of conferences) {
      if (link.externalEventId) pending.push({
        ...target, kind: 'confirm', conferencePoll: true, linkId: link.id, externalId: link.externalEventId, attempt: 1,
      })
    }
    const retirements = await trx.find(CalendarEventLink, {
      ...links, retireNextAt: overdue, retireFailedAt: null, retiredAt: { $ne: null },
    }, { fields: ['id'], orderBy: { retireNextAt: 'asc' }, limit: scheduledPageSize })
    for (const link of retirements) pending.push({ ...target, kind: 'retire', linkId: link.id })
    const replacements = await trx.find(CalendarEventLink, {
      ...links, replaceNextAt: overdue, replaceFailedAt: null, replaceRequestedAt: { $ne: null },
    }, { fields: ['id'], orderBy: { replaceNextAt: 'asc' }, limit: scheduledPageSize })
    for (const link of replacements) pending.push({ ...target, kind: 'replace', linkId: link.id })
    const identities = await trx.find(CalendarSeriesIdentity, {
      ...scope, connectionId: connection.id, nextAt: overdue, failedAt: null, icalUid: null,
    }, { fields: ['seriesExternalId'], orderBy: { nextAt: 'asc' }, limit: scheduledPageSize })
    for (const identity of identities) pending.push({ ...target, kind: 'identity', seriesExternalId: identity.seriesExternalId })
    return pending
  })
  for (const job of jobs) await enqueue(job)
}

async function resolveOrQueueSeriesIdentity(
  deps: InboundRunDeps,
  conn: CalendarConnection,
  seriesExternalId: string,
  fence: LeaseFenceSpec,
  now: Date,
  enqueueWork: typeof enqueueInboundWork,
): Promise<string | null> {
  const cached = await deps.em.fork().findOne(CalendarSeriesIdentity, {
    connectionId: conn.id,
    seriesExternalId,
  })
  if (cached?.icalUid) return cached.icalUid

  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    await checkHubFence(trx, fence)
    const existing = await trx.findOne(CalendarSeriesIdentity, {
      connectionId: conn.id,
      seriesExternalId,
    })
    if (!existing) {
      const row = trx.create(CalendarSeriesIdentity, {
        connectionId: conn.id,
        seriesExternalId,
        tenantId: conn.tenantId,
        organizationId: conn.organizationId!,
        icalUid: null,
        attempts: 0,
        nextAt: now,
      })
      trx.persist(row)
      await trx.flush()
    }
  })
  await enqueueWork({
    kind: 'identity',
    connectionId: conn.id,
    tenantId: conn.tenantId,
    seriesExternalId,
  })
  return null
}

export async function runMasterExpansionPage(
  deps: InboundRunDeps,
  input: {
    connection: CalendarConnection
    adapter: CalendarProviderAdapter
    masterLink: CalendarEventLink
    creds: { accessToken: string | null; credentials: Record<string, unknown> }
    accountIdentifier: string | null
    windowFrom: Date
    windowTo: Date
    masterVersion: string
    runMode: 'full' | 'incremental'
    fence: HubFenceSpec
    enqueueWork: typeof enqueueInboundWork
  },
): Promise<{ pagesUsed: number; instancesApplied: number }> {
  const config = readCalendarSyncConfig()
  const now = (deps.now ?? defaultNow)()
  const { connection, adapter, masterLink, creds, accountIdentifier, windowFrom, windowTo, masterVersion, runMode, fence } = input

  const canResume =
    masterLink.expansionMasterVersion === masterVersion &&
    masterLink.expansionFrom &&
    masterLink.expansionTo &&
    masterLink.expansionFrom.getTime() === windowFrom.getTime() &&
    masterLink.expansionTo.getTime() === windowTo.getTime()

  const pageState = canResume ? (masterLink.expansionPageState ?? null) : null
  const { ctx: providerCtx, cleanup } = buildProviderContext({
    accessToken: creds.accessToken,
    credentials: creds.credentials,
    accountIdentifier,
    externalCalendarId: connection.externalCalendarId,
    timeoutMs: config.adapterCallTimeoutMs,
  })

  let result
  try {
    result = await adapter.listInstances(providerCtx, {
      seriesExternalId: masterLink.externalEventId!,
      from: windowFrom,
      to: windowTo,
      pageState,
    })
  } catch (err) {
    if (err instanceof CalendarExpansionRestartRequiredError && pageState != null) {
      getTelemetryRuntime()?.reportError(err, { module: 'calendar_sync', code: 'calendar_sync.expansion_restart' })
      await deferMasterExpansion(deps.em, connection, masterLink.externalEventId!, windowFrom, windowTo, fence, now, input.enqueueWork, true)
      return { pagesUsed: 1, instancesApplied: 0 }
    }
    throw err
  } finally {
    cleanup()
  }

  let applied = 0
  for (const inst of result.instances) {
    try {
      await applyNormalizedEvent(deps.applyDeps, {
        connection,
        rawEvent: 'icalUid' in inst && !inst.icalUid ? { ...inst, icalUid: masterLink.icalUid } : inst,
        runMode,
        fence,
        lookbackCutoff: windowFrom,
      })
      applied += 1
    } catch (error) {
      await retryEvent(error, connection, inst.externalId, input.enqueueWork)
    }
  }

  const committed = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    await checkHubFence(trx, fence)
    await acquireExpandLock(trx, masterLink.id)
    const link = await trx.findOne(CalendarEventLink, { id: masterLink.id, deletedAt: null })
    if (!link || link.retiredAt || link.expansionGeneration !== masterLink.expansionGeneration) return false

    link.expansionGeneration = String(BigInt(link.expansionGeneration || '0') + 1n)
    link.expansionMasterVersion = masterVersion
    link.expansionFrom = windowFrom
    link.expansionTo = windowTo
    if (!link.expansionStartedAt) link.expansionStartedAt = now
    link.expansionRequestedAt = null
    link.expansionRequestedFrom = null
    link.expansionRequestedTo = null
    link.expansionAttempts = 0

    if (result.nextPageState == null) {
      link.expansionPageState = null
      link.expandedUntil = windowTo
      link.lastExpansionFrom = windowFrom
      link.lastExpansionTo = windowTo
      link.lastExpansionStartedAt = link.expansionStartedAt
      link.lastExpansionCompletedAt = now
      link.expansionStartedAt = null
      link.expansionFrom = null
      link.expansionTo = null
      link.expansionNextAt = null
      link.expansionHighWaterAt = null
      link.expansionHighWaterPages = 0
      link.expansionRestartsWithoutProgress = 0
    } else {
      link.expansionPageState = result.nextPageState as Record<string, unknown>
      link.expansionCoveredUntil = result.coveredUntil ? new Date(result.coveredUntil) : null
      link.expansionNextAt = now
    }
    await trx.flush()
    return true
  })

  if (committed && result.nextPageState != null) {
    await input.enqueueWork({
      kind: 'expand',
      connectionId: connection.id,
      tenantId: connection.tenantId,
      linkId: masterLink.id,
    })
  }

  return { pagesUsed: 1, instancesApplied: applied }
}

export async function deferMasterExpansion(
  em: EntityManager,
  conn: CalendarConnection,
  masterExternalId: string,
  from: Date,
  to: Date,
  fence: HubFenceSpec,
  now: Date,
  enqueueWork: typeof enqueueInboundWork,
  restart = false,
  failedGeneration?: string,
): Promise<void> {
  const deferred = await runHubReadCommittedTx(em.fork(), async (trx) => {
    await checkHubFence(trx, fence)
    const link = await trx.findOne(CalendarEventLink, {
      connection: conn.id,
      externalEventId: masterExternalId,
      deletedAt: null,
    })
    if (!link || link.skipReason !== 'series_master' || link.retiredAt || link.expansionFailedAt) return null
    await acquireExpandLock(trx, link.id)
    await trx.refresh(link)
    if (link.retiredAt || link.deletedAt || link.expansionFailedAt) return null
    if (failedGeneration !== undefined && link.expansionGeneration !== failedGeneration) return null
    if (link.expansionNextAt && link.expansionNextAt > now) return null
    if (restart) {
      link.expansionPageState = null
      link.expansionStartedAt = null
      link.expansionFrom = null
      link.expansionTo = null
    }
    link.expansionGeneration = String(BigInt(link.expansionGeneration || '0') + 1n)
    link.expansionRequestedAt = now
    link.expansionRequestedFrom = from
    link.expansionRequestedTo = to
    let delayMs = 0
    if (failedGeneration !== undefined) {
      link.expansionAttempts += 1
      if (link.expansionAttempts >= readCalendarSyncConfig().inboundRetryMaxAttempts) {
        link.expansionFailedAt = now
        link.expansionNextAt = null
        await trx.flush()
        return null
      }
      delayMs = inboundRetryDelay(link.expansionAttempts)
    }
    link.expansionNextAt = new Date(now.getTime() + delayMs)
    await trx.flush()
    return { linkId: link.id, delayMs }
  })
  if (deferred) {
    const job = { kind: 'expand' as const, connectionId: conn.id, tenantId: conn.tenantId, linkId: deferred.linkId }
    if (deferred.delayMs) await enqueueWork(job, { delayMs: deferred.delayMs })
    else await enqueueWork(job)
  }
}

async function markSeriesMasterRetired(
  em: EntityManager,
  conn: CalendarConnection,
  masterLink: CalendarEventLink,
  fence: LeaseFenceSpec,
  now: Date,
  enqueueWork: typeof enqueueInboundWork,
): Promise<void> {
  await runHubReadCommittedTx(em.fork(), async (trx) => {
    await checkHubFence(trx, fence)
    await acquireExpandLock(trx, masterLink.id)
    const link = await trx.findOne(CalendarEventLink, { id: masterLink.id, deletedAt: null })
    if (!link) return
    link.retiredAt = now
    link.retireNextAt = now
    link.expansionGeneration = String(BigInt(link.expansionGeneration || '0') + 1n)
    link.expansionPageState = null
    link.expansionStartedAt = null
    link.expansionRequestedAt = null
    link.expansionNextAt = null
    await trx.flush()
  })
  await enqueueWork({
    kind: 'retire',
    connectionId: conn.id,
    tenantId: conn.tenantId,
    linkId: masterLink.id,
  })
}

async function runExternalRetentionSweep(
  em: EntityManager,
  conn: CalendarConnection,
  fence: LeaseFenceSpec,
  retentionDays: number,
  now: Date,
): Promise<void> {
  if (conn.lastRetentionAt && now.getTime() - conn.lastRetentionAt.getTime() < 86_400_000) {
    return
  }
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000)
  await runHubReadCommittedTx(em.fork(), async (trx) => {
    const { connection } = await checkHubFence(trx, fence)
    await trx.nativeUpdate(CalendarExternalEvent, {
      connectionId: connection.id,
      tenantId: connection.tenantId,
      organizationId: connection.organizationId ?? null,
      deletedAt: null,
      endsAt: { $lt: cutoff },
    }, { deletedAt: now })
    connection.lastRetentionAt = now
    await trx.flush()
  }).catch(error => {
    getTelemetryRuntime()?.reportError(error, { module: 'calendar_sync', code: 'calendar_sync.retention_failed' })
  })
}

export { applyGoneCopyRule }
