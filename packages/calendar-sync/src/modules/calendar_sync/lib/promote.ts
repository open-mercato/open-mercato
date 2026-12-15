import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
} from '../data/entities'
import type { ApplyEventDeps } from './apply-normalized-event'
import { computeSyncedFieldsHash } from './content-hash'
import {
  selectBestPrimaryCandidate,
  swapPrimaryTwoPhase,
  upsertInteractionStatus,
} from './interaction-status'
import { runHubReadCommittedTx } from './lifecycle'
import {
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
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; cause?: { code?: unknown } }
  return e.code === '23505' || e.cause?.code === '23505'
}

export async function promoteExternalEvent(
  deps: ApplyEventDeps,
  input: PromoteExternalEventInput,
): Promise<PromoteExternalEventResult> {
  const now = (deps.now ?? (() => new Date()))()
  const { tenantId, organizationId, externalEvent, link, connection, personIds, trigger } = input
  const icalUid = link.icalUid ?? `provider:${connection.providerKey}:${connection.id}:${link.externalEventId ?? link.id}`
  const instanceKey = link.instanceKey ?? ''
  const reservedInteractionId = randomUUID()

  // (a) Reserve primary link in one short transaction
  let winnerInteractionId: string | null = null
  let reserved = false

  try {
    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      await acquireMeetingLock(trx, organizationId, icalUid)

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

      const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (!persisted) return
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

    await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
      await acquireMeetingLock(trx, organizationId, icalUid)
      await acquireInteractionLock(trx, winnerInteractionId!)
      const persisted = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (persisted && persisted.interactionId !== winnerInteractionId) {
        persisted.placement = 'interaction'
        persisted.interactionId = winnerInteractionId
        persisted.isPrimary = false
        persisted.state = 'linked'
        persisted.stateChangedAt = now
        const extRows = await trx.find(CalendarExternalEvent, { link: persisted.id, deletedAt: null })
        for (const ext of extRows) ext.deletedAt = now
        await trx.flush()
      }
    })

    // Union requested personIds into winner interaction
    const winnerRow = await deps.interactions.findById({
      interactionId: winnerInteractionId,
      tenantId,
      organizationId,
    })
    if (winnerRow && !winnerRow.deletedAt && personIds.length > 0) {
      const linked = Array.isArray(winnerRow.linkedEntities) ? [...winnerRow.linkedEntities] : []
      const keys = new Set(linked.map((e) => `${e.type}:${e.id}`))
      let changed = false
      for (const pid of personIds) {
        if (winnerRow.entityId !== pid && !keys.has(`person:${pid}`)) {
          linked.push({ type: 'person', id: pid })
          keys.add(`person:${pid}`)
          changed = true
        }
      }
      if (changed) {
        await deps.commands.execute(
          'customers.interactions.update',
          { id: winnerInteractionId, linkedEntities: linked, syncOrigin: 'calendar_sync' },
          {
            tenantId,
            organizationId,
            userId: input.actorUserId ?? connection.userId,
            syncOrigin: 'calendar_sync',
            beforeTransactionalWrite: async (txEm) => {
              await assertReadCommitted(txEm)
              await acquireInteractionLock(txEm, winnerInteractionId!)
            },
          },
        )
      }
    }

    return {
      interactionId: winnerInteractionId,
      created: false,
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
      name: a.name ?? undefined,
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
    id: reservedInteractionId,
    entityId: personIds[0],
    linkedEntities: personIds.slice(1).map((id) => ({ type: 'person', id })),
    interactionType: connection.importInteractionType || 'meeting',
    title: externalEvent.title ?? null,
    body: externalEvent.description ?? null,
    status: ended ? 'done' : 'planned',
    scheduledAt: externalEvent.startsAt.toISOString(),
    ...(ended ? { occurredAt: externalEvent.startsAt.toISOString() } : {}),
    durationMinutes,
    allDay: externalEvent.allDay,
    timezone: externalEvent.timezone ?? null,
    location: externalEvent.location ?? null,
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

  await deps.commands.execute('customers.interactions.create', createPayload, {
    tenantId,
    organizationId,
    userId: input.actorUserId ?? connection.userId,
    syncOrigin: 'calendar_sync',
    beforeTransactionalWrite: async (txEm) => {
      await assertReadCommitted(txEm)
      await acquireInteractionLock(txEm, reservedInteractionId)
      const primary = await txEm.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
      if (primary) {
        primary.pendingWriteHash = pendingHash
        primary.pendingWriteWasPristine = true
        await txEm.flush()
      }
    },
  })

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

    const primary = await trx.findOne(CalendarEventLink, { id: link.id, deletedAt: null })
    if (!primary) return
    primary.state = 'linked'
    primary.stateChangedAt = now
    primary.managedPersonIds = [...personIds]
    primary.syncedInteractionUpdatedAt = createdUpdatedAt
    if (primary.pendingWriteHash === pendingHash) {
      primary.pendingWriteHash = null
      primary.pendingWriteWasPristine = null
    }
    primary.lastSyncedAt = now

    const ownExts = await trx.find(CalendarExternalEvent, { link: primary.id, deletedAt: null })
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
      if (sib.connection.status === 'paused' || sib.connection.deletedAt != null) continue
      sib.placement = 'interaction'
      sib.interactionId = reservedInteractionId
      sib.isPrimary = false
      sib.state = 'linked'
      sib.stateChangedAt = now
      sib.detachedFromInteractionId = null
      sib.statusAtDetach = null
      siblingUserIds.push(sib.connection.userId)
      const sibExts = await trx.find(CalendarExternalEvent, { link: sib.id, deletedAt: null })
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
    const nextParticipants = Array.isArray(createdRow.participants)
      ? createdRow.participants.map((p) => ({ ...p }))
      : []
    let changed = false
    for (const uid of uniqueSibUsers) {
      if (!nextParticipants.some((p) => p.userId === uid)) {
        nextParticipants.push({ userId: uid, role: 'attendee', rsvpStatus: 'accepted' })
        changed = true
      }
    }
    if (changed) {
      await deps.commands.execute(
        'customers.interactions.update',
        { id: reservedInteractionId, participants: nextParticipants, syncOrigin: 'calendar_sync' },
        {
          tenantId,
          organizationId,
          userId: connection.userId,
          syncOrigin: 'calendar_sync',
          beforeTransactionalWrite: async (txEm) => {
            await assertReadCommitted(txEm)
            await acquireInteractionLock(txEm, reservedInteractionId)
          },
        },
      )
    }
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
