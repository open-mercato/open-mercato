import { createHash } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { canonicalizeSafeIntent } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxDiscrepancy, InboxProposal, InboxProposalAction } from '../data/entities'
import { buildInboxProposalHref } from './recordLinks'

type Scope = { tenantId: string; organizationId: string }

export function proposalEvidence(proposal: InboxProposal) {
  return {
    id: proposal.id,
    href: buildInboxProposalHref(proposal.id),
    inboxEmailId: proposal.inboxEmailId,
    summary: proposal.summary,
    status: proposal.status,
    category: proposal.category ?? null,
    confidence: Number(proposal.confidence),
    participants: proposal.participants,
    possiblyIncomplete: proposal.possiblyIncomplete,
    updatedAt: proposal.updatedAt.toISOString(),
    reviewedAt: proposal.reviewedAt?.toISOString() ?? null,
    reviewedByUserId: proposal.reviewedByUserId ?? null,
  }
}

export function actionEvidence(action: InboxProposalAction) {
  const receipt = Boolean(action.createdEntityId && action.createdEntityType)
  return {
    id: action.id,
    actionType: action.actionType,
    description: action.description,
    status: action.status,
    confidence: Number(action.confidence),
    requiredFeature: action.requiredFeature ?? null,
    sortOrder: action.sortOrder,
    payload: action.payload,
    sourceRefs: action.sourceRefs ?? [],
    matchedEntityId: action.matchedEntityId ?? null,
    matchedEntityType: action.matchedEntityType ?? null,
    createdEntityId: action.createdEntityId ?? null,
    createdEntityType: action.createdEntityType ?? null,
    updatedAt: action.updatedAt.toISOString(),
    executedAt: action.executedAt?.toISOString() ?? null,
    executedByUserId: action.executedByUserId ?? null,
    requiresReconciliation: receipt && action.status === 'executed' && Boolean(action.executionError),
    requiresCustomerAcceptance: action.actionType === 'create_order' && !receipt,
    // Order lines and shipments are resolved again in Sales. Inbox evidence
    // alone cannot establish that the reviewed Sales target is still current.
    requiresSalesReview: !receipt && (action.actionType === 'update_order' || action.actionType === 'update_shipment'),
    externalReservation: Boolean(action.metadata?.externalReservation),
  }
}

export function loadActiveProposal(em: EntityManager, proposalId: string, scope: Scope) {
  return findOneWithDecryption(
    em, InboxProposal, { ...scope, id: proposalId, isActive: true, deletedAt: null }, undefined, scope,
  )
}

export async function loadDiscrepancies(
  em: EntityManager,
  proposalId: string,
  scope: Scope,
  options?: { actionId: string; lock: boolean },
) {
  const rows = await findWithDecryption(
    em, InboxDiscrepancy,
    {
      ...scope, proposalId, deletedAt: null,
      ...(options && { $or: [{ actionId: options.actionId }, { actionId: null }] }),
    },
    { orderBy: { createdAt: 'ASC', id: 'ASC' }, ...(options?.lock && { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }) },
    scope,
  )
  return rows.map((row) => ({
    id: row.id,
    actionId: row.actionId ?? null,
    type: row.type,
    severity: row.severity,
    description: row.description,
    expectedValue: row.expectedValue ?? null,
    foundValue: row.foundValue ?? null,
    resolved: row.resolved,
    updatedAt: row.updatedAt.toISOString(),
  }))
}

export async function loadActionReview(
  em: EntityManager,
  proposal: InboxProposal,
  actionId: string,
  scope: Scope,
  lock = false,
) {
  const action = await findOneWithDecryption(
    em, InboxProposalAction,
    { ...scope, id: actionId, proposalId: proposal.id, isActive: true, deletedAt: null },
    lock ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined,
    scope,
  )
  if (!action) return null
  const discrepancies = await loadDiscrepancies(em, proposal.id, scope, { actionId, lock })
  const evidence = {
    proposal: proposalEvidence(proposal),
    action: actionEvidence(action),
    discrepancies,
  }
  const version = createHash('sha256').update(canonicalizeSafeIntent({ ...scope, ...evidence })).digest('hex')
  return { action, evidence, version }
}
