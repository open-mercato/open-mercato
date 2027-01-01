import { resolvePersonLinks } from './person-links'
import { executeInteractionUpdateWithWatermark } from './apply-normalized-event'
import { findExternalEventsForLink } from './external-event-reads'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CalendarConnection,
  CalendarEventLink,
  CalendarInteractionStatus,
  type CalendarLinkUnlinkReason,
} from '../data/entities'
import { runHubReadCommittedTx } from './lifecycle'
import {
  acquireInteractionLock,
  acquireInteractionLocksOrdered,
  acquireMeetingLocksOrdered,
  assertReadCommitted,
} from './meeting-locks'
import {
  mergePersonLinks,
  handoverPrimary,
  isEffectivelyPristine,
  selectBestPrimaryCandidate,
  swapPrimaryTwoPhase,
  upsertInteractionStatus,
  type InteractionSnapshotRow,
  type StoredSyncedFieldsNormalizer,
} from './interaction-status'

export type HubCommandRunner = {
  execute<TResult = unknown>(
    commandId: string,
    input: Record<string, unknown>,
    options?: {
      tenantId: string
      organizationId: string
      userId?: string | null
      syncOrigin?: string
      beforeTransactionalWrite?: (txEm: EntityManager) => Promise<void>
    },
  ): Promise<TResult>
}

export type HubInteractionReader = {
  resolveCustomerLinks?: (input: { tenantId: string; organizationId: string; ids: string[] }) => Promise<Array<{ id: string; type: string; label: string }>>
  resolvePersonLabels?: (input: { tenantId: string; organizationId: string; personIds: string[] }) => Promise<Record<string, string>>
  findById(input: {
    interactionId: string
    tenantId: string
    organizationId: string
    includeDeleted?: boolean
    em?: EntityManager
  }): Promise<InteractionSnapshotRow | null>
  toStoredSyncedFields: StoredSyncedFieldsNormalizer
}

export type HubEventEmitter = {
  emit(event: string, payload: Record<string, unknown>): Promise<void>
}

export type HubQueueDispatcher = {
  enqueueReplace(payload: {
    connectionId: string
    tenantId: string
    organizationId: string
    linkId: string
  }): Promise<void>
  enqueueOutbound(payload: {
    connectionId: string
    tenantId: string
    organizationId: string
    interactionId: string
    linkId: string
  }): Promise<void>
  enqueueDemote(payload: {
    tenantId: string
    organizationId: string
    interactionId: string
  }): Promise<void>
}

export type DemotionDeps = {
  em: EntityManager
  commands: HubCommandRunner
  interactions: HubInteractionReader
  events?: HubEventEmitter
  queues: HubQueueDispatcher
  now?: () => Date
}

function defaultNow(): Date {
  return new Date()
}

async function lockMeetingAndInteraction(
  trx: EntityManager,
  organizationId: string,
  interactionId: string,
  links: readonly CalendarEventLink[],
): Promise<void> {
  const uids = links.map((l) => l.icalUid).filter((u): u is string => Boolean(u))
  await acquireMeetingLocksOrdered(trx, organizationId, uids)
  await acquireInteractionLock(trx, interactionId)
}

/**
 * Demotion (interaction -> external) when organizer's copy turns private on a sync-pristine interaction.
 * Runs as three separate short transactions (mark demoting -> delete interaction -> re-place as external).
 */
export async function demoteInteractionToExternal(
  deps: DemotionDeps,
  input: { tenantId: string; organizationId: string; interactionId: string; staleBefore?: Date },
): Promise<{ demoted: boolean; reason?: string; replaceLinks: string[] }> {
  const now = (deps.now ?? defaultNow)()

  // Step (a): mark all links of the interaction as 'demoting'
  const prepared = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    const initialLinks = await trx.find(CalendarEventLink, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      interactionId: input.interactionId,
      deletedAt: null,
    })
    if (initialLinks.length === 0) {
      return { proceed: false as const, reason: 'no_links', linkIds: [] as string[] }
    }
    await lockMeetingAndInteraction(trx, input.organizationId, input.interactionId, initialLinks)

    const links = await trx.find(CalendarEventLink, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      interactionId: input.interactionId,
      deletedAt: null,
    }, { refresh: true })
    const activeLinks = links.filter((l) => l.state !== 'unlinked' && l.state !== 'deleting')
    if (activeLinks.length === 0) {
      return { proceed: false as const, reason: 'already_unlinked', linkIds: [] as string[] }
    }

    const alreadyDemoting = activeLinks.some((l) => l.state === 'demoting')
    if (input.staleBefore && !activeLinks.some(link => link.state === 'demoting' && link.stateChangedAt < input.staleBefore!)) {
      return { proceed: false as const, reason: 'already_recovered', linkIds: [] as string[] }
    }
    if (!alreadyDemoting) {
      const primary = activeLinks.find((l) => l.isPrimary) ?? null
      const row = await deps.interactions.findById({
        interactionId: input.interactionId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        em: trx,
      })
      if (row && primary && !isEffectivelyPristine(row, primary, deps.interactions.toStoredSyncedFields)) {
        primary.lastError = 'privacy_changed_kept'
        await trx.flush()
        return {
          proceed: false as const,
          reason: 'not_pristine',
          linkIds: [] as string[],
          keptLinkId: primary.id,
          keptConnectionId: primary.connection.id,
        }
      }
      for (const link of activeLinks) {
        link.state = 'demoting'
        link.stateChangedAt = now
        link.detachedFromInteractionId = input.interactionId
        link.statusAtDetach = link.externalStatus ?? null
      }
      await trx.flush()
    }

    return {
      proceed: true as const,
      linkIds: activeLinks.map((l) => l.id),
    }
  })

  if (!prepared.proceed) {
    if (prepared.reason === 'not_pristine' && 'keptLinkId' in prepared && prepared.keptLinkId) {
      await deps.events?.emit('calendar_sync.event_link.privacy_changed_kept', {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        linkId: prepared.keptLinkId,
        interactionId: input.interactionId,
        connectionId: prepared.keptConnectionId,
      })
    }
    return { demoted: false, reason: prepared.reason, replaceLinks: [] }
  }

  // Step (b): delete interaction via customers command with syncOrigin='calendar_sync'
  const existingRow = await deps.interactions.findById({
    interactionId: input.interactionId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  })
  if (existingRow && !existingRow.deletedAt) {
    await deps.commands.execute(
      'customers.interactions.delete',
      { id: input.interactionId, syncOrigin: 'calendar_sync' },
      {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        syncOrigin: 'calendar_sync',
        beforeTransactionalWrite: async (txEm) => {
          await assertReadCommitted(txEm)
          await acquireInteractionLock(txEm, input.interactionId)
        },
      },
    )
  }

  // Step (c): move demoting links to external placement and record replace intents
  const replaceRequests: Array<{ connectionId: string; linkId: string }> = []
  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    const where = {
      tenantId: input.tenantId, organizationId: input.organizationId, interactionId: input.interactionId,
      id: { $in: prepared.linkIds }, deletedAt: null,
    }
    const before = await trx.find(CalendarEventLink, where)
    await lockMeetingAndInteraction(trx, input.organizationId, input.interactionId, before)
    const links = await trx.find(CalendarEventLink, where, { populate: ['connection'], refresh: true })

    for (const link of links) {
      if (link.state !== 'demoting') continue
      link.placement = 'external'
      link.state = 'linked'
      link.stateChangedAt = now
      link.interactionId = null
      link.isPrimary = false
      link.contentHash = null
      link.pendingWriteHash = null
      link.pendingWriteWasPristine = null
      link.replaceRequestedAt = now
      link.replaceNextAt = now
      link.replaceAttempts = 0
      link.replaceFailedAt = null
      if (link.connection.status !== 'paused' && link.connection.deletedAt == null) {
        replaceRequests.push({ connectionId: link.connection.id, linkId: link.id })
      }
    }
    await trx.flush()
  })

  for (const req of replaceRequests) {
    await deps.queues.enqueueReplace({
      connectionId: req.connectionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      linkId: req.linkId,
    })
  }

  await deps.events?.emit('calendar_sync.interaction.demoted', {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    interactionId: input.interactionId,
    linkCount: prepared.linkIds.length,
  })

  return { demoted: true, replaceLinks: replaceRequests.map((r) => r.linkId) }
}

/**
 * Handles CRM-side `customers.interaction.deleted` (only when syncOrigin !== 'calendar_sync').
 * Moves owning link to `deleting` + enqueues outbound; detaches colleague links as external.
 */
export async function handleUserDeletedInteraction(
  deps: DemotionDeps,
  input: {
    tenantId: string
    organizationId: string
    interactionId: string
    syncOrigin?: string | null
  },
): Promise<{ handled: boolean; owningLinkId?: string; detachedLinkIds: string[] }> {
  if (input.syncOrigin === 'calendar_sync') {
    return { handled: false, detachedLinkIds: [] }
  }
  const now = (deps.now ?? defaultNow)()
  let outboundRequest: { connectionId: string; linkId: string } | null = null
  const replaceRequests: Array<{ connectionId: string; linkId: string }> = []

  const result = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    const preLinks = await trx.find(CalendarEventLink, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      interactionId: input.interactionId,
      deletedAt: null,
    })
    if (preLinks.length === 0) {
      return { handled: false as const, detachedLinkIds: [] as string[] }
    }

    await lockMeetingAndInteraction(trx, input.organizationId, input.interactionId, preLinks)

    const row = await deps.interactions.findById({
      interactionId: input.interactionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      includeDeleted: true,
      em: trx,
    })
    if (!row || !row.deletedAt) {
      // Already restored (superseded delivery) -> no-op
      return { handled: false as const, detachedLinkIds: [] as string[] }
    }
    const deletedAt = row.deletedAt instanceof Date ? row.deletedAt : new Date(row.deletedAt)

    const links = await trx.find(
      CalendarEventLink,
      {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        interactionId: input.interactionId,
        deletedAt: null,
      },
      { populate: ['connection'], refresh: true },
    )

    // Check idempotency against deletionMarker
    const alreadyHandled = links.some(
      (l) => l.deletionMarker && l.deletionMarker.getTime() === deletedAt.getTime(),
    )
    if (alreadyHandled) {
      return { handled: false as const, detachedLinkIds: [] as string[] }
    }

    const primary = links.find((l) => l.isPrimary && l.state === 'linked') ?? null
    const owningLink =
      primary && primary.pushEnabled && (primary.origin === 'crm' || primary.isOrganizer)
        ? primary
        : null

    if (owningLink) {
      owningLink.state = 'deleting'
      owningLink.deletionMarker = deletedAt
      owningLink.stateChangedAt = now
      outboundRequest = { connectionId: owningLink.connection.id, linkId: owningLink.id }
    }

    const detachedLinkIds: string[] = []
    for (const link of links) {
      if (owningLink && link.id === owningLink.id) continue
      if (link.state === 'unlinked' || link.state === 'deleting') continue
      link.placement = 'external'
      link.state = 'linked'
      link.stateChangedAt = now
      link.interactionId = null
      link.isPrimary = false
      link.contentHash = null
      link.autoPromoteSuppressedAt = now
      link.autoPromoteSuppressedHashes = [...link.attendeeEmailHashes]
      link.detachedFromInteractionId = input.interactionId
      link.statusAtDetach = link.externalStatus ?? null
      link.replaceRequestedAt = now
      link.replaceNextAt = now
      link.replaceAttempts = 0
      link.replaceFailedAt = null
      detachedLinkIds.push(link.id)
      if (link.connection.status !== 'paused' && link.connection.deletedAt == null) {
        replaceRequests.push({ connectionId: link.connection.id, linkId: link.id })
      }
    }

    await trx.flush()
    return {
      handled: true as const,
      owningLinkId: owningLink?.id,
      detachedLinkIds,
    }
  })

  if (outboundRequest) {
    const req = outboundRequest as { connectionId: string; linkId: string }
    await deps.queues.enqueueOutbound({
      connectionId: req.connectionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      interactionId: input.interactionId,
      linkId: req.linkId,
    })
  }
  for (const req of replaceRequests) {
    await deps.queues.enqueueReplace({
      connectionId: req.connectionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      linkId: req.linkId,
    })
  }

  return result
}

/**
 * Single restore handler on `customers.interaction.created` (undo of user delete or demotion).
 * Also invoked by the deleting safety net when a `deleting` link's interaction is live again.
 */
export async function handleInteractionRestored(
  deps: DemotionDeps,
  input: {
    tenantId: string
    organizationId: string
    interactionId: string
  },
): Promise<{ restored: boolean; branch?: string; restoredLinkIds: string[] }> {
  const now = (deps.now ?? defaultNow)()

  return runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    const relatedLinks = await trx.find(
      CalendarEventLink,
      {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        deletedAt: null,
        $or: [
          { interactionId: input.interactionId },
          { detachedFromInteractionId: input.interactionId },
        ],
      },
      { populate: ['connection'] },
    )
    if (relatedLinks.length === 0) {
      return { restored: false, restoredLinkIds: [] }
    }

    await lockMeetingAndInteraction(trx, input.organizationId, input.interactionId, relatedLinks)

    const row = await deps.interactions.findById({
      interactionId: input.interactionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      includeDeleted: true,
      em: trx,
    })
    if (!row || row.deletedAt) {
      return { restored: false, restoredLinkIds: [] }
    }
    const rowUpdatedAt = row.updatedAt instanceof Date ? row.updatedAt : new Date(row.updatedAt)

    const links = await trx.find(
      CalendarEventLink,
      {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        deletedAt: null,
        $or: [
          { interactionId: input.interactionId },
          { detachedFromInteractionId: input.interactionId },
        ],
      },
      { populate: ['connection'], refresh: true },
    )

    // Find owning-delete link
    const owningCandidates = links
      .filter(
        (l) =>
          l.interactionId === input.interactionId &&
          (l.state === 'deleting' ||
            (l.state === 'unlinked' &&
              (l.unlinkReason === 'crm_delete' || l.unlinkReason === 'provider_delete_abandoned'))),
      )
      .sort((a, b) => (b.stateChangedAt?.getTime() ?? 0) - (a.stateChangedAt?.getTime() ?? 0))
    const owning = owningCandidates[0] ?? null

    const detachedColleagues = links.filter(
      (l) =>
        l.detachedFromInteractionId === input.interactionId &&
        l.placement === 'external' &&
        l.state !== 'unlinked',
    )

    const restoredLinkIds: string[] = []

    const runGenericMarkerRestore = async () => {
      for (const link of detachedColleagues) {
        if (
          link.isPrivate ||
          link.connection.deletedAt != null ||
          link.connection.status === 'paused' ||
          link.connection.shareEventDetails !== true
        ) {
          link.detachedFromInteractionId = null
          link.statusAtDetach = null
          continue
        }
        link.placement = 'interaction'
        link.interactionId = input.interactionId
        link.state = 'linked'
        link.stateChangedAt = now
        link.detachedFromInteractionId = null
        link.statusAtDetach = null
        link.autoPromoteSuppressedAt = null
        link.autoPromoteSuppressedHashes = null
        link.replaceRequestedAt = null
        link.replaceNextAt = null
        restoredLinkIds.push(link.id)

        const extRows = await findExternalEventsForLink(trx, link)
        for (const ext of extRows) {
          ext.deletedAt = now
        }
      }
      await trx.flush()

      const allLive = await trx.find(CalendarEventLink, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        interactionId: input.interactionId,
        deletedAt: null,
        state: { $nin: ['unlinked', 'deleting', 'demoting'] },
      })
      const currentPrimary = allLive.find((l) => l.isPrimary) ?? null
      const best = selectBestPrimaryCandidate(allLive)
      if (best && (!currentPrimary || currentPrimary.id !== best.id)) {
        await swapPrimaryTwoPhase(trx, currentPrimary, best)
      }
      const finalPrimary = best ?? currentPrimary
      if (finalPrimary) {
        finalPrimary.syncedInteractionUpdatedAt = rowUpdatedAt
      }
      await trx.flush()
    }

    if (owning?.state === 'deleting') {
      if (owning.connection.status === 'paused' || owning.connection.deletedAt != null) {
        const reason: CalendarLinkUnlinkReason =
          owning.connection.pausedReason === 'channel_deleted' ? 'channel_deleted' : 'disconnect'
        owning.state = 'unlinked'
        owning.unlinkReason = reason
        owning.isPrimary = false
        owning.deletionMarker = null
        owning.stateChangedAt = now
      } else {
        owning.state = 'linked'
        owning.isPrimary = true
        owning.deletionMarker = null
        owning.syncedInteractionUpdatedAt = rowUpdatedAt
        owning.stateChangedAt = now
        restoredLinkIds.push(owning.id)
      }
      await trx.flush()
      await runGenericMarkerRestore()
      return { restored: true, branch: 'deleting', restoredLinkIds }
    }

    if (owning?.state === 'unlinked' && owning.unlinkReason === 'crm_delete') {
      // Provider event was already deleted: CRM-only restore, clear colleague markers without re-attaching
      owning.pushEnabled = false
      owning.deletionMarker = null
      for (const link of detachedColleagues) {
        link.detachedFromInteractionId = null
        link.statusAtDetach = null
      }
      await trx.flush()
      return { restored: true, branch: 'crm_delete', restoredLinkIds: [] }
    }

    if (owning?.state === 'unlinked' && owning.unlinkReason === 'provider_delete_abandoned') {
      owning.pushEnabled = false
      owning.deletionMarker = null
      await trx.flush()
      await runGenericMarkerRestore()
      return { restored: true, branch: 'provider_delete_abandoned', restoredLinkIds }
    }

    // No owning link (demotion undo or non-owned meeting)
    if (detachedColleagues.length === 0) {
      return { restored: false, restoredLinkIds: [] }
    }
    await runGenericMarkerRestore()
    return { restored: restoredLinkIds.length > 0, branch: 'marker_restore', restoredLinkIds }
  })
}

/**
 * Resumable UID-collision merge when a CRM-pushed event's provider-returned UID
 * collides with a colleague-promoted interaction created in the UID window.
 */
export async function mergeUidCollision(
  deps: DemotionDeps,
  input: {
    tenantId: string
    organizationId: string
    survivingInteractionId: string
    duplicateInteractionId: string
    survivingPrimaryLinkId: string
    providerIcalUid: string
  },
): Promise<{ outcome: 'delete' | 'keep'; movedLinkIds: string[] }> {
  const now = (deps.now ?? defaultNow)()

  // Step (1): decide outcome under both interaction locks, clear duplicate primary, move links, update surviving icalUid
  const step1 = await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    const before = await trx.findOne(CalendarEventLink, {
      id: input.survivingPrimaryLinkId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      deletedAt: null,
    }, { populate: ['connection'] })
    if (!before) {
      return { outcome: 'keep' as const, movedLinkIds: [] as string[], unionPersonIds: [] as string[], dupUpdatedAt: null as Date | null }
    }
    const oldUid = before.icalUid
    await acquireMeetingLocksOrdered(
      trx,
      input.organizationId,
      [oldUid ?? '', input.providerIcalUid].filter(Boolean),
    )
    await acquireInteractionLocksOrdered(trx, [
      input.survivingInteractionId,
      input.duplicateInteractionId,
    ])

    const survivingPrimary = await trx.findOne(CalendarEventLink, {
      id: input.survivingPrimaryLinkId, tenantId: input.tenantId, organizationId: input.organizationId,
      interactionId: input.survivingInteractionId, isPrimary: true, deletedAt: null,
    }, { populate: ['connection'], refresh: true })
    if (!survivingPrimary || survivingPrimary.icalUid !== oldUid) {
      return { outcome: 'keep' as const, movedLinkIds: [] as string[], unionPersonIds: [] as string[], dupUpdatedAt: null as Date | null }
    }

    const interrupted = await trx.find(CalendarEventLink, {
      tenantId: input.tenantId, organizationId: input.organizationId, deletedAt: null,
      interactionId: input.survivingInteractionId, mergedFromInteractionId: input.duplicateInteractionId,
    })
    if (interrupted.length) {
      return {
        outcome: 'delete' as const, connection: survivingPrimary.connection,
        movedLinkIds: interrupted.map(link => link.id),
        unionPersonIds: [...new Set(interrupted.flatMap(link => link.managedPersonIds ?? []))],
        dupUpdatedAt: interrupted[0].mergeDuplicateUpdatedAt,
      }
    }
    const dupLinks = await trx.find(CalendarEventLink, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      interactionId: input.duplicateInteractionId,
      deletedAt: null,
    })
    const dupPrimary = dupLinks.find((l) => l.isPrimary) ?? null
    const dupRow = await deps.interactions.findById({
      interactionId: input.duplicateInteractionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      em: trx,
    })
    const dupPristine =
      dupRow != null &&
      dupPrimary != null &&
      isEffectivelyPristine(dupRow, dupPrimary, deps.interactions.toStoredSyncedFields)
    const outcome: 'delete' | 'keep' = dupPristine ? 'delete' : 'keep'
    const dupUpdatedAt = dupRow
      ? dupRow.updatedAt instanceof Date
        ? dupRow.updatedAt
        : new Date(dupRow.updatedAt)
      : null

    // Always clear duplicate primary first so unique index on (org, ical_uid, instance_key) can move to survivor
    if (dupPrimary) {
      dupPrimary.isPrimary = false
      await trx.flush()
    }

    // Update surviving primary's ical_uid in the same transaction
    survivingPrimary.icalUid = input.providerIcalUid
    await trx.flush()

    const movedLinkIds: string[] = []
    const unionPersonIds = new Set<string>()
    for (const link of dupLinks) {
      if (link.state === 'unlinked') continue
      link.mergeOutcome = outcome
      link.mergeDuplicateUpdatedAt = dupUpdatedAt
      link.stateChangedAt = now
      for (const pid of link.managedPersonIds ?? []) unionPersonIds.add(pid)
      if (outcome === 'delete') {
        link.interactionId = input.survivingInteractionId
        link.isPrimary = false
        link.mergedFromInteractionId = input.duplicateInteractionId
        movedLinkIds.push(link.id)
      }
    }
    await trx.flush()

    return {
      outcome,
      connection: survivingPrimary.connection,
      movedLinkIds,
      unionPersonIds: [...unionPersonIds],
      dupUpdatedAt,
    }
  })

  if (step1.outcome === 'keep') {
    await deps.events?.emit('calendar_sync.connection.failed', {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      connectionId: step1.connection?.id,
      reason: 'uid_merge_conflict',
      interactionId: input.duplicateInteractionId,
      survivingInteractionId: input.survivingInteractionId,
    })
    return { outcome: 'keep', movedLinkIds: [] }
  }

  // Step (2): union linked persons into surviving interaction
  if (step1.unionPersonIds.length > 0) {
    const survivor = await deps.interactions.findById({
      interactionId: input.survivingInteractionId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    if (survivor && !survivor.deletedAt) {
      const people = await resolvePersonLinks(deps.interactions, input.tenantId, input.organizationId, step1.unionPersonIds, 'skipMissing')
      await executeInteractionUpdateWithWatermark(deps, {
        connection: step1.connection, interactionId: input.survivingInteractionId,
        expectedRow: survivor, updatePatch: current => mergePersonLinks(current, people).patch,
      })
    }
  }

  // Step (3): delete duplicate interaction only if still unchanged since step (1)
  let fellBackToKeep = false
  if (step1.dupUpdatedAt && await deps.interactions.findById({
    tenantId: input.tenantId, organizationId: input.organizationId, interactionId: input.duplicateInteractionId,
  })) {
    try {
      await deps.commands.execute(
        'customers.interactions.delete',
        { id: input.duplicateInteractionId, syncOrigin: 'calendar_sync' },
        {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          syncOrigin: 'calendar_sync',
          beforeTransactionalWrite: async (txEm) => {
            await assertReadCommitted(txEm)
            await acquireInteractionLock(txEm, input.duplicateInteractionId)
            const current = await deps.interactions.findById({
              interactionId: input.duplicateInteractionId,
              tenantId: input.tenantId,
              organizationId: input.organizationId,
              em: txEm,
            })
            if (!current || current.deletedAt) return
            const curMs = (current.updatedAt instanceof Date ? current.updatedAt : new Date(current.updatedAt)).getTime()
            if (curMs !== step1.dupUpdatedAt!.getTime()) {
              throw new Error('merge_duplicate_modified')
            }
          },
        },
      )
    } catch (err) {
      if (err instanceof Error && err.message === 'merge_duplicate_modified') {
        fellBackToKeep = true
      } else {
        throw err
      }
    }
  }

  // Step (4): clear merged_from_interaction_id on moved links
  await runHubReadCommittedTx(deps.em.fork(), async (trx) => {
    await acquireInteractionLock(trx, input.survivingInteractionId)
    const moved = await trx.find(CalendarEventLink, {
      id: { $in: step1.movedLinkIds },
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      deletedAt: null,
    })
    for (const link of moved) {
      link.mergedFromInteractionId = null
      if (fellBackToKeep) {
        link.mergeOutcome = 'keep'
      }
    }
    await trx.flush()
  })

  if (fellBackToKeep) {
    await deps.events?.emit('calendar_sync.connection.failed', {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      connectionId: step1.connection?.id,
      reason: 'uid_merge_conflict',
      interactionId: input.duplicateInteractionId,
      survivingInteractionId: input.survivingInteractionId,
    })
    return { outcome: 'keep', movedLinkIds: step1.movedLinkIds }
  }

  return { outcome: 'delete', movedLinkIds: step1.movedLinkIds }
}

export async function clearOrphanInteractionStatus(
  trx: EntityManager,
  input: { tenantId: string; organizationId: string; interactionId: string },
): Promise<void> {
  const row = await trx.findOne(CalendarInteractionStatus, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    interactionId: input.interactionId,
  })
  if (row) {
    trx.remove(row)
    await trx.flush()
  }
}

export { handoverPrimary, upsertInteractionStatus }
