import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyHandler,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { getLookupValuesByKind } from '@open-mercato/shared/modules/privacy'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import {
  CustomerPurchaseApproval,
  CustomerPurchaseApprovalEmailDelivery,
  type CustomerPurchaseApprovalActorType,
} from '../data/entities'

// Purchase approvals are a retained commercial record (cart and checkout reference them):
// an erasure keeps the rows with their ids and amounts and clears the free-text decision
// note of every slot the subject decided. A portal user (`customer_accounts:user`) acts as
// `customer_user`, a staff user (`auth:user`) as `staff_user`; the subject is counted as the
// requester or as either slot's decider. The e-mail delivery ledger holds a portal user's id
// as `recipient_key`; erasing that user deletes those rows (staff users have none).
const APPROVALS_TABLE = 'customer_purchase_approvals'
const EMAIL_DELIVERIES_TABLE = 'customer_purchase_approval_email_deliveries'
const UUID_PATTERN = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

type SubjectBinding = {
  subjectKind: 'customer_accounts:user' | 'auth:user'
  identifierKind: 'portal_user_id' | 'user_id'
  actorType: CustomerPurchaseApprovalActorType
  slotActorType: 'buyerDecidedByActorType' | 'merchantDecidedByActorType'
  slotActorId: 'buyerDecidedByActorId' | 'merchantDecidedByActorId'
  slotNote: 'buyerDecisionNote' | 'merchantDecisionNote'
}

const PORTAL_USER: SubjectBinding = {
  subjectKind: 'customer_accounts:user',
  identifierKind: 'portal_user_id',
  actorType: 'customer_user',
  slotActorType: 'buyerDecidedByActorType',
  slotActorId: 'buyerDecidedByActorId',
  slotNote: 'buyerDecisionNote',
}

const STAFF_USER: SubjectBinding = {
  subjectKind: 'auth:user',
  identifierKind: 'user_id',
  actorType: 'staff_user',
  slotActorType: 'merchantDecidedByActorType',
  slotActorId: 'merchantDecidedByActorId',
  slotNote: 'merchantDecisionNote',
}

function scopeWhere(scope: PrivacyScope) {
  return {
    tenantId: scope.tenantId,
    ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
  }
}

function subjectRowsWhere(scope: PrivacyScope, binding: SubjectBinding, actorId: string) {
  return {
    ...scopeWhere(scope),
    $or: [
      { requestedByActorType: binding.actorType, requestedByActorId: actorId },
      { [binding.slotActorType]: binding.actorType, [binding.slotActorId]: actorId },
    ],
  }
}

function decidedNotesWhere(scope: PrivacyScope, binding: SubjectBinding, actorId: string) {
  return {
    ...scopeWhere(scope),
    [binding.slotActorType]: binding.actorType,
    [binding.slotActorId]: actorId,
    [binding.slotNote]: { $ne: null },
  }
}

function emailDeliveriesWhere(scope: PrivacyScope, recipientId: string) {
  return { ...scopeWhere(scope), recipientKey: recipientId }
}

function isPortalSubject(request: PrivacyRequest): boolean {
  return request.subject?.kind === PORTAL_USER.subjectKind
}

async function clearDecisionNotes(
  ownerEm: EntityManager,
  request: PrivacyRequest,
  opts: PrivacyEraseOptions,
  binding: SubjectBinding,
  subjectId: string,
  retained: PrivacyEraseResult,
): Promise<PrivacyEraseResult> {
  if (!retained.retained?.length) return retained
  const where = decidedNotesWhere(request.scope, binding, subjectId)
  const notes = await ownerEm.count(CustomerPurchaseApproval, where)
  if (!notes) return retained
  if (!opts.dryRun) await ownerEm.nativeUpdate(CustomerPurchaseApproval, where, { [binding.slotNote]: null })
  return {
    ...retained,
    anonymized: notes,
    tableBreakdown: [
      ...(retained.tableBreakdown ?? []),
      { table: APPROVALS_TABLE, count: notes, action: 'anonymize' as const },
    ],
  }
}

async function deleteEmailDeliveries(
  ownerEm: EntityManager,
  request: PrivacyRequest,
  opts: PrivacyEraseOptions,
  subjectId: string,
  result: PrivacyEraseResult,
): Promise<PrivacyEraseResult> {
  const where = emailDeliveriesWhere(request.scope, subjectId)
  const deliveries = await ownerEm.count(CustomerPurchaseApprovalEmailDelivery, where)
  if (!deliveries) return result
  if (!opts.dryRun) await ownerEm.nativeDelete(CustomerPurchaseApprovalEmailDelivery, where)
  return {
    ...result,
    deleted: result.deleted + deliveries,
    tableBreakdown: [
      ...(result.tableBreakdown ?? []),
      { table: EMAIL_DELIVERIES_TABLE, count: deliveries, action: 'delete' as const },
    ],
  }
}

export function createPurchaseApprovalPrivacyHandler(em: EntityManager): PrivacyHandler {
  const retentionFor = (ownerEm: EntityManager, binding: SubjectBinding) => createActorRetentionPrivacyHandler(
    [{
      table: APPROVALS_TABLE,
      count: (scope, actorId) => ownerEm.count(CustomerPurchaseApproval, subjectRowsWhere(scope, binding, actorId)),
    }],
    { subjectKind: binding.subjectKind, identifierKind: binding.identifierKind },
  )
  const portal = retentionFor(em, PORTAL_USER)
  const staff = retentionFor(em, STAFF_USER)
  const bindingOf = (request: PrivacyRequest) => (isPortalSubject(request) ? PORTAL_USER : STAFF_USER)
  const countEmailDeliveries = async (scope: PrivacyScope, recipientId: string) => (
    scope.tenantId ? em.count(CustomerPurchaseApprovalEmailDelivery, emailDeliveriesWhere(scope, recipientId)) : 0
  )

  return {
    async findSubjects(scope, lookup) {
      const [portalSubjects, staffSubjects] = await Promise.all([
        portal.findSubjects(scope, lookup),
        staff.findSubjects(scope, lookup),
      ])
      const found = new Set(portalSubjects.map((subject) => subject.id))
      const recipientOnly = []
      for (const id of getLookupValuesByKind(lookup, PORTAL_USER.identifierKind)) {
        if (found.has(id) || !UUID_PATTERN.test(id)) continue
        if (await countEmailDeliveries(scope, id)) recipientOnly.push({ kind: PORTAL_USER.subjectKind, id })
      }
      return [...portalSubjects, ...recipientOnly, ...staffSubjects]
    },
    async countSubject(request) {
      const counted = await (isPortalSubject(request) ? portal : staff).countSubject(request)
      if (!isPortalSubject(request) || !request.subject?.id) return counted
      const deliveries = await countEmailDeliveries(request.scope, request.subject.id)
      if (!deliveries) return counted
      return { ...counted, sections: [...counted.sections, { key: EMAIL_DELIVERIES_TABLE, records: deliveries }] }
    },
    exportSubject: async () => ({ sections: [] }),
    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        const binding = bindingOf(request)
        const retained = await retentionFor(ownerEm, binding).eraseSubject(request, opts)
        const subjectId = request.subject?.id
        if (!subjectId || !request.scope.tenantId || retained.blockers?.length) return retained
        const anonymized = await clearDecisionNotes(ownerEm, request, opts, binding, subjectId, retained)
        return binding === PORTAL_USER
          ? deleteEmailDeliveries(ownerEm, request, opts, subjectId, anonymized)
          : anonymized
      }
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', erase) : erase()
    },
  }
}
