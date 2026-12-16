import { CalendarEventLink, CalendarExternalEvent } from '../data/entities'
import { readCalendarSyncConfig } from './config'
import { demoteInteractionToExternal, mergeUidCollision, type DemotionDeps } from './demotion'
import { runHubReadCommittedTx } from './lifecycle'
import { acquireInteractionLock, acquireMeetingLock } from './meeting-locks'
import { recoverPendingWriteMarker, upsertInteractionStatus } from './interaction-status'

export async function recoverInterruptedOperations(deps: DemotionDeps, tenantId: string, organizationId: string) {
  const now = deps.now?.() ?? new Date()
  const cutoff = new Date(now.getTime() - readCalendarSyncConfig().staleStateMinutes * 60_000)
  const scope = { tenantId, organizationId, deletedAt: null }
  const links = await deps.em.find(CalendarEventLink, {
    ...scope, interactionId: { $ne: null }, stateChangedAt: { $lt: cutoff },
    $or: [{ state: { $in: ['promoting', 'demoting'] } }, { mergedFromInteractionId: { $ne: null } }],
  }, { limit: 100, orderBy: { stateChangedAt: 'ASC' } })
  const seen = new Set<string>()
  for (const link of links) {
    const interactionId = link.interactionId
    if (!interactionId) continue
    const key = [interactionId, link.state, link.mergedFromInteractionId].join(':')
    if (seen.has(key)) continue
    seen.add(key)
    if (link.mergedFromInteractionId) {
      const primary = await deps.em.findOne(CalendarEventLink, { ...scope, interactionId, isPrimary: true })
      if (primary?.icalUid) {
        await mergeUidCollision(deps, {
          tenantId, organizationId, survivingInteractionId: interactionId,
          duplicateInteractionId: link.mergedFromInteractionId, survivingPrimaryLinkId: primary.id,
          providerIcalUid: primary.icalUid,
        })
      }
    } else if (link.state === 'demoting') {
      await demoteInteractionToExternal(deps, { tenantId, organizationId, interactionId, staleBefore: cutoff })
    } else if (link.state === 'promoting' && link.isPrimary) {
      await runHubReadCommittedTx(deps.em.fork(), async trx => {
        if (link.icalUid) await acquireMeetingLock(trx, organizationId, link.icalUid)
        await acquireInteractionLock(trx, interactionId)
        const primary = await trx.findOne(CalendarEventLink, {
          ...scope, id: link.id, interactionId, state: 'promoting', isPrimary: true, stateChangedAt: { $lt: cutoff },
        })
        if (!primary) return
        const row = await deps.interactions.findById({ tenantId, organizationId, interactionId, em: trx })
        const copies = await trx.find(CalendarEventLink, {
          ...scope, interactionId, state: { $in: ['promoting', 'linked'] },
        })
        for (const copy of copies) {
          copy.state = 'linked'
          copy.stateChangedAt = now
          if (!row) {
            copy.isPrimary = false
            copy.placement = 'external'
            copy.interactionId = null
            copy.pendingWriteHash = null
            copy.pendingWriteWasPristine = null
            copy.contentHash = null
            copy.replaceRequestedAt = now
            copy.replaceNextAt = now
            copy.replaceAttempts = 0
            copy.replaceFailedAt = null
          }
        }
        if (row) {
          await recoverPendingWriteMarker(trx, row, primary, deps.interactions.toStoredSyncedFields)
          primary.managedPersonIds = [
            ...(row.entityId ? [row.entityId] : []),
            ...(row.linkedEntities ?? []).filter(person => person.type === 'person').map(person => person.id),
          ]
          await trx.nativeUpdate(CalendarExternalEvent, { ...scope, link: { $in: copies.map(copy => copy.id) } }, { deletedAt: now })
          await upsertInteractionStatus(trx, {
            tenantId, organizationId, interactionId, statusBasis: 'live', basisUserOwned: false, observedCanceled: false,
          })
        }
        await trx.flush()
      })
    }
  }
}
