import { CALENDAR_CONNECTION_LOG_SCOPE } from '../lib/log-scope'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { calculateBackoffDelayMs } from '@open-mercato/shared/lib/delivery/retry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarSeriesIdentity,
} from '../data/entities'
import { applyGoneCopyRule, applyNormalizedEvent } from '../lib/apply-normalized-event'
import { readChannelForShare, type CredentialsServiceLike } from '../lib/channel-reader'
import { readCalendarSyncConfig } from '../lib/config'
import { buildProviderContext } from '../lib/inbound-runner'
import { runHubReadCommittedTx } from '../lib/lifecycle'
import { CalendarFenceLostError, checkHubFence, type WorkFenceSpec } from '../lib/meeting-locks'
import { CalendarAuthError, CalendarRateLimitError } from '../lib/provider/errors'
import { getCalendarProviderAdapter } from '../lib/provider/registry'
import {
  CALENDAR_SYNC_QUEUES,
  enqueueInboundWork,
  type InboundWorkJobPayload,
} from '../lib/queues'
import {
  createRuntimeApplyDeps,
  resolveIntegrationLogService,
  resolveIntegrationStateService,
  type ResolverLike,
} from '../lib/runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'worker:inbound-work' })

export const metadata: WorkerMeta = {
  queue: CALENDAR_SYNC_QUEUES.inboundWork,
  id: 'calendar_sync:inbound-work',
  concurrency: 4,
}

type HandlerContext = JobContext & ResolverLike

export default async function handle(
  job: QueuedJob<InboundWorkJobPayload>,
  ctx: HandlerContext,
): Promise<void> {
  const payload = job.payload
  if (!payload?.connectionId || !payload?.tenantId || !payload?.kind) {
    logger.warn('Skipping malformed inbound-work job')
    return
  }

  const config = readCalendarSyncConfig()
  const em = (ctx.resolve('em') as EntityManager).fork()
  const conn = await em.findOne(CalendarConnection, {
    id: payload.connectionId,
    tenantId: payload.tenantId,
    deletedAt: null,
  })
  if (!conn || !conn.organizationId || conn.status !== 'active') {
    if (conn?.status === 'error' && (payload.kind === 'apply' || payload.kind === 'confirm')) {
      await enqueueInboundWork(payload, { delayMs: config.errorRetryMinutes * 60_000 })
    }
    return
  }

  const stateService = resolveIntegrationStateService(ctx)
  if (stateService) {
    const enabled = await stateService.isEnabled(`channel_${conn.providerKey}`, {
      tenantId: conn.tenantId,
      organizationId: conn.organizationId,
    })
    if (!enabled) {
      if (payload.kind === 'apply' || payload.kind === 'confirm') {
        await enqueueInboundWork(payload, { delayMs: config.errorRetryMinutes * 60_000 })
      }
      return
    }
  }

  const adapter = getCalendarProviderAdapter(conn.providerKey)
  if (!adapter) return

  const channel = await readChannelForShare(em, conn.channelId, conn.tenantId)
  if (channel && (channel.deletedAt != null || channel.status !== 'connected')) {
    return
  }

  const fence: WorkFenceSpec = {
    kind: 'work',
    connectionId: conn.id,
    tenantId: conn.tenantId,
    generation: String(conn.channelGeneration),
  }

  const credsService = ctx.resolve<CredentialsServiceLike>('integrationCredentialsService', {
    allowUnregistered: true,
  })
  const rawCreds =
    credsService
      ? (await credsService.resolve(`channel_${conn.providerKey}`, {
          tenantId: conn.tenantId,
          organizationId: conn.organizationId ?? null,
          userId: conn.userId,
        })) ?? {}
      : {}
  const accessToken =
    typeof rawCreds.accessToken === 'string'
      ? rawCreds.accessToken
      : typeof rawCreds.access_token === 'string'
        ? rawCreds.access_token
        : null

  const applyDeps = createRuntimeApplyDeps(ctx, em)
  const attempt = payload.attempt ?? 1
  const now = new Date()

  try {
    const { ctx: providerCtx, cleanup } = buildProviderContext({
      accessToken,
      credentials: rawCreds,
      accountIdentifier: channel?.externalIdentifier ?? conn.externalCalendarId ?? null,
      externalCalendarId: conn.externalCalendarId,
      timeoutMs: config.adapterCallTimeoutMs,
    })

    try {
      if (payload.kind === 'apply' || payload.kind === 'confirm' || payload.kind === 'recheck' || payload.kind === 'replace') {
        const link = payload.linkId
          ? await em.findOne(CalendarEventLink, { id: payload.linkId, tenantId: conn.tenantId, deletedAt: null })
          : payload.externalId
            ? await em.findOne(CalendarEventLink, { connection: conn.id, externalEventId: payload.externalId, deletedAt: null })
            : null

        if (payload.kind === 'recheck' && link) {
          if (
            link.state === 'unlinked' ||
            !link.cancelledKeptSince ||
            (payload.recheckVersion !== undefined && payload.recheckVersion !== link.recheckVersion)
          ) {
            return
          }
          // Stop re-arming once retention window has passed
          const ageMs = now.getTime() - link.cancelledKeptSince.getTime()
          if (ageMs >= config.externalRetentionDays * 24 * 60 * 60 * 1000) {
            await runHubReadCommittedTx(em.fork(), async (trx) => {
              await checkHubFence(trx, fence)
              const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
              if (persisted) {
                persisted.state = 'unlinked'
                persisted.unlinkReason = persisted.unlinkReason ?? 'sweep'
                persisted.recheckNextAt = null
                persisted.isPrimary = false
                await trx.flush()
              }
            })
            return
          }
        }

        const extId = payload.externalId ?? link?.externalEventId
        if (!extId) return

        const fetched = await adapter.getEvent(providerCtx, extId)
        if (!fetched) {
          if (link) {
            await applyGoneCopyRule(applyDeps, { connection: conn, link, fence })
          }
          return
        }

        await applyNormalizedEvent(applyDeps, {
          connection: conn,
          rawEvent: fetched,
          runMode: payload.kind === 'replace' ? 'full' : 'incremental',
          fence,
        })

        if (payload.kind === 'replace' && link) {
          await runHubReadCommittedTx(em.fork(), async (trx) => {
            await checkHubFence(trx, fence)
            const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
            if (persisted) {
              persisted.replaceRequestedAt = null
              persisted.replaceNextAt = null
              persisted.replaceAttempts = 0
              persisted.replaceFailedAt = null
              await trx.flush()
            }
          })
        }
        return
      }

      if (payload.kind === 'identity' && payload.seriesExternalId) {
        const masterEvent = await adapter.getEvent(providerCtx, payload.seriesExternalId)
        if (!masterEvent || ('minimal' in masterEvent && masterEvent.minimal === true)) {
          return
        }
        const resolvedUid = (masterEvent as { icalUid: string | null }).icalUid
        if (!resolvedUid) return
        await runHubReadCommittedTx(em.fork(), async (trx) => {
          await checkHubFence(trx, fence)
          const row = await trx.findOne(CalendarSeriesIdentity, {
            connectionId: conn.id,
            seriesExternalId: payload.seriesExternalId!,
          })
          if (row) {
            row.icalUid = resolvedUid
            row.masterVersion = masterEvent.version
            row.nextAt = null
            row.failedAt = null
            await trx.flush()
          }
        })
        return
      }

      if (payload.kind === 'expand' && payload.linkId) {
        const masterLink = await em.findOne(CalendarEventLink, {
          id: payload.linkId,
          tenantId: conn.tenantId,
          deletedAt: null,
        })
        if (!masterLink || !masterLink.externalEventId || masterLink.retiredAt || masterLink.expansionFailedAt) {
          return
        }
        const from =
          masterLink.expansionFrom ??
          masterLink.expansionRequestedFrom ??
          new Date(now.getTime() - config.importLookbackDays * 24 * 60 * 60 * 1000)
        const to =
          masterLink.expansionTo ??
          masterLink.expansionRequestedTo ??
          new Date(now.getTime() + config.horizonDays * 24 * 60 * 60 * 1000)

        const page = await adapter.listInstances(providerCtx, {
          seriesExternalId: masterLink.externalEventId,
          from,
          to,
          pageState: masterLink.expansionPageState ?? null,
        })

        for (const inst of page.instances) {
          await applyNormalizedEvent(applyDeps, {
            connection: conn,
            rawEvent: inst,
            runMode: 'incremental',
            fence,
            lookbackCutoff: from,
          })
        }

        await runHubReadCommittedTx(em.fork(), async (trx) => {
          await checkHubFence(trx, fence)
          const link = await trx.findOne(CalendarEventLink, { id: masterLink.id, deletedAt: null })
          if (!link) return
          if (page.nextPageState == null) {
            link.expansionPageState = null
            link.expandedUntil = to
            link.lastExpansionFrom = from
            link.lastExpansionTo = to
            link.lastExpansionCompletedAt = now
            link.expansionStartedAt = null
            link.expansionRequestedAt = null
            link.expansionNextAt = null
          } else {
            link.expansionPageState = page.nextPageState as Record<string, unknown>
            link.expansionCoveredUntil = page.coveredUntil ? new Date(page.coveredUntil) : null
            link.expansionNextAt = now
          }
          await trx.flush()
        })

        if (page.nextPageState != null) {
          await enqueueInboundWork(payload)
        }
        return
      }

      if (payload.kind === 'retire' && payload.linkId) {
        const masterLink = await em.findOne(CalendarEventLink, {
          id: payload.linkId,
          tenantId: conn.tenantId,
          deletedAt: null,
        })
        if (!masterLink || !masterLink.retiredAt || !masterLink.externalEventId) return
        const fetched = await adapter.getEvent(providerCtx, masterLink.externalEventId)
        if (fetched && fetched.status !== 'cancelled') {
          await runHubReadCommittedTx(em.fork(), async (trx) => {
            await checkHubFence(trx, fence)
            const link = await trx.findOne(CalendarEventLink, { id: masterLink.id, deletedAt: null })
            if (link) {
              link.retiredAt = null
              link.retireNextAt = null
              await trx.flush()
            }
          })
          return
        }

        const instances = await em.find(
          CalendarEventLink,
          {
            connection: conn.id,
            externalSeriesId: masterLink.externalEventId,
            deletedAt: null,
            state: { $nin: ['unlinked', 'deleting'] },
          },
          { limit: config.retireBatch },
        )
        const isGone = fetched === null
        for (const inst of instances) {
          if (inst.lastSeenAt && masterLink.retiredAt && inst.lastSeenAt.getTime() >= masterLink.retiredAt.getTime()) {
            continue
          }
          if (isGone) {
            await applyGoneCopyRule(applyDeps, { connection: conn, link: inst, fence })
          } else if (inst.externalEventId) {
            await applyNormalizedEvent(applyDeps, {
              connection: conn,
              rawEvent: {
                minimal: true,
                externalId: inst.externalEventId,
                seriesExternalId: masterLink.externalEventId,
                instanceKey: inst.instanceKey || null,
                status: 'cancelled',
                updatedAt: null,
                version: null,
              },
              runMode: 'incremental',
              fence,
            })
          }
        }
        if (instances.length >= config.retireBatch) {
          await enqueueInboundWork(payload)
        } else {
          await runHubReadCommittedTx(em.fork(), async (trx) => {
            await checkHubFence(trx, fence)
            const link = await trx.findOne(CalendarEventLink, { id: masterLink.id, deletedAt: null })
            if (link) {
              link.retireNextAt = null
              await trx.flush()
            }
          })
        }
      }
    } finally {
      cleanup()
    }
  } catch (err) {
    if (err instanceof CalendarFenceLostError || err instanceof CalendarAuthError) {
      return
    }
    if (err instanceof CalendarRateLimitError) {
      await enqueueInboundWork(payload, {
        delayMs: Math.max(5_000, err.retryAfter !== undefined ? err.retryAfter * 1000 : 60_000),
      })
      return
    }

    if (attempt < config.inboundRetryMaxAttempts) {
      const delayMs = Math.min(
        calculateBackoffDelayMs(attempt, { baseDelayMs: 60_000 }),
        3_600_000,
      )
      await enqueueInboundWork({ ...payload, attempt: attempt + 1 }, { delayMs })
      return
    }

    // Give up: log via integrationLogService and report throttled failure
    const logService = resolveIntegrationLogService(ctx)
    if (logService) {
      await logService
        .write(
          {
            integrationId: `channel_${conn.providerKey}`,
            level: 'error',
            code: 'calendar_sync.inbound_event_failed',
            message: err instanceof Error ? err.message : 'Inbound calendar event failed after max attempts',
            scopeEntityType: CALENDAR_CONNECTION_LOG_SCOPE,
            scopeEntityId: conn.id,
            payload: {
              kind: payload.kind,
              externalId: payload.externalId ?? null,
              linkId: payload.linkId ?? null,
              attempts: attempt,
            },
          },
          { tenantId: conn.tenantId, organizationId: conn.organizationId },
        )
        .catch(() => {})
    }
    logger.error('Inbound work job given up after max attempts', { connectionId: conn.id, kind: payload.kind, err })
  }
}
