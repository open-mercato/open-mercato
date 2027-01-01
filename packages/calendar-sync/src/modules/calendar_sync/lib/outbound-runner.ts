import { sanitizeExternalHttpUrl } from './external-url'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { allDayEndInstant, allDaySpanDays } from '@open-mercato/core/helpers/calendar/interactionTiming'
import { calendarInstantToWallTime, isCalendarTimezone } from '@open-mercato/core/helpers/calendar/timezone'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { calculateBackoffDelayMs } from '@open-mercato/shared/lib/delivery/retry'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarInteractionStatus,
} from '../data/entities'
import {
  applyNormalizedEvent,
  buildAttendeeHashes,
  executeInteractionUpdateWithWatermark,
  type ApplyEventDeps,
} from './apply-normalized-event'
import {
  isCalendarOwnerActive,
  markBackingChannelRequiresReauth,
  readChannelRow,
  readChannelForUpdate,
  resolveCalendarProviderCredentials,
  type CredentialsServiceLike,
} from './channel-reader'
import { readCalendarSyncConfig } from './config'
import { computeIdempotencyKey, computeEventContentHash, sanitizeConferenceData } from './content-hash'
import { mergeUidCollision, type DemotionDeps } from './demotion'
import { buildProviderContext } from './inbound-runner'
import {
  upsertInteractionStatus,
  type InteractionSnapshotRow,
} from './interaction-status'
import { runHubReadCommittedTx } from './lifecycle'
import {
  acquireInteractionLock,
  CalendarFenceLostError,
  checkHubFence,
  acquireMeetingLocksOrdered,
} from './meeting-locks'
import {
  CalendarAuthError,
  CalendarNotFoundError,
  CalendarRateLimitError,
  CalendarVersionConflictError,
  isCalendarProviderUnavailableError,
} from './provider/errors'
import { getCalendarProviderAdapter } from './provider/registry'
import type { CalendarProviderAdapter, OutboundCalendarEvent } from './provider/types'
import { enqueueInboundWork, enqueueOutbound } from './queues'
import type { IntegrationStateServiceLike } from './runtime-deps'

const logger = createLogger('calendar_sync').child({ component: 'outbound-runner' })

export type OutboundRunDeps = {
  em: EntityManager
  applyDeps: ApplyEventDeps
  demotionDeps: DemotionDeps
  credentialsService?: CredentialsServiceLike | null
  integrationStateService?: IntegrationStateServiceLike | null
  describeInteraction?: (input: {
    interactionId: string
    userId: string
    tenantId: string
    organizationId: string
  }) => Promise<{ visible: boolean; baseKind: string | null }>
  getAdapter?: (providerKey: string) => CalendarProviderAdapter | null
  enqueueWork?: typeof enqueueInboundWork
  enqueueOutboundFn?: typeof enqueueOutbound
  now?: () => Date
}

export type OutboundRunOutcome = {
  action:
    | 'noop'
    | 'deleted_provider'
    | 'detached_missing'
    | 'cancelled_provider'
    | 'inserted_provider'
    | 'patched_provider'
    | 'conflict_reapplied'
    | 'rate_limited'
    | 'requires_reauth'
    | 'skipped_non_syncable_kind'
}

function buildOutboundPayload(
  row: InteractionSnapshotRow,
  link: CalendarEventLink,
): OutboundCalendarEvent {
  const start = row.scheduledAt
    ? new Date(String(row.scheduledAt))
    : new Date()
  const allDay = Boolean(row.allDay)
  const timezone = isCalendarTimezone(row.timezone) ? row.timezone : null
  const dateZone = timezone ?? 'UTC'
  const durationMinutes = Math.max(1, Number(row.durationMinutes ?? 30))
  const dayEnd = allDay ? allDayEndInstant(calendarInstantToWallTime(start, dateZone).date, dateZone, allDaySpanDays(durationMinutes)) : null
  const end = new Date(dayEnd ? dayEnd.getTime() + 1 : start.getTime() + durationMinutes * 60_000)

  const attendees = (Array.isArray(row.participants) ? row.participants : [])
    .filter((p) => typeof p.email === 'string' && p.email.trim().length > 0)
    .map((p) => ({
      email: String(p.email).trim().toLowerCase(),
      name: typeof p.name === 'string' ? p.name : null,
      status:
        p.rsvpStatus === 'accepted' ||
        p.rsvpStatus === 'declined' ||
        p.rsvpStatus === 'tentative'
          ? (p.rsvpStatus as 'accepted' | 'declined' | 'tentative')
          : ('needs_action' as const),
      self: false,
      resource: false,
      organizer: p.role === 'organizer',
    }))

  return {
    icalUid: link.icalUid ?? null,
    status: row.status === 'canceled' ? 'cancelled' : link.externalStatus === 'tentative' ? 'tentative' : 'confirmed',
    title: row.title ?? null,
    description: row.body ? { format: 'text', value: row.body } : null,
    location: row.location ?? null,
    start: start.toISOString(),
    end: end.toISOString(),
    allDay,
    timezone: allDay ? timezone : row.timezone ?? null,
    recurrence: row.recurrenceRule ? [`RRULE:${row.recurrenceRule.replace(/^RRULE:/i, '')}`] : null,
    organizer: null,
    attendees,
    conference: row.meetingUrl
      ? {
          url: row.meetingUrl,
          provider: row.meetingProvider ?? null,
          details: (row.meetingDetails as OutboundCalendarEvent['conference'] extends infer C
            ? C extends { details: infer D }
              ? D
              : null
            : null) ?? null,
          pending: false,
        }
      : null,
    crmInteractionId: computeIdempotencyKey(link.id, link.insertGeneration),
  }
}

export async function runOutboundSync(
  deps: OutboundRunDeps,
  input: { linkId: string; tenantId: string },
): Promise<OutboundRunOutcome> {
  const nowFn = deps.now ?? (() => new Date())
  const now = nowFn()
  const config = readCalendarSyncConfig()
  const getAdapterFn = deps.getAdapter ?? getCalendarProviderAdapter
  const enqueueWorkFn = deps.enqueueWork ?? enqueueInboundWork
  const enqueueOutboundFn = deps.enqueueOutboundFn ?? enqueueOutbound

  const em = deps.em.fork()
  const link = await em.findOne(
    CalendarEventLink,
    { id: input.linkId, tenantId: input.tenantId, deletedAt: null },
    { populate: ['connection'] },
  )
  if (!link || !link.interactionId) {
    return { action: 'noop' }
  }

  const conn = link.connection
  if (!conn || conn.deletedAt != null || conn.status !== 'active' || !conn.organizationId) {
    return { action: 'noop' }
  }
  if (conn.userId && !(await isCalendarOwnerActive(em, conn.userId, conn.tenantId))) {
    return { action: 'noop' }
  }
  const organizationId = conn.organizationId
  const interactionId = link.interactionId

  // (1) Link not linked/deleting or push disabled -> no-op
  if ((link.state !== 'linked' && link.state !== 'deleting') || !link.pushEnabled) {
    return { action: 'noop' }
  }

  if (deps.integrationStateService) {
    const enabled = await deps.integrationStateService.isEnabled(`channel_${conn.providerKey}`, {
      tenantId: conn.tenantId,
      organizationId,
    })
    if (!enabled) return { action: 'noop' }
  }

  const adapter = getAdapterFn(conn.providerKey)
  if (!adapter) return { action: 'noop' }

  const epochAtStart = String(conn.leaseEpoch)
  const generationAtStart = String(conn.channelGeneration)

  const fence = { kind: 'work' as const, generation: generationAtStart, connectionId: conn.id, tenantId: conn.tenantId }
  const insertGeneration = link.insertGeneration
  const outboundState = link.state
  const requestedAt = link.stateChangedAt.getTime()
  const commit = async (
    write: (trx: EntityManager, persisted: CalendarEventLink) => Promise<void>,
    meetingKeys: string[] = [],
  ) => runHubReadCommittedTx(deps.em.fork(), async trx => {
    await checkHubFence(trx, fence)
    await acquireMeetingLocksOrdered(trx, organizationId, meetingKeys)
    await acquireInteractionLock(trx, interactionId)
    const current = await trx.findOne(CalendarEventLink, {
      id: input.linkId, tenantId: input.tenantId, organizationId, interactionId,
      connection: conn.id, deletedAt: null, insertGeneration,
    }, { refresh: true })
    const restoredDuringDelete = outboundState === 'deleting' && current?.state === 'linked'
    if (!current || (!restoredDuringDelete && (current.state !== outboundState || !current.pushEnabled ||
        current.stateChangedAt.getTime() !== requestedAt))) {
      throw new CalendarFenceLostError('connection_inactive')
    }
    await write(trx, current)
  })

  const row = await deps.applyDeps.interactions.findById({
    interactionId,
    tenantId: conn.tenantId,
    organizationId,
    includeDeleted: true,
  })

  // (1b) Link deleting while interaction is live (undo in progress) -> no-op
  if (link.state === 'deleting' && row && !row.deletedAt) {
    return { action: 'noop' }
  }

  // (3) Interaction soft-deleted while link still linked -> no-op (delete handler owns it)
  if (link.state === 'linked' && row?.deletedAt) {
    return { action: 'noop' }
  }

  // (4) Interaction hard-missing -> detach
  if (!row && link.state === 'linked') {
    await commit(async (trx, persisted) => {
      persisted.state = 'unlinked'
      persisted.unlinkReason = 'sweep'
      persisted.isPrimary = false
      persisted.pushEnabled = false
      persisted.stateChangedAt = now
      await trx.flush()
    })
    return { action: 'detached_missing' }
  }

  if (row && !row.deletedAt && deps.describeInteraction) {
    const described = await deps.describeInteraction({
      interactionId,
      userId: conn.userId,
      tenantId: conn.tenantId,
      organizationId,
    })
    if (!described.visible) return { action: 'noop' }
    if (described.baseKind !== 'meeting' && described.baseKind !== 'event') {
      return { action: 'skipped_non_syncable_kind' }
    }
  }

  let cleanupProviderContext: (() => void) | undefined
  try {
    const channel = await readChannelRow(em, conn.channelId, conn.tenantId)
    const creds = await resolveCalendarProviderCredentials(deps.credentialsService, channel)
    const { ctx: providerCtx, cleanup } = buildProviderContext({
      ...creds,
      accountIdentifier: channel?.externalIdentifier ?? conn.externalCalendarId ?? null,
      externalCalendarId: conn.externalCalendarId,
      timeoutMs: config.adapterCallTimeoutMs,
    })
    cleanupProviderContext = cleanup

    // (2) Delete flow: link deleting & interaction soft-deleted
    if (link.state === 'deleting') {
      const targetExtId = link.externalEventId ?? link.pendingExternalEventId
      const stateChangedAtRead = link.stateChangedAt

      if (targetExtId) {
        if (link.isOrganizer || link.origin === 'crm') {
          try {
            await adapter.deleteEvent(providerCtx, {
              externalId: targetExtId,
              notifyAttendees: link.notifyAttendees,
            })
          } catch (err) {
            if (!(err instanceof CalendarNotFoundError)) throw err
          }
        }
      }

      const replacements: Array<{ connectionId: string; linkId: string }> = []
      await commit(async (trx, persisted) => {
        if (
          persisted.state === 'deleting' &&
          persisted.stateChangedAt.getTime() === stateChangedAtRead.getTime()
        ) {
          persisted.state = 'unlinked'
          persisted.unlinkReason = 'crm_delete'
          persisted.isPrimary = false
          persisted.pendingExternalEventId = null
          persisted.stateChangedAt = nowFn()
        } else {
          // Undo restored colleagues while deletion was in flight. They now
          // need independent provider copies, without a restore marker.
          const colleagues = await trx.find(CalendarEventLink, {
            tenantId: conn.tenantId, organizationId, interactionId, state: 'linked',
            id: { $ne: persisted.id }, deletedAt: null,
          }, { populate: ['connection'] })
          for (const copy of colleagues) {
            copy.isPrimary = false
            copy.placement = 'external'
            copy.interactionId = null
            copy.detachedFromInteractionId = null
            copy.statusAtDetach = null
            copy.contentHash = null
            copy.pendingWriteHash = null
            copy.pendingWriteWasPristine = null
            copy.stateChangedAt = now
            copy.autoPromoteSuppressedAt = now
            copy.autoPromoteSuppressedHashes = [...copy.attendeeEmailHashes]
            copy.replaceRequestedAt = now
            copy.replaceNextAt = now
            copy.replaceAttempts = 0
            copy.replaceFailedAt = null
            if (copy.connection.status !== 'paused' && !copy.connection.deletedAt) {
              replacements.push({ connectionId: copy.connection.id, linkId: copy.id })
            }
          }
          persisted.state = 'unlinked'
          persisted.unlinkReason = 'crm_delete'
          persisted.isPrimary = false
          persisted.pushEnabled = false
          persisted.pendingExternalEventId = null
          persisted.stateChangedAt = nowFn()
        }
        await trx.flush()
      }, link.icalUid ? [link.icalUid] : [])
      for (const replacement of replacements) {
        await deps.applyDeps.queues.enqueueReplace({ ...replacement, tenantId: conn.tenantId, organizationId })
      }
      return { action: 'deleted_provider' }
    }

    if (!row) return { action: 'noop' }

    const advanceWatermark = (current: CalendarEventLink) => {
      const updatedAt = new Date(row.updatedAt)
      if (current.isPrimary && (!current.syncedInteractionUpdatedAt || current.syncedInteractionUpdatedAt < updatedAt)) {
        current.syncedInteractionUpdatedAt = updatedAt
      }
    }

    // (5) Canceled interaction -> cancelEvent on provider
    if (row.status === 'canceled') {
      const statusRow = await em.findOne(CalendarInteractionStatus, {
        tenantId: conn.tenantId,
        organizationId,
        interactionId,
      })

      if (link.externalStatus === 'cancelled' && statusRow?.statusBasis === 'cancelled') {
        // Already cancelled on provider; compare-and-clear status flag
        await commit(async trx => {
          const st = await trx.findOne(CalendarInteractionStatus, {
            tenantId: conn.tenantId,
            organizationId,
            interactionId,
          })
          if (st) {
            st.statusPushPendingAt = null
            st.updatedAt = nowFn()
            await trx.flush()
          }
        })
        return { action: 'noop' }
      }

      if (!link.isOrganizer && link.origin !== 'crm') {
        await commit(async (trx, persisted) => {
          persisted.state = 'unlinked'
          persisted.unlinkReason = 'not_organizer'
          persisted.isPrimary = false
          persisted.stateChangedAt = nowFn()
          await trx.flush()
        })
        return { action: 'noop' }
      }

      const targetExtId = link.externalEventId ?? link.pendingExternalEventId
      if (!targetExtId) {
        // No provider event exists yet -> record cancelled basis directly
        await commit(async (trx, persisted) => {
          persisted.externalStatus = 'cancelled'
          await upsertInteractionStatus(trx, {
            tenantId: conn.tenantId,
            organizationId,
            interactionId,
            statusBasis: 'cancelled',
            basisUserOwned: true,
            observedCanceled: true,
            statusPushPendingAt: null,
          })
        })
        return { action: 'cancelled_provider' }
      }

      const cancelledEvent = await adapter.cancelEvent(providerCtx, {
        externalId: targetExtId,
        notifyAttendees: link.notifyAttendees,
      })

      await commit(async (trx, persisted) => {
        if (cancelledEvent) {
          persisted.externalVersion = cancelledEvent.version
          persisted.contentHash = computeEventContentHash(cancelledEvent)
          advanceWatermark(persisted)
          persisted.externalUpdatedAt = new Date(cancelledEvent.updatedAt)
          persisted.externalStatus = 'cancelled'
          persisted.lastSyncedAt = nowFn()
        }
        await upsertInteractionStatus(trx, {
          tenantId: conn.tenantId,
          organizationId,
          interactionId,
          statusBasis: 'cancelled',
          basisUserOwned: true,
          observedCanceled: true,
          statusPushPendingAt: null,
          ...(cancelledEvent
            ? {
                lastStatusPushUpdatedAt: new Date(cancelledEvent.updatedAt),
                lastStatusPushProviderKey: conn.providerKey,
              }
            : {}),
        })
      })
      return { action: 'cancelled_provider' }
    }

    // (6) Insert when no externalEventId yet
    const outboundPayload = buildOutboundPayload(row, link)
    const alreadyPending = link.conferencePending
    const requestConference = link.conferenceRequested && Boolean(adapter.capabilities.conference) &&
      !row.meetingUrl && !alreadyPending
    const pollConference = async (externalId: string) => {
      await enqueueWorkFn({
        kind: 'confirm', conferencePoll: true, connectionId: conn.id, tenantId: conn.tenantId,
        linkId: link.id, externalId, attempt: 1,
      }, { delayMs: calculateBackoffDelayMs(1) })
    }
    if (!link.externalEventId) {
      const idempotencyKey = computeIdempotencyKey(link.id, link.insertGeneration)
      const predictedExternalId = adapter.predictExternalId?.(idempotencyKey) ?? null

      // Store pendingExternalEventId BEFORE provider call so inbound can ADOPT
      if (predictedExternalId) {
        await commit(async (trx, persisted) => {
          if (!persisted.externalEventId) {
            persisted.pendingExternalEventId = predictedExternalId
            await trx.flush()
          }
        })
      }

      const created = await adapter.insertEvent(providerCtx, {
        event: outboundPayload,
        idempotencyKey,
        requestConference,
        notifyAttendees: link.notifyAttendees,
      })

      if (created.status === 'cancelled') throw new Error('[internal] Calendar provider returned a cancelled event for a live interaction')

      let mergeDuplicateId: string | null = null
      const providerUid = created.icalUid?.trim() || link.icalUid || null

      await commit(async (trx, persisted) => {
        if (!persisted.externalEventId) {
          persisted.externalEventId = created.externalId
          persisted.externalIdentityAt = nowFn()
        }
        persisted.pendingExternalEventId = null
        persisted.externalVersion = created.version
        persisted.contentHash = computeEventContentHash(created)
        persisted.attendeeEmailHashes = buildAttendeeHashes(created.attendees)
        advanceWatermark(persisted)
        persisted.externalUpdatedAt = new Date(created.updatedAt)
        persisted.externalStatus = created.status
        persisted.htmlLink = sanitizeExternalHttpUrl(created.htmlLink ?? persisted.htmlLink)
        persisted.conferencePending = Boolean(created.conference?.pending)
        persisted.lastSyncedAt = nowFn()
        persisted.lastError = null

        if (providerUid && providerUid !== persisted.icalUid) {
          const colliding = await trx.findOne(CalendarEventLink, {
            tenantId: conn.tenantId,
            organizationId,
            icalUid: providerUid,
            instanceKey: persisted.instanceKey,
            placement: 'interaction',
            isPrimary: true,
            deletedAt: null,
            id: { $ne: persisted.id },
          })
          if (colliding?.interactionId && colliding.interactionId !== interactionId) {
            mergeDuplicateId = colliding.interactionId
          } else {
            persisted.icalUid = providerUid
          }
        }
        await trx.flush()
      }, [link.icalUid ?? '', providerUid ?? ''].filter(Boolean))

      if (mergeDuplicateId && providerUid) {
        await mergeUidCollision(deps.demotionDeps, {
          tenantId: conn.tenantId,
          organizationId,
          survivingInteractionId: interactionId,
          duplicateInteractionId: mergeDuplicateId,
          survivingPrimaryLinkId: link.id,
          providerIcalUid: providerUid,
        })
      }

      if (created.conference?.pending) await pollConference(created.externalId)

      // Write back conference link/details to CRM interaction if created
      if (created.conference?.url && created.conference.url !== row.meetingUrl) {
        const conference = sanitizeConferenceData(created)
        await executeInteractionUpdateWithWatermark(deps.applyDeps, {
          connection: conn, interactionId, expectedRow: row, fence,
          updatePatch: current => current.meetingUrl === row.meetingUrl ? {
            meetingUrl: conference.meetingUrl,
            meetingProvider: conference.meetingProvider,
            meetingDetails: conference.meetingDetails,
          } : null,
        })
      }

      return { action: 'inserted_provider' }
    }

    // (7) Patch existing provider event with optimistic concurrency (expectedVersion)
    try {
      const patched = await adapter.patchEvent(providerCtx, {
        externalId: link.externalEventId,
        expectedVersion: link.externalVersion ?? '',
        event: outboundPayload,
        requestConference,
        notifyAttendees: link.notifyAttendees,
      })
      if (patched.status === 'cancelled') throw new Error('[internal] Calendar provider returned a cancelled event for a live interaction')
      if (requestConference && !patched.conference?.url && !patched.conference?.pending) {
        throw new Error('[internal] Calendar provider did not accept the requested conference')
      }

      await commit(async (trx, persisted) => {
        persisted.externalVersion = patched.version
        persisted.contentHash = computeEventContentHash(patched)
        persisted.attendeeEmailHashes = buildAttendeeHashes(patched.attendees)
        advanceWatermark(persisted)
        persisted.externalUpdatedAt = new Date(patched.updatedAt)
        persisted.externalStatus = patched.status
        persisted.htmlLink = sanitizeExternalHttpUrl(patched.htmlLink ?? persisted.htmlLink)
        if (patched.conference || !alreadyPending) persisted.conferencePending = Boolean(patched.conference?.pending)
        persisted.lastSyncedAt = nowFn()
        persisted.lastError = null
        await trx.flush()
        await upsertInteractionStatus(trx, {
          tenantId: conn.tenantId,
          organizationId,
          interactionId,
          statusBasis: 'live',
          statusPushPendingAt: null,
          lastStatusPushUpdatedAt: new Date(patched.updatedAt),
          lastStatusPushProviderKey: conn.providerKey,
        })
      })

      if (patched.conference?.pending && !alreadyPending) await pollConference(patched.externalId)
      if (patched.conference?.url && patched.conference.url !== row.meetingUrl) {
        const conference = sanitizeConferenceData(patched)
        await executeInteractionUpdateWithWatermark(deps.applyDeps, {
          connection: conn, interactionId, expectedRow: row, fence,
          updatePatch: current => current.meetingUrl === row.meetingUrl ? {
            meetingUrl: conference.meetingUrl,
            meetingProvider: conference.meetingProvider,
            meetingDetails: conference.meetingDetails,
          } : null,
        })
      }

      return { action: 'patched_provider' }
    } catch (err) {
      if (err instanceof CalendarVersionConflictError) {
        // Re-fetch from provider and re-apply inbound conflict rule
        const latest = await adapter.getEvent(providerCtx, link.externalEventId)
        if (latest) {
          await applyNormalizedEvent(deps.applyDeps, {
            connection: conn,
            rawEvent: latest, fence,
            runMode: 'incremental',
          })
        }
        return { action: 'conflict_reapplied' }
      }
      if (err instanceof CalendarNotFoundError) {
        await enqueueWorkFn({
          kind: 'confirm',
          connectionId: conn.id,
          tenantId: conn.tenantId,
          linkId: link.id,
          attempt: 1,
        })
        return { action: 'noop' }
      }
      throw err
    }
  } catch (err) {
    if (err instanceof CalendarFenceLostError) return { action: 'noop' }
    if (err instanceof CalendarRateLimitError) {
      const delayMs = Math.max(5_000, err.retryAfter !== undefined ? err.retryAfter * 1000 : 60_000)
      await enqueueOutboundFn(
        {
          linkId: link.id,
          connectionId: conn.id,
          tenantId: conn.tenantId,
          organizationId,
          interactionId,
          reason: 'rate_limit_retry',
        },
        { delayMs },
      )
      return { action: 'rate_limited' }
    }

    if (err instanceof CalendarAuthError) {
      const transition = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
        const persistedConn = await trx.findOne(
          CalendarConnection,
          {
            id: conn.id,
            tenantId: conn.tenantId,
            status: 'active',
            leaseEpoch: epochAtStart,
            deletedAt: null,
          },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
        )
        if (!persistedConn) return
        const ch = await readChannelForUpdate(trx, persistedConn.channelId, conn.tenantId)
        if (ch && String(ch.lifecycleGeneration) !== generationAtStart) return
        persistedConn.status = 'requires_reauth'
        persistedConn.lastError = 'requires_reauth'
        persistedConn.statusChangedAt = nowFn()
        persistedConn.leaseEpoch = String(BigInt(persistedConn.leaseEpoch || '0') + 1n)
        await trx.flush()
        return markBackingChannelRequiresReauth(trx, {
          channelId: persistedConn.channelId,
          tenantId: persistedConn.tenantId,
          organizationId: persistedConn.organizationId ?? null,
          reason: err.message || 'Calendar access revoked',
        })
      })
      await transition?.emitAfterCommit()
      return { action: 'requires_reauth' }
    }

    logger.error('Outbound calendar sync failed', { linkId: link.id, err })
    getTelemetryRuntime()?.reportError(err, { module: 'calendar_sync', code: 'calendar_sync.outbound.failed' })
    if (link.state === 'linked') {
      try {
        await commit(async (trx, current) => {
          if (current.stateChangedAt.getTime() !== link.stateChangedAt.getTime() ||
              current.lastSyncedAt?.getTime() !== link.lastSyncedAt?.getTime() ||
              current.lastError === 'privacy_changed_kept') return
          current.lastError = isCalendarProviderUnavailableError(err) ? 'outbound_provider_unavailable' : 'outbound_sync_failed'
          await trx.flush()
        })
      } catch (writeError) {
        logger.warn('Failed to record outbound calendar sync error', { linkId: link.id, err: writeError })
        getTelemetryRuntime()?.reportError(writeError, {
          module: 'calendar_sync',
          code: 'calendar_sync.outbound.error_write_failed',
        })
      }
    }
    throw err
  } finally {
    cleanupProviderContext?.()
  }
}
