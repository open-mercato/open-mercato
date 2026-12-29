import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../data/entities'
import { emitAssistedSellingEvent } from '../events'

const logger = createLogger('assisted_selling').child({ component: 'retention' })

export type AssistedSellingThreadScope = { tenantId: string; organizationId: string }

export type EraseAssistedSellingThreadResult = {
  erased: boolean
  closedOpenThread: boolean
}

export type AnonymizedRepParticipant = { id: string; organizationId: string }

/**
 * The one erase routine of spec §5.10, shared by every trigger and the privacy class. One
 * transaction: the conditional thread write goes first, so a second delivery or a concurrent sweep
 * waits on the row lock, then matches nothing and deletes nothing. Messages and participants are
 * hard-deleted, proposal rows survive with `rejection_reason` cleared (NULL stores no plaintext),
 * and the thread is soft-deleted as closed.
 */
export async function eraseAssistedSellingThread(
  em: EntityManager,
  scope: AssistedSellingThreadScope,
  threadId: string,
): Promise<EraseAssistedSellingThreadResult> {
  const where = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  return em.transactional(async (tx) => {
    const now = new Date()
    const closedOpen = await tx.nativeUpdate(
      AssistedSellingThread,
      { ...where, id: threadId, status: 'open', deletedAt: null },
      { status: 'closed', closedAt: now, deletedAt: now, updatedAt: now },
    )
    const erasedClosed = closedOpen > 0
      ? 0
      : await tx.nativeUpdate(
        AssistedSellingThread,
        { ...where, id: threadId, deletedAt: null },
        { status: 'closed', deletedAt: now, updatedAt: now },
      )
    if (closedOpen === 0 && erasedClosed === 0) return { erased: false, closedOpenThread: false }

    await tx.nativeDelete(AssistedSellingMessage, { ...where, threadId })
    await tx.nativeDelete(AssistedSellingParticipant, { ...where, threadId })
    await tx.nativeUpdate(AssistedSellingProposal, { ...where, threadId, rejectionReason: { $ne: null } }, { rejectionReason: null, updatedAt: now })
    return { erased: true, closedOpenThread: closedOpen > 0 }
  })
}

/** Spec §6.8: emitted after the erase committed, only for a thread the erase moved from `open`. */
export async function emitAssistedSellingThreadErased(scope: AssistedSellingThreadScope, threadId: string): Promise<void> {
  try {
    await emitAssistedSellingEvent(
      'assisted_selling.thread.closed',
      { threadId, tenantId: scope.tenantId, organizationId: scope.organizationId, reason: 'erased' },
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
  } catch (error) {
    logger.warn('[assisted_selling] failed to emit thread.closed after erasure', { threadId, err: error })
    reportTelemetryError(error, { module: 'assisted_selling', code: 'assisted_selling.erased_thread_closed_emit_failed' })
  }
}

/**
 * Spec §5.10 staff deletion: every `rep` participant row of the user keeps its id and loses its
 * name. Tenant-wide unless the caller narrows it to one organization (a privacy request scope).
 * No label literal is stored (§5.2); readers render the localized role label for NULL.
 */
export async function findNamedRepParticipants(
  em: EntityManager,
  scope: { tenantId: string; organizationId?: string | null },
  actorId: string,
): Promise<AnonymizedRepParticipant[]> {
  const rows = await findWithDecryption(
    em,
    AssistedSellingParticipant,
    {
      tenantId: scope.tenantId,
      ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
      actorType: 'rep',
      actorId,
      deletedAt: null,
      displayName: { $ne: null },
    },
    { fields: ['id', 'organizationId'] },
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
  return rows.map((row) => ({ id: row.id, organizationId: row.organizationId }))
}

export async function anonymizeAssistedSellingRepParticipants(
  em: EntityManager,
  scope: { tenantId: string; organizationId?: string | null },
  actorId: string,
): Promise<AnonymizedRepParticipant[]> {
  const participants = await findNamedRepParticipants(em, scope, actorId)
  if (participants.length === 0) return []
  await em.nativeUpdate(
    AssistedSellingParticipant,
    { tenantId: scope.tenantId, id: { $in: participants.map((participant) => participant.id) } },
    { displayName: null, updatedAt: new Date() },
  )
  return participants
}
