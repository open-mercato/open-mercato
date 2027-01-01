import { findExternalEventsForLink } from './external-event-reads'
import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
} from '../data/entities'
import { resolveCustomerLinks, resolvePersonLinks } from './person-links'
import { executeInteractionUpdateWithWatermark, type ApplyEventDeps } from './apply-normalized-event'
import { computeSyncedFieldsHash } from './content-hash'
import {
  addSiblingParticipants,
  mergePersonLinks,
  selectBestPrimaryCandidate,
  swapPrimaryTwoPhase,
  upsertInteractionStatus,
} from './interaction-status'
import { runHubReadCommittedTx } from './lifecycle'
import {
  CalendarHubConflictError,
  acquireInteractionLock,
  acquireMeetingLock,
  assertReadCommitted,
} from './meeting-locks'

export type PromoteExternalEventInput = {
  tenantId: string
  organizationId: string
  externalEvent: CalendarExternalEvent
  link: CalendarEventLink
  connection: CalendarConnection
  personIds: string[]
  trigger: 'match' | 'person_created' | 'manual' | 'link_existing'
  actorUserId?: string | null
}

export type PromoteExternalEventResult = {
  interactionId: string
  created: boolean
  primaryLinkId: string
  addedPersonIds?: string[]
  attachedLinkId?: string
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; cause?: { code?: unknown } }
  return e.code === '23505' || e.cause?.code === '23505'
}

function isAutomaticTrigger(trigger: PromoteExternalEventInput['trigger']): boolean {
  return trigger === 'match' || trigger === 'person_created'
}

function isConnectionAutoPromotable(conn: CalendarConnection | null): conn is CalendarConnection {
  return Boolean(
    conn &&
      conn.deletedAt == null &&
      conn.status === 'active' &&
      conn.shareEventDetails === true,
  )
}

async function loadLockedConnection(
  trx: EntityManager,
  scope: { connectionId: string; tenantId: string; organizationId: string },
): Promise<CalendarConnection | null> {
  return trx.findOne(
    CalendarConnection,
    {
      id: scope.connectionId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    },
    { lockMode: LockMode.PESSIMISTIC_READ, refresh: true },
  )
}

class AutoPromoteBlockedError extends Error {
  constructor(message = '[internal] Auto-promotion blocked because sharing was disabled or event became private/inactive') {
    super(message)
    this.name = 'AutoPromoteBlockedError'
  }
}

function isHiddenOrPrivate(input: Pick<PromoteExternalEventInput, 'connection' | 'externalEvent' | 'link'>): boolean {
  return (
    input.connection.shareEventDetails !== true ||
    input.externalEvent.isPrivate ||
    input.link.isPrivate
  )
}

async function createDetailsHiddenError(): Promise<CrudHttpError> {
  return new CrudHttpError(403, {
    error: (await resolveTranslations()).t('calendar_sync.errors.eventHidden'),
    code: 'details_hidden',
  })
}

export async function promoteExternalEvent(
  deps: ApplyEventDeps,
  input: PromoteExternalEventInput,
): Promise<PromoteExternalEventResult> {
  if (isHiddenOrPrivate(input)) {
    if (isAutomaticTrigger(input.trigger)) {
      throw new Error('[internal] Cannot auto-promote hidden or private calendar event')
    }
    if (input.actorUserId !== input.connection.userId) {
      throw await createDetailsHiddenError()
    }
  }
  const resolve = input.trigger === 'link_existing' ? resolveCustomerLinks : resolvePersonLinks
  const people = await resolve(deps.interactions, input.tenantId, input.organizationId, input.personIds)
  const result = await promoteWithPeople(deps, input, people)
  if (!result) {
    throw new Error('[internal] Cannot auto-promote hidden or private calendar event')
  }
  return result
}

export async function promoteMatchedExternalEvent(
  deps: ApplyEventDeps,
  input: PromoteExternalEventInput,
) {
  if (isAutomaticTrigger(input.trigger)) {
    if (isHiddenOrPrivate(input) || !isConnectionAutoPromotable(input.connection)) {
      return
    }
  } else if (isHiddenOrPrivate(input) && input.actorUserId !== input.connection.userId) {
    throw await createDetailsHiddenError()
  }
  const people = await resolvePersonLinks(deps.interactions, input.tenantId, input.organizationId, input.personIds, 'skipMissing')
  if (people.length === 0) return
  await promoteWithPeople(deps, input, people)
}

async function promoteWithPeople(
  deps: ApplyEventDeps,
  input: PromoteExternalEventInput,
  people: Awaited<ReturnType<typeof resolveCustomerLinks>>,
): Promise<PromoteExternalEventResult | null> {
  const now = (deps.now ?? (() => new Date()))()
  const { tenantId, organizationId, externalEvent, link, connection, trigger } = input
  const icalUid = link.icalUid ?? `provider:${connection.providerKey}:${connection.id}:${link.externalEventId ?? link.id}`
  const instanceKey = link.instanceKey ?? ''
  const personIds = people.map(person => person.id)
  const reservedInteractionId = randomUUID()

  // (a) Reserve primary link in one short transaction
  let winnerInteractionId: string | null = null
  let reserved = false
  let blockedAutoPromote = false
  let priorSuppression: {
    autoPromoteSuppressedAt: Date | null
    autoPromoteSuppressedHashes: string[] | null
    detachedFromInteractionId: string | null
    statusAtDetach: CalendarEventLink['statusAtDetach']
  } | null = null

  try {
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      // Lock connection row (FOR SHARE) before meeting lock to match global lock order
      // (CalendarConnection -> meeting -> interaction) and serialize with commands/connection.ts (FOR UPDATE).
      const liveConn = await loadLockedConnection(trx, {
        connectionId: connection.id,
        tenantId,
        organizationId,
      })
      await acquireMeetingLock(trx, organizationId, icalUid)

      const persisted = await trx.findOne(
        CalendarEventLink,
        { id: link.id, tenantId, organizationId, deletedAt: null },
        { populate: ['connection'], refresh: true },
      )
      const liveExt = persisted
        ? await trx.findOne(
            CalendarExternalEvent,
            { tenantId, organizationId, link: persisted.id, deletedAt: null },
            { refresh: true },
          )
        : null
      const hiddenOrPrivate =
        !liveConn ||
        liveConn.shareEventDetails !== true ||
        Boolean(persisted?.isPrivate) ||
        Boolean(liveExt?.isPrivate)
      if (
        isAutomaticTrigger(trigger) &&
        (!persisted || !isConnectionAutoPromotable(liveConn) || hiddenOrPrivate)
      ) {
        blockedAutoPromote = true
        return
      }
      if (
        !isAutomaticTrigger(trigger) &&
        persisted &&
        hiddenOrPrivate &&
        input.actorUserId !== (liveConn?.userId ?? persisted.connection.userId)
      ) {
        throw await createDetailsHiddenError()
      }

      const existingPrimary = await trx.findOne(CalendarEventLink, {
        tenantId,
        organizationId,
        icalUid,
        instanceKey,
        placement: 'interaction',
        isPrimary: true,
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting', 'demoting'] },
      })
      if (existingPrimary?.interactionId) {
        winnerInteractionId = existingPrimary.interactionId
        return
      }

      if (!persisted || persisted.placement !== 'external' || persisted.state !== 'linked' ||
          persisted.tenantId !== tenantId || persisted.organizationId !== organizationId ||
          persisted.connection.id !== connection.id) return
      priorSuppression = {
        autoPromoteSuppressedAt: persisted.autoPromoteSuppressedAt ?? null,
        autoPromoteSuppressedHashes: persisted.autoPromoteSuppressedHashes ? [...persisted.autoPromoteSuppressedHashes] : null,
        detachedFromInteractionId: persisted.detachedFromInteractionId ?? null,
        statusAtDetach: persisted.statusAtDetach ?? null,
      }
      persisted.placement = 'interaction'
      persisted.isPrimary = true
      persisted.interactionId = reservedInteractionId
      persisted.state = 'promoting'
      persisted.stateChangedAt = now
      persisted.autoPromoteSuppressedAt = null
      persisted.autoPromoteSuppressedHashes = null
      persisted.detachedFromInteractionId = null
      persisted.statusAtDetach = null
      await trx.flush()
      reserved = true
    })
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      reserved = false
    } else {
      throw err
    }
  }

  if (blockedAutoPromote) {
    return null
  }

  // If another promotion won the race, attach to winner and union requested personIds
  if (!reserved) {
    if (!winnerInteractionId) {
      const winner = await deps.em.fork().findOne(CalendarEventLink, {
        tenantId,
        organizationId,
        icalUid,
        instanceKey,
        placement: 'interaction',
        isPrimary: true,
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting', 'demoting'] },
      })
      winnerInteractionId = winner?.interactionId ?? null
    }
    if (!winnerInteractionId) {
      throw new Error('Could not reserve or locate promoted interaction')
    }

    let addedPersonIds: string[] = []
    let attachedLinkId: string | undefined
    const winnerRow = await deps.interactions.findById({
      interactionId: winnerInteractionId,
      tenantId,
      organizationId,
    })
    if (!winnerRow || winnerRow.deletedAt) throw new Error('[internal] Calendar promotion still in progress')
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      const liveConn = await loadLockedConnection(trx, {
        connectionId: connection.id,
        tenantId,
        organizationId,
      })
      await acquireMeetingLock(trx, organizationId, icalUid)
      await acquireInteractionLock(trx, winnerInteractionId!)
      const persisted = await trx.findOne(
        CalendarEventLink,
        { id: link.id, tenantId, organizationId, deletedAt: null },
        { populate: ['connection'], refresh: true },
      )
      const liveExt = persisted
        ? await trx.findOne(
            CalendarExternalEvent,
            { tenantId, organizationId, link: persisted.id, deletedAt: null },
            { refresh: true },
          )
        : null
      const hiddenOrPrivate =
        !liveConn ||
        liveConn.shareEventDetails !== true ||
        Boolean(persisted?.isPrivate) ||
        Boolean(liveExt?.isPrivate)
      if (
        isAutomaticTrigger(trigger) &&
        (!persisted || !isConnectionAutoPromotable(liveConn) || hiddenOrPrivate)
      ) {
        blockedAutoPromote = true
        return
      }
      if (
        !isAutomaticTrigger(trigger) &&
        persisted &&
        hiddenOrPrivate &&
        input.actorUserId !== (liveConn?.userId ?? persisted.connection.userId)
      ) {
        throw await createDetailsHiddenError()
      }
      if (!persisted || persisted.state !== 'linked' || persisted.tenantId !== tenantId ||
          persisted.organizationId !== organizationId || persisted.connection.id !== connection.id) {
        throw new Error('[internal] Calendar promotion no longer available')
      }
      if (persisted.interactionId !== winnerInteractionId) {
        attachedLinkId = persisted.id
        persisted.placement = 'interaction'
        persisted.interactionId = winnerInteractionId
        persisted.isPrimary = false
        persisted.state = 'linked'
        persisted.stateChangedAt = now
        const extRows = await findExternalEventsForLink(trx, persisted)
        for (const ext of extRows) ext.deletedAt = now
        await trx.flush()
      }
    })

    if (blockedAutoPromote) {
      return null
    }

    // Union requested personIds into winner interaction
    if (personIds.length > 0) {
      await executeInteractionUpdateWithWatermark(deps, {
        connection, interactionId: winnerInteractionId, expectedRow: winnerRow,
        updatePatch: current => {
          const merged = mergePersonLinks(current, people)
          addedPersonIds = merged.addedPersonIds
          return merged.patch
        },
      })
    }

    return {
      interactionId: winnerInteractionId,
      created: false,
      addedPersonIds,
      attachedLinkId,
      primaryLinkId: link.id,
    }
  }

  // (b) Create interaction via customers command
  const durationMinutes = Math.max(
    1,
    Math.round((externalEvent.endsAt.getTime() - externalEvent.startsAt.getTime()) / 60_000),
  )
  const ended = externalEvent.endsAt.getTime() < now.getTime()
  const participants: Array<Record<string, unknown>> = (externalEvent.attendees ?? [])
    .filter((a) => !a.isResource)
    .map((a) => ({
      email: a.email.trim().toLowerCase(),
      name: a.name?.trim().slice(0, 200) || undefined,
      role: a.isOrganizer ? 'organizer' : 'attendee',
      rsvpStatus: a.status,
    }))
  if (!participants.some((p) => p.userId === connection.userId)) {
    participants.push({
      userId: connection.userId,
      role: link.isOrganizer ? 'organizer' : 'attendee',
      rsvpStatus: 'accepted',
    })
  }

  const createPayload: Record<string, unknown> = {
    tenantId,
    organizationId,
    id: reservedInteractionId,
    entityId: personIds[0],
    linkedEntities: people.slice(1),
    interactionType: connection.importInteractionType || 'meeting',
    title: externalEvent.title?.trim().slice(0, 500) || null,
    body: externalEvent.description?.trim().slice(0, 10000) || null,
    bodyFormat: 'text',
    status: ended ? 'done' : 'planned',
    scheduledAt: externalEvent.startsAt.toISOString(),
    ...(ended ? { occurredAt: externalEvent.startsAt.toISOString() } : {}),
    durationMinutes,
    allDay: externalEvent.allDay,
    timezone: externalEvent.timezone ?? null,
    location: externalEvent.location?.trim().slice(0, 500) || null,
    meetingUrl: externalEvent.meetingUrl ?? null,
    meetingProvider: externalEvent.meetingProvider ?? null,
    meetingDetails: externalEvent.meetingDetails ?? null,
    participants,
    ownerUserId: connection.userId,
    visibility: 'team',
    source: `calendar_sync:${connection.providerKey}`,
    syncOrigin: 'calendar_sync',
  }

  const pendingHash = computeSyncedFieldsHash(
    deps.interactions.toStoredSyncedFields(createPayload),
  )

  let blockedAtWrite = false
  await deps.commands.execute('customers.interactions.create', createPayload, {
    tenantId,
    organizationId,
    userId: input.actorUserId ?? connection.userId,
    syncOrigin: 'calendar_sync',
    beforeTransactionalWrite: async (txEm) => {
      await assertReadCommitted(txEm)
      // Reload connection under FOR SHARE (PESSIMISTIC_READ) before acquiring the interaction lock:
      // strictly serializes with commands/connection.ts (FOR UPDATE / PESSIMISTIC_WRITE) and
      // lifecycle.ts (FOR UPDATE), follows the global CalendarConnection -> interaction lock order,
      // and avoids lock-upgrade deadlocks with checkHubFence (FOR SHARE).
      const liveConn = await loadLockedConnection(txEm, {
        connectionId: connection.id,
        tenantId,
        organizationId,
      })
      await acquireInteractionLock(txEm, reservedInteractionId)
      const primary = await txEm.findOne(
        CalendarEventLink,
        {
          id: link.id,
          tenantId,
          organizationId,
          interactionId: reservedInteractionId,
          state: 'promoting',
          isPrimary: true,
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      )
      if (!primary) throw new CalendarHubConflictError()
      const liveExt = await txEm.findOne(
        CalendarExternalEvent,
        { tenantId, organizationId, link: primary.id, deletedAt: null },
        { refresh: true },
      )
      const hiddenOrPrivate =
        !liveConn ||
        liveConn.shareEventDetails !== true ||
        primary.isPrivate ||
        Boolean(liveExt?.isPrivate)
      if (isAutomaticTrigger(trigger)) {
        if (!isConnectionAutoPromotable(liveConn) || hiddenOrPrivate) {
          blockedAtWrite = true
          throw new AutoPromoteBlockedError()
        }
      } else if (hiddenOrPrivate && input.actorUserId !== (liveConn?.userId ?? connection.userId)) {
        throw await createDetailsHiddenError()
      }
      primary.pendingWriteHash = pendingHash
      primary.pendingWriteWasPristine = true
      await txEm.flush()
    },
  }).catch(async (error: unknown) => {
    const replaceRequests: Array<{ connectionId: string; linkId: string }> = []
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      await acquireMeetingLock(trx, organizationId, icalUid)
      await acquireInteractionLock(trx, reservedInteractionId)
      if (await deps.interactions.findById({ tenantId, organizationId, interactionId: reservedInteractionId, em: trx })) {
        return
      }
      const pendingLinks = await trx.find(
        CalendarEventLink,
        {
          tenantId,
          organizationId,
          interactionId: reservedInteractionId,
          deletedAt: null,
          state: { $in: ['promoting', 'linked'] },
        },
        { populate: ['connection'], refresh: true },
      )
      for (const pending of pendingLinks) {
        if (pending.id === link.id && pending.state !== 'promoting') continue
        pending.state = 'linked'
        pending.placement = 'external'
        pending.interactionId = null
        pending.isPrimary = false
        pending.pendingWriteHash = null
        pending.pendingWriteWasPristine = null
        pending.stateChangedAt = now
        if (pending.id === link.id && priorSuppression) {
          pending.autoPromoteSuppressedAt = priorSuppression.autoPromoteSuppressedAt
          pending.autoPromoteSuppressedHashes = priorSuppression.autoPromoteSuppressedHashes
          pending.detachedFromInteractionId = priorSuppression.detachedFromInteractionId
          pending.statusAtDetach = priorSuppression.statusAtDetach
        } else if (pending.id !== link.id) {
          pending.contentHash = null
          pending.replaceRequestedAt = now
          pending.replaceNextAt = now
          pending.replaceAttempts = 0
          pending.replaceFailedAt = null
          if (pending.connection.status === 'active' && pending.connection.deletedAt == null) {
            replaceRequests.push({ connectionId: pending.connection.id, linkId: pending.id })
          }
        }
      }
      await trx.flush()
    })
    for (const req of replaceRequests) {
      await deps.queues.enqueueReplace({
        connectionId: req.connectionId,
        tenantId,
        organizationId,
        linkId: req.linkId,
      })
    }
    if (error instanceof AutoPromoteBlockedError || blockedAtWrite) {
      return
    }
    throw error
  })

  if (blockedAtWrite) {
    return null
  }

  // (c) Finalize: attach external siblings, soft-delete external rows, advance watermark, run election
  const createdRow = await deps.interactions.findById({
    interactionId: reservedInteractionId,
    tenantId,
    organizationId,
  })
  const createdUpdatedAt = createdRow
    ? createdRow.updatedAt instanceof Date
      ? createdRow.updatedAt
      : new Date(createdRow.updatedAt)
    : now

  const siblingUserIds: string[] = []
  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    await acquireMeetingLock(trx, organizationId, icalUid)
    await acquireInteractionLock(trx, reservedInteractionId)

    const primary = await trx.findOne(CalendarEventLink, {
      id: link.id, tenantId, organizationId, interactionId: reservedInteractionId, state: 'promoting', deletedAt: null,
    })
    if (!primary) return
    primary.state = 'linked'
    primary.stateChangedAt = now
    primary.managedPersonIds = people.filter(person => person.type === 'person').map(person => person.id)
    primary.syncedInteractionUpdatedAt = createdUpdatedAt
    if (primary.pendingWriteHash === pendingHash) {
      primary.pendingWriteHash = null
      primary.pendingWriteWasPristine = null
    }
    primary.lastSyncedAt = now

    const ownExts = await findExternalEventsForLink(trx, primary)
    for (const ext of ownExts) ext.deletedAt = now

    const siblings = await trx.find(
      CalendarEventLink,
      {
        tenantId,
        organizationId,
        icalUid,
        instanceKey,
        placement: 'external',
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting'] },
        id: { $ne: primary.id },
      },
      { populate: ['connection'] },
    )
    for (const sib of siblings) {
      if (
        sib.isPrivate ||
        sib.connection.status !== 'active' ||
        sib.connection.deletedAt != null ||
        sib.connection.shareEventDetails !== true
      ) continue
      sib.placement = 'interaction'
      sib.interactionId = reservedInteractionId
      sib.isPrimary = false
      sib.state = 'linked'
      sib.stateChangedAt = now
      sib.detachedFromInteractionId = null
      sib.statusAtDetach = null
      siblingUserIds.push(sib.connection.userId)
      const sibExts = await findExternalEventsForLink(trx, sib)
      for (const ext of sibExts) ext.deletedAt = now
    }

    await upsertInteractionStatus(trx, {
      tenantId,
      organizationId,
      interactionId: reservedInteractionId,
      statusBasis: 'live',
      basisUserOwned: false,
      observedCanceled: false,
    })

    const allLinks = await trx.find(CalendarEventLink, {
      tenantId,
      organizationId,
      interactionId: reservedInteractionId,
      deletedAt: null,
      state: { $nin: ['unlinked', 'deleting', 'demoting'] },
    })
    const best = selectBestPrimaryCandidate(allLinks, { icalUid, instanceKey })
    if (best && best.id !== primary.id) {
      await swapPrimaryTwoPhase(trx, primary, best)
    }
    await trx.flush()
  })

  // Add attached sibling users as participants
  const uniqueSibUsers = [...new Set(siblingUserIds)].filter((u) => u !== connection.userId)
  if (uniqueSibUsers.length > 0 && createdRow) {
    await executeInteractionUpdateWithWatermark(deps, {
      connection, interactionId: reservedInteractionId, expectedRow: createdRow,
      updatePatch: current => addSiblingParticipants(current, uniqueSibUsers),
    })
  }

  await deps.events?.emit('calendar_sync.external_event.promoted', {
    tenantId,
    organizationId,
    meetingKey: `${icalUid}:${instanceKey}`,
    interactionId: reservedInteractionId,
    trigger,
  })

  return {
    interactionId: reservedInteractionId,
    created: true,
    primaryLinkId: link.id,
  }
}
