import { LockMode } from '@mikro-orm/core'
import { CALENDAR_CONNECTION_LOG_SCOPE } from '../lib/log-scope'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { calculateBackoffDelayMs } from '@open-mercato/shared/lib/delivery/retry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarSeriesIdentity,
} from '../data/entities'
import { applyGoneCopyRule, applyNormalizedEvent } from '../lib/apply-normalized-event'
import { isCalendarOwnerActive, readChannelRow, resolveCalendarProviderCredentials, type CredentialsServiceLike } from '../lib/channel-reader'
import { readCalendarSyncConfig } from '../lib/config'
import { buildProviderContext, deferMasterExpansion, runMasterExpansionPage, inboundRetryDelay } from '../lib/inbound-runner'
import { runHubReadCommittedTx } from '../lib/lifecycle'
import { CalendarFenceLostError, checkHubFence, type WorkFenceSpec } from '../lib/meeting-locks'
import { CalendarAuthError, CalendarNotFoundError, CalendarRateLimitError } from '../lib/provider/errors'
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

const MAX_CONFERENCE_POLLS = 5

async function failPendingConference(em: EntityManager, fence: WorkFenceSpec, payload: InboundWorkJobPayload) {
  if (!payload.linkId || !payload.externalId) return
  await runHubReadCommittedTx(em.fork(), async trx => {
    const { connection } = await checkHubFence(trx, fence)
    const link = await trx.findOne(CalendarEventLink, {
      id: payload.linkId, connection: connection.id, tenantId: connection.tenantId,
      organizationId: connection.organizationId!, externalEventId: payload.externalId,
      state: 'linked', conferencePending: true, deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    if (!link) return
    link.conferencePending = false
    link.lastError = 'outbound_sync_failed'
    await trx.flush()
  })
}

async function recordIntentFailure(
  em: EntityManager,
  fence: WorkFenceSpec,
  payload: InboundWorkJobPayload,
  maxAttempts: number,
): Promise<number | null> {
  const { kind, seriesExternalId, linkId } = payload
  if (kind === 'apply' || kind === 'confirm') return payload.attempt ?? 1
  return runHubReadCommittedTx(em.fork(), async trx => {
    const { connection } = await checkHubFence(trx, fence)
    const scope = { tenantId: connection.tenantId, organizationId: connection.organizationId! }
    const now = new Date()
    const nextAt = (count: number) => new Date(now.getTime() + inboundRetryDelay(count))
    if (kind === 'identity') {
      if (!seriesExternalId) return null
      const identity = await trx.findOne(CalendarSeriesIdentity, {
        ...scope, connectionId: connection.id, seriesExternalId, icalUid: null, failedAt: null,
      }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      if (!identity) return null
      identity.attempts += 1
      if (identity.attempts >= maxAttempts) identity.failedAt = now
      else identity.nextAt = nextAt(identity.attempts)
      await trx.flush()
      return identity.attempts
    }
    if (!linkId) return null
    const link = await trx.findOne(CalendarEventLink, {
      ...scope, id: linkId, connection: connection.id, deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    if (!link || (kind === 'recheck' && link.recheckVersion !== payload.recheckVersion)) return null
    const prefix = kind === 'expand' ? 'expansion' : kind
    const attemptsField = `${prefix}Attempts` as const
    const failedField = `${prefix}FailedAt` as const
    const dueField = `${prefix}NextAt` as const
    if (!link[dueField] || link[failedField]) return null
    const count = ++link[attemptsField]
    if (count >= maxAttempts) link[failedField] = now
    else link[dueField] = nextAt(count)
    await trx.flush()
    return count
  })
}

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
  const attempt = payload.attempt ?? 1
  const conferencePoll = payload.kind === 'confirm' && payload.conferencePoll
  const maxAttempts = conferencePoll ? MAX_CONFERENCE_POLLS : config.inboundRetryMaxAttempts
  const pauseStateless = async () => {
    if (!conferencePoll && (payload.kind === 'apply' || payload.kind === 'confirm') && attempt < maxAttempts) {
      await enqueueInboundWork({ ...payload, attempt: attempt + 1 }, { delayMs: config.errorRetryMinutes * 60_000 })
    }
  }
  const em = (ctx.resolve('em') as EntityManager).fork()
  const conn = await em.findOne(CalendarConnection, {
    id: payload.connectionId,
    tenantId: payload.tenantId,
    deletedAt: null,
  })
  if (!conn || !conn.organizationId || conn.status !== 'active') {
    if (conn?.status === 'error') await pauseStateless()
    return
  }

  const stateService = resolveIntegrationStateService(ctx)
  if (stateService) {
    const enabled = await stateService.isEnabled(`channel_${conn.providerKey}`, {
      tenantId: conn.tenantId,
      organizationId: conn.organizationId,
    })
    if (!enabled) {
      await pauseStateless()
      return
    }
  }

  const adapter = getCalendarProviderAdapter(conn.providerKey)
  if (!adapter) return

  if (conn.userId && !(await isCalendarOwnerActive(em, conn.userId, conn.tenantId))) {
    return
  }

  const channel = await readChannelRow(em, conn.channelId, conn.tenantId)
  if (channel && (channel.deletedAt != null || !channel.isActive || channel.status !== 'connected')) {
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
  const applyDeps = createRuntimeApplyDeps(ctx, em)
  const now = new Date()

  try {
    const creds = await resolveCalendarProviderCredentials(credsService, channel)
    const { ctx: providerCtx, cleanup } = buildProviderContext({
      ...creds,
      accountIdentifier: channel?.externalIdentifier ?? conn.externalCalendarId ?? null,
      externalCalendarId: conn.externalCalendarId,
      timeoutMs: config.adapterCallTimeoutMs,
    })

    try {
      if (payload.kind === 'apply' || payload.kind === 'confirm' || payload.kind === 'recheck' || payload.kind === 'replace') {
        const link = payload.linkId
          ? await em.findOne(CalendarEventLink, { id: payload.linkId, connection: conn.id, tenantId: conn.tenantId, deletedAt: null })
          : payload.externalId
            ? await em.findOne(CalendarEventLink, { connection: conn.id, externalEventId: payload.externalId, deletedAt: null })
            : null

        if (payload.linkId && !link) return
        if (conferencePoll && (!link?.conferencePending || link.state !== 'linked' || link.externalEventId !== payload.externalId)) return
        if (payload.kind === 'replace' && (!link?.replaceRequestedAt || link.replaceFailedAt)) return
        if (payload.kind === 'recheck' && link) {
          if (
            link.state === 'unlinked' || link.recheckFailedAt || !link.recheckNextAt || link.recheckNextAt > now ||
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
              if (persisted?.cancelledKeptSince && persisted.recheckVersion === link.recheckVersion) {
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
        if (conferencePoll && link) {
          const current = await em.fork().findOne(CalendarEventLink, {
            id: link.id, connection: conn.id, tenantId: conn.tenantId, organizationId: conn.organizationId,
            externalEventId: extId, state: 'linked', conferencePending: true, deletedAt: null,
          })
          if (!current) return
        }
        if (conferencePoll && fetched && fetched.status !== 'cancelled' && 'conference' in fetched && !fetched.conference?.url) {
          if (fetched.conference?.pending && attempt < maxAttempts) {
            await enqueueInboundWork({ ...payload, attempt: attempt + 1 }, { delayMs: calculateBackoffDelayMs(attempt + 1) })
          } else {
            await failPendingConference(em, fence, payload)
          }
          return
        }
        if (payload.kind === 'recheck' && link) {
          const current = await em.fork().findOne(CalendarEventLink, {
            id: link.id, connection: conn.id, tenantId: conn.tenantId, deletedAt: null,
            recheckVersion: link.recheckVersion, cancelledKeptSince: { $ne: null },
          })
          if (!current) return
        }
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

        if ('isSeriesMaster' in fetched && fetched.isSeriesMaster && fetched.status !== 'cancelled') {
          await deferMasterExpansion(em, conn, fetched.externalId,
            new Date(now.getTime() - config.importLookbackDays * 86_400_000),
            new Date(now.getTime() + config.horizonDays * 86_400_000), fence, now, enqueueInboundWork)
        }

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
        const pending = await em.findOne(CalendarSeriesIdentity, {
          connectionId: conn.id, tenantId: conn.tenantId, organizationId: conn.organizationId,
          seriesExternalId: payload.seriesExternalId, icalUid: null, failedAt: null,
        })
        if (!pending) return
        const masterEvent = await adapter.getEvent(providerCtx, payload.seriesExternalId).catch(error => {
          if (error instanceof CalendarNotFoundError) return null
          throw error
        })
        if (!masterEvent || masterEvent.status === 'cancelled') {
          const seriesExternalId = payload.seriesExternalId
          await runHubReadCommittedTx(em.fork(), async trx => {
            await checkHubFence(trx, fence)
            await trx.nativeDelete(CalendarSeriesIdentity, {
              connectionId: conn.id, tenantId: conn.tenantId, organizationId: conn.organizationId!,
              seriesExternalId, icalUid: null, updatedAt: pending.updatedAt,
            })
          })
          return
        }
        if (!('icalUid' in masterEvent) || !masterEvent.icalUid) {
          throw new Error('[internal] Calendar series identity unavailable')
        }
        const resolvedUid = masterEvent.icalUid
        await applyNormalizedEvent(applyDeps, { connection: conn, rawEvent: masterEvent, runMode: 'incremental', fence })
        await deferMasterExpansion(em, conn, masterEvent.externalId,
          new Date(now.getTime() - config.importLookbackDays * 86_400_000),
          new Date(now.getTime() + config.horizonDays * 86_400_000), fence, now, enqueueInboundWork)
        await runHubReadCommittedTx(em.fork(), async (trx) => {
          await checkHubFence(trx, fence)
          const row = await trx.findOne(CalendarSeriesIdentity, {
            connectionId: conn.id,
            seriesExternalId: payload.seriesExternalId!,
          })
          if (row) {
            row.icalUid = resolvedUid
            row.masterVersion = masterEvent.version
            row.attempts = 0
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
          connection: conn.id,
          tenantId: conn.tenantId,
          deletedAt: null,
        })
        if (!masterLink || !masterLink.externalEventId || masterLink.retiredAt || masterLink.expansionFailedAt) {
          return
        }
        if (masterLink.expansionNextAt && masterLink.expansionNextAt > now) return
        if (!masterLink.expansionRequestedAt && !masterLink.expansionStartedAt) return
        const resuming = Boolean(masterLink.expansionPageState && masterLink.expansionStartedAt)
        const windowFrom = resuming ? masterLink.expansionFrom : masterLink.expansionRequestedFrom
        const windowTo = resuming ? masterLink.expansionTo : masterLink.expansionRequestedTo
        if (!windowFrom || !windowTo) return
        await runMasterExpansionPage({ em, applyDeps }, {
          connection: conn,
          adapter,
          masterLink,
          creds,
          accountIdentifier: providerCtx.accountIdentifier,
          windowFrom,
          windowTo,
          masterVersion: (resuming ? masterLink.expansionMasterVersion : masterLink.externalVersion) ?? '',
          runMode: 'incremental',
          fence,
          enqueueWork: enqueueInboundWork,
        })
        return
      }

      if (payload.kind === 'retire' && payload.linkId) {
        const masterLink = await em.findOne(CalendarEventLink, {
          id: payload.linkId,
          connection: conn.id,
          tenantId: conn.tenantId,
          deletedAt: null,
        })
        if (!masterLink || !masterLink.retiredAt || !masterLink.externalEventId || !masterLink.retireNextAt || masterLink.retireNextAt > now || masterLink.retireFailedAt) return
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
            $or: [{ lastSeenAt: null }, { lastSeenAt: { $lt: masterLink.retiredAt } }],
            ...(payload.afterLinkId ? { id: { $gt: payload.afterLinkId } } : {}),
            state: { $nin: ['unlinked', 'deleting'] },
          },
          { limit: config.retireBatch, orderBy: { id: 'asc' } },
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
          await enqueueInboundWork({ ...payload, attempt: 1, afterLinkId: instances[instances.length - 1].id })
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
    if (err instanceof CalendarFenceLostError) return
    getTelemetryRuntime()?.reportError(err, { module: 'calendar_sync', code: 'calendar_sync.inbound_work_failed' })
    if (err instanceof CalendarAuthError) {
      await pauseStateless()
      return
    }
    if (err instanceof CalendarRateLimitError) {
      await enqueueInboundWork(payload, {
        delayMs: Math.max(5_000, err.retryAfter !== undefined ? err.retryAfter * 1000 : 60_000),
      })
      return
    }

    const failures = await recordIntentFailure(em, fence, payload, maxAttempts)
    if (failures === null) return
    if (failures < maxAttempts) {
      await enqueueInboundWork({ ...payload, attempt: failures + 1 }, { delayMs: inboundRetryDelay(failures) })
      return
    }

    if (conferencePoll) await failPendingConference(em, fence, payload)

    // Give up: log via integrationLogService and report throttled failure
    const logService = resolveIntegrationLogService(ctx)
    if (logService) {
      await logService
        .write(
          {
            integrationId: `channel_${conn.providerKey}`,
            level: 'error',
            code: 'calendar_sync.inbound_event_failed',
            message: 'Inbound calendar event failed after max attempts',
            scopeEntityType: CALENDAR_CONNECTION_LOG_SCOPE,
            scopeEntityId: conn.id,
            payload: {
              kind: payload.kind,
              externalId: payload.externalId ?? null,
              linkId: payload.linkId ?? null,
              attempts: failures,
            },
          },
          { tenantId: conn.tenantId, organizationId: conn.organizationId },
        )
        .catch(writeError => {
          getTelemetryRuntime()?.reportError(writeError, { module: 'calendar_sync', code: 'calendar_sync.log_failed' })
        })
    }
    logger.error('Inbound work job given up after max attempts', { connectionId: conn.id, kind: payload.kind })
  }
}
