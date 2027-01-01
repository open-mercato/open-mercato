import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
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
    $or: [
      { state: 'promoting', isPrimary: true },
      { state: 'demoting' },
      { mergedFromInteractionId: { $ne: null } },
    ],
  }, { limit: 100, orderBy: { stateChangedAt: 'ASC', id: 'ASC' } })
  async function recoverLink(link: CalendarEventLink, interactionId: string) {
    if (link.mergedFromInteractionId) {
      const primary = await deps.em.findOne(CalendarEventLink, { ...scope, interactionId, isPrimary: true })
      if (!primary?.icalUid) return false
      const merged = await mergeUidCollision(deps, {
        tenantId, organizationId, survivingInteractionId: interactionId,
        duplicateInteractionId: link.mergedFromInteractionId, survivingPrimaryLinkId: primary.id,
        providerIcalUid: primary.icalUid,
      })
      return merged.outcome === 'delete'
    } else if (link.state === 'demoting') {
      const result = await demoteInteractionToExternal(deps, { tenantId, organizationId, interactionId, staleBefore: cutoff })
      return result.demoted
    } else if (link.state === 'promoting' && link.isPrimary) {
      const replacements: Array<{ connectionId: string; linkId: string }> = []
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
        }, { populate: ['connection'] })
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
            if (copy.connection.status !== 'paused' && !copy.connection.deletedAt) {
              replacements.push({ connectionId: copy.connection.id, linkId: copy.id })
            }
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
      for (const replacement of replacements) {
        await deps.queues.enqueueReplace({ ...replacement, tenantId, organizationId })
      }
    }
    return true
  }

  const seen = new Set<string>()
  for (const link of links) {
    const interactionId = link.interactionId
    if (!interactionId) continue
    const key = [interactionId, link.state, link.mergedFromInteractionId].join(':')
    if (seen.has(key)) continue
    seen.add(key)
    try {
      if (await recoverLink(link, interactionId)) continue
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'calendar_sync', code: 'calendar_sync.link_recovery_failed' })
    }
    try {
      await deps.em.fork().nativeUpdate(CalendarEventLink, {
        ...scope, interactionId, state: link.state, mergedFromInteractionId: link.mergedFromInteractionId ?? null,
        stateChangedAt: { $lt: cutoff },
      }, { stateChangedAt: now })
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'calendar_sync', code: 'calendar_sync.recovery_backoff_failed' })
    }
  }
}
