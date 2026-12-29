import { commandOrganizationId } from '../lib/organization'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
} from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards, enforceRecordGoneIsConflict } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarInteractionStatus,
} from '../data/entities'
import {
  calendarEventLinkUpdateSchema,
  type CalendarEventLinkUpdateInput,
} from '../data/validators'
import { computeCrmIcalUid } from '../lib/content-hash'
import { upsertInteractionStatus } from '../lib/interaction-status'
import { runHubReadCommittedTx } from '../lib/lifecycle'
import { acquireInteractionLock } from '../lib/meeting-locks'
import { getCalendarProviderAdapter } from '../lib/provider/registry'
import { enqueueOutbound } from '../lib/queues'

type EventLinkSnapshot = {
  id: string
  interactionId: string
  connectionId: string
  tenantId: string
  organizationId: string
  previousUnlinkReason?: 'crm_delete' | 'provider_delete_abandoned'
  pushEnabled: boolean
  conferenceRequested: boolean
  notifyAttendees: boolean
}

type EventLinkUndoPayload = {
  before?: EventLinkSnapshot | null
  after?: EventLinkSnapshot
}

export type EventLinkUpdateCommandInput = CalendarEventLinkUpdateInput & {
  interactionId: string
}

function normalizeUserId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

async function createEventLinkReplayForbiddenError() {
  const fallback = 'Forbidden'
  let message = fallback
  try {
    const { translate } = await resolveTranslations()
    message = translate('api.errors.forbidden', fallback)
  } catch (error) {
    reportTelemetryError(error, {
      module: 'calendar_sync',
      code: 'calendar_sync.event_link_replay_error_translation_failed',
    })
    message = fallback
  }
  return forbidden(message)
}

function asEventLinkSnapshot(value: unknown): Partial<EventLinkSnapshot> | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Partial<EventLinkSnapshot>
  if (typeof candidate.id !== 'string' && typeof candidate.connectionId !== 'string') return null
  return candidate
}

async function authorizeEventLinkReplay({
  operation,
  input,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<EventLinkUpdateCommandInput>): Promise<void> {
  const actorUserId = ctx.auth?.isApiKey ? null : normalizeUserId(ctx.auth?.sub)
  const actorTenantId = normalizeUserId(ctx.auth?.tenantId)
  if (!actorUserId || !actorTenantId) {
    throw await createEventLinkReplayForbiddenError()
  }
  const logTenantId = normalizeUserId(logEntry.tenantId)
  if (logTenantId && logTenantId !== actorTenantId) {
    throw await createEventLinkReplayForbiddenError()
  }

  const ownerIds = new Set<string>()
  const logActorId = normalizeUserId(logEntry.actorUserId)
  if (logActorId) ownerIds.add(logActorId)

  const payload = extractUndoPayload<EventLinkUndoPayload>(logEntry)
  const before = asEventLinkSnapshot(payload?.before ?? logEntry.snapshotBefore)
  const after = asEventLinkSnapshot(payload?.after ?? logEntry.snapshotAfter)

  const connectionIds = new Set<string>()
  for (const snapshot of [before, after]) {
    if (!snapshot) continue
    const snapshotTenantId = normalizeUserId(snapshot.tenantId)
    if (snapshotTenantId && snapshotTenantId !== actorTenantId) {
      throw await createEventLinkReplayForbiddenError()
    }
    if (typeof snapshot.connectionId === 'string' && snapshot.connectionId.trim().length > 0) {
      connectionIds.add(snapshot.connectionId.trim())
    }
  }

  if (operation === 'redo' && input && typeof input === 'object') {
    const raw = input as Partial<EventLinkUpdateCommandInput>
    if (typeof raw.connectionId === 'string' && raw.connectionId.trim().length > 0) {
      connectionIds.add(raw.connectionId.trim())
    }
  }

  for (const ownerId of ownerIds) {
    if (ownerId !== actorUserId) {
      throw await createEventLinkReplayForbiddenError()
    }
  }

  const tenantId = after?.tenantId ?? before?.tenantId ?? logEntry.tenantId ?? ctx.auth!.tenantId!
  const organizationId = after?.organizationId ?? before?.organizationId ?? logEntry.organizationId ?? null
  const linkId = after?.id ?? before?.id ?? (typeof logEntry.resourceId === 'string' ? logEntry.resourceId : null)

  // Isolated read context when authorizeReplay runs outside an ambient transaction.
  const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()

  const verifiedConnectionIds = new Set<string>()
  if (linkId) {
    const liveLink = await em.findOne(
      CalendarEventLink,
      { id: linkId, tenantId, ...(organizationId !== null ? { organizationId } : {}) },
      { populate: ['connection'] },
    )
    if (liveLink?.connection) {
      if (liveLink.connection.userId !== undefined) {
        const linkOwnerId = normalizeUserId(liveLink.connection.userId)
        if (!linkOwnerId || linkOwnerId !== actorUserId) {
          throw await createEventLinkReplayForbiddenError()
        }
        ownerIds.add(linkOwnerId)
        if (liveLink.connection.id) verifiedConnectionIds.add(liveLink.connection.id)
      } else if (liveLink.connection.id) {
        connectionIds.add(liveLink.connection.id)
      }
    }
  }

  const unverifiedConnectionIds = Array.from(connectionIds).filter((id) => !verifiedConnectionIds.has(id))
  if (unverifiedConnectionIds.length > 0) {
    const connections = await em.find(CalendarConnection, {
      id: { $in: unverifiedConnectionIds },
      tenantId,
      ...(organizationId !== null ? { organizationId } : {}),
    })
    for (const conn of connections) {
      const connOwnerId = normalizeUserId(conn.userId)
      if (!connOwnerId || connOwnerId !== actorUserId) {
        throw await createEventLinkReplayForbiddenError()
      }
      ownerIds.add(connOwnerId)
    }
  }

  if (ownerIds.size === 0) {
    throw await createEventLinkReplayForbiddenError()
  }
}

const updateEventLinkCommand: CommandHandler<
  EventLinkUpdateCommandInput,
  {
    id: string
    connectionId: string
    pushEnabled: boolean
    conferenceRequested: boolean
    notifyAttendees: boolean
    updatedAt: string
    queuedOutbound: boolean
  }
> = {
  id: 'calendar_sync.event_link.update',
  async prepare(rawInput, ctx) {
    const tenantId = ctx.auth?.tenantId
    const organizationId = commandOrganizationId(ctx)
    if (!tenantId || !organizationId || !rawInput.interactionId) return {}
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const existing = await em.findOne(
      CalendarEventLink,
      {
        tenantId,
        organizationId,
        interactionId: rawInput.interactionId,
        connection: rawInput.connectionId,
        $or: [
          { isPrimary: true },
          { state: 'unlinked', unlinkReason: { $in: ['crm_delete', 'provider_delete_abandoned'] } },
        ],
        deletedAt: null,
      },
      { populate: ['connection'] },
    )
    return {
      before: existing
        ? {
            id: existing.id,
            ...(existing.state === 'unlinked' ? { previousUnlinkReason: existing.unlinkReason } : {}),
            interactionId: rawInput.interactionId,
            connectionId: existing.connection.id,
            tenantId,
            organizationId,
            pushEnabled: existing.pushEnabled,
            conferenceRequested: existing.conferenceRequested,
            notifyAttendees: existing.notifyAttendees,
          }
        : null,
    }
  },
  async execute(rawInput, ctx) {
    const parsed = calendarEventLinkUpdateSchema.parse(rawInput)
    const interactionId = rawInput.interactionId
    const tenantId = ctx.auth?.tenantId
    const organizationId = commandOrganizationId(ctx)
    const userId = ctx.auth?.sub
    if (!tenantId || !organizationId || !userId || !interactionId) {
      throw badRequest((await resolveTranslations()).t('calendar_sync.errors.organizationRequired'))
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()

    const outcome = await runHubReadCommittedTx(em, async (trx) => {
      await acquireInteractionLock(trx, interactionId)

      const connection = await trx.findOne(
        CalendarConnection,
        {
          id: parsed.connectionId,
          tenantId,
          organizationId,
          userId,
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_READ },
      )
      if (!connection) {
        throw new CrudHttpError(409, {
          error: (await resolveTranslations()).t('calendar_sync.errors.connectionNotFound'),
          code: 'not_connected',
        })
      }
      if (parsed.pushEnabled && connection.status !== 'active') {
        throw new CrudHttpError(409, {
          error: (await resolveTranslations()).t('calendar_sync.errors.inactive'),
          code: 'connection_inactive',
        })
      }

      const adapter = getCalendarProviderAdapter(connection.providerKey)
      if (parsed.conferenceRequested && adapter && !adapter.capabilities.conference) {
        throw new CrudHttpError(409, {
          error: (await resolveTranslations()).t('calendar_sync.errors.noVideo'),
          code: 'conference_unsupported',
        })
      }

      const links = await trx.find(
        CalendarEventLink,
        {
          tenantId,
          organizationId,
          interactionId,
          deletedAt: null,
        },
        { populate: ['connection'] },
      )

      const livePrimary = links.find((l) => l.isPrimary && l.state !== 'unlinked') ?? null
      const ownAbandonedOrDeleted =
        links.find(
          (l) =>
            l.connection.id === connection.id &&
            l.state === 'unlinked' &&
            (l.unlinkReason === 'crm_delete' || l.unlinkReason === 'provider_delete_abandoned'),
        ) ?? null

      if (livePrimary) {
        if (livePrimary.connection.id !== connection.id) {
          throw new CrudHttpError(409, {
            error: (await resolveTranslations()).t('calendar_sync.errors.primaryOnly'),
            code: 'not_primary',
          })
        }
        if (livePrimary.origin !== 'crm' && !livePrimary.isOrganizer) {
          throw new CrudHttpError(409, {
            error: (await resolveTranslations()).t('calendar_sync.errors.organizerOnly'),
            code: 'not_organizer',
          })
        }

        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'calendar_sync.event_link',
          resourceId: interactionId,
          current: livePrimary.intentUpdatedAt,
          request: ctx.request ?? null,
        })

        const intentChanged =
          livePrimary.pushEnabled !== parsed.pushEnabled ||
          (parsed.conferenceRequested !== undefined &&
            livePrimary.conferenceRequested !== parsed.conferenceRequested) ||
          (parsed.notifyAttendees !== undefined &&
            livePrimary.notifyAttendees !== parsed.notifyAttendees)

        livePrimary.pushEnabled = parsed.pushEnabled
        if (parsed.conferenceRequested !== undefined) {
          livePrimary.conferenceRequested = parsed.conferenceRequested
        }
        if (parsed.notifyAttendees !== undefined) {
          livePrimary.notifyAttendees = parsed.notifyAttendees
        }
        livePrimary.intentUpdatedAt = now

        if (!parsed.pushEnabled) {
          const statusRow = await trx.findOne(CalendarInteractionStatus, {
            tenantId,
            organizationId,
            interactionId,
          })
          if (statusRow) {
            statusRow.statusPushPendingAt = null
            statusRow.updatedAt = now
          }
        }

        await trx.flush()
        return {
          id: livePrimary.id,
          connectionId: connection.id,
          pushEnabled: livePrimary.pushEnabled,
          conferenceRequested: livePrimary.conferenceRequested,
          notifyAttendees: livePrimary.notifyAttendees,
          updatedAt: livePrimary.intentUpdatedAt.toISOString(),
          shouldEnqueue: intentChanged && livePrimary.pushEnabled,
        }
      }

      // Re-enabling after crm_delete or provider_delete_abandoned
      if (ownAbandonedOrDeleted && parsed.pushEnabled) {
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'calendar_sync.event_link',
          resourceId: interactionId,
          current: ownAbandonedOrDeleted.intentUpdatedAt,
          request: ctx.request ?? null,
        })

        if (ownAbandonedOrDeleted.unlinkReason === 'crm_delete') {
          ownAbandonedOrDeleted.insertGeneration += 1
          ownAbandonedOrDeleted.externalEventId = null
          ownAbandonedOrDeleted.externalSeriesId = null
          ownAbandonedOrDeleted.externalVersion = null
          ownAbandonedOrDeleted.externalUpdatedAt = null
          ownAbandonedOrDeleted.contentHash = null
          ownAbandonedOrDeleted.externalStatus = null
          ownAbandonedOrDeleted.conferencePending = false
          ownAbandonedOrDeleted.htmlLink = null
          ownAbandonedOrDeleted.unlinkReason = null
          ownAbandonedOrDeleted.pendingExternalEventId = null
          ownAbandonedOrDeleted.cancelledKeptSince = null
          ownAbandonedOrDeleted.icalUid = computeCrmIcalUid(
            ownAbandonedOrDeleted.id,
            ownAbandonedOrDeleted.insertGeneration,
          )
          await upsertInteractionStatus(trx, {
            tenantId,
            organizationId,
            interactionId,
            statusBasis: 'live',
            basisUserOwned: false,
            observedCanceled: false,
            statusPushPendingAt: null,
          })
        } else {
          // provider_delete_abandoned: keep identity and re-link
          ownAbandonedOrDeleted.unlinkReason = null
        }

        ownAbandonedOrDeleted.state = 'linked'
        ownAbandonedOrDeleted.isPrimary = true
        ownAbandonedOrDeleted.pushEnabled = true
        ownAbandonedOrDeleted.conferenceRequested =
          parsed.conferenceRequested ?? ownAbandonedOrDeleted.conferenceRequested
        ownAbandonedOrDeleted.notifyAttendees =
          parsed.notifyAttendees ?? ownAbandonedOrDeleted.notifyAttendees
        ownAbandonedOrDeleted.intentUpdatedAt = now
        ownAbandonedOrDeleted.stateChangedAt = now
        await trx.flush()

        return {
          id: ownAbandonedOrDeleted.id,
          connectionId: connection.id,
          pushEnabled: true,
          conferenceRequested: ownAbandonedOrDeleted.conferenceRequested,
          notifyAttendees: ownAbandonedOrDeleted.notifyAttendees,
          updatedAt: ownAbandonedOrDeleted.intentUpdatedAt.toISOString(),
          shouldEnqueue: true,
        }
      }

      enforceRecordGoneIsConflict({
        resourceKind: 'calendar_sync.event_link',
        resourceId: interactionId,
        request: ctx.request,
      })
      if (!parsed.pushEnabled) {
        throw notFound((await resolveTranslations()).t('calendar_sync.errors.noLink'))
      }

      // Create new CRM-origin primary link
      const link = trx.create(CalendarEventLink, {
        tenantId,
        organizationId,
        connection: trx.getReference(CalendarConnection, connection.id),
        providerKey: connection.providerKey,
        placement: 'interaction',
        isPrimary: true,
        interactionId,
        instanceKey: '',
        origin: 'crm',
        state: 'linked',
        stateChangedAt: now,
        isOrganizer: true,
        isPrivate: false,
        pushEnabled: true,
        conferenceRequested: parsed.conferenceRequested ?? false,
        notifyAttendees: parsed.notifyAttendees ?? connection.notifyAttendeesDefault,
        intentUpdatedAt: now,
      })
      trx.persist(link)
      await trx.flush()

      const idempotencyKey = `${link.id}:${link.insertGeneration}`
      link.icalUid =
        adapter?.predictIcalUid?.(idempotencyKey) ??
        computeCrmIcalUid(link.id, link.insertGeneration)
      await trx.flush()

      return {
        id: link.id,
        connectionId: connection.id,
        pushEnabled: link.pushEnabled,
        conferenceRequested: link.conferenceRequested,
        notifyAttendees: link.notifyAttendees,
        updatedAt: link.intentUpdatedAt.toISOString(),
        shouldEnqueue: true,
      }
    })

    if (outcome.shouldEnqueue) {
      await enqueueOutbound({
        linkId: outcome.id,
        connectionId: outcome.connectionId,
        tenantId,
        organizationId,
        interactionId,
        reason: 'intent_updated',
      })
    }

    return {
      id: outcome.id,
      connectionId: outcome.connectionId,
      pushEnabled: outcome.pushEnabled,
      conferenceRequested: outcome.conferenceRequested,
      notifyAttendees: outcome.notifyAttendees,
      updatedAt: outcome.updatedAt,
      queuedOutbound: outcome.shouldEnqueue,
    }
  },
  buildLog: async ({ result, snapshots, input, ctx }) => {
    const { translate } = await resolveTranslations()
    const tenantId = ctx.auth?.tenantId ?? ''
    const organizationId = commandOrganizationId(ctx)
    return {
      actionLabel: translate(
        'calendar_sync.audit.event_link.update',
        'Update calendar sync link settings',
      ),
      resourceKind: 'calendar_sync.event_link',
      resourceId: result.id,
      tenantId,
      organizationId,
      snapshotBefore: snapshots?.before ?? null,
      snapshotAfter: result,
      payload: {
        undo: {
          before: (snapshots?.before as EventLinkSnapshot | null) ?? null,
          after: {
            id: result.id,
            interactionId: input.interactionId,
            connectionId: result.connectionId,
            tenantId,
            organizationId,
            pushEnabled: result.pushEnabled,
            conferenceRequested: result.conferenceRequested,
            notifyAttendees: result.notifyAttendees,
          },
        } satisfies EventLinkUndoPayload,
      },
    }
  },
  authorizeReplay: authorizeEventLinkReplay,
  async undo({ logEntry, ctx }) {
    const payload = extractUndoPayload<EventLinkUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    if (ctx.auth?.tenantId !== after.tenantId || commandOrganizationId(ctx) !== after.organizationId) {
      throw notFound((await resolveTranslations()).t('calendar_sync.errors.noLink'))
    }
    const before = payload?.before ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()

    await runHubReadCommittedTx(em, async (trx) => {
      await acquireInteractionLock(trx, after.interactionId)
      const link = await trx.findOne(CalendarEventLink, {
        id: after.id, tenantId: after.tenantId, organizationId: after.organizationId,
        connection: after.connectionId, interactionId: after.interactionId, deletedAt: null,
      })
      if (!link) return
      if (before?.id === link.id) {
        if (before.previousUnlinkReason) {
          link.state = 'unlinked'
          link.stateChangedAt = now
          link.isPrimary = false
          link.unlinkReason = before.previousUnlinkReason
        }
        link.pushEnabled = before.pushEnabled
        link.conferenceRequested = before.conferenceRequested
        link.notifyAttendees = before.notifyAttendees
      } else {
        link.pushEnabled = false
        link.isPrimary = false
        link.state = 'unlinked'
        link.stateChangedAt = now
        link.unlinkReason = 'crm_delete'
      }
      if (!link.pushEnabled || link.state === 'unlinked') {
        const status = await trx.findOne(CalendarInteractionStatus, {
          interactionId: after.interactionId, tenantId: after.tenantId, organizationId: after.organizationId,
        })
        if (status) status.statusPushPendingAt = null
      }
      link.intentUpdatedAt = now
      await trx.flush()
    })

    if (before?.id === after.id && before.pushEnabled && !before.previousUnlinkReason) {
      await enqueueOutbound({
        linkId: after.id,
        connectionId: after.connectionId,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        interactionId: after.interactionId,
        reason: 'undo',
      })
    }
  },
}

registerCommand(updateEventLinkCommand)

export default updateEventLinkCommand
