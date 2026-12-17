import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyHandler,
  PrivacyRequest,
  PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { CustomerPurchaseApproval, type CustomerPurchaseApprovalActorType } from '../data/entities'

// Purchase approvals are a retained commercial record (cart and checkout reference them):
// an erasure keeps the rows with their ids and amounts and clears the free-text decision
// note of every slot the subject decided. A portal user (`customer_accounts:user`) acts as
// `customer_user`, a staff user (`auth:user`) as `staff_user`; the subject is counted as the
// requester or as either slot's decider.
const APPROVALS_TABLE = 'customer_purchase_approvals'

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
  const bindingOf = (request: PrivacyRequest) => (request.subject?.kind === PORTAL_USER.subjectKind ? PORTAL_USER : STAFF_USER)

  return {
    async findSubjects(scope, lookup) {
      const [portalSubjects, staffSubjects] = await Promise.all([
        portal.findSubjects(scope, lookup),
        staff.findSubjects(scope, lookup),
      ])
      return [...portalSubjects, ...staffSubjects]
    },
    countSubject: (request) => (bindingOf(request) === PORTAL_USER ? portal : staff).countSubject(request),
    exportSubject: async () => ({ sections: [] }),
    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const erase = async (ownerTx?: EntityManager): Promise<PrivacyEraseResult> => {
        const ownerEm = ownerTx ?? em
        const binding = bindingOf(request)
        const retained = await retentionFor(ownerEm, binding).eraseSubject(request, opts)
        const subjectId = request.subject?.id
        if (!subjectId || !request.scope.tenantId || retained.blockers?.length || !retained.retained?.length) {
          return retained
        }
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
      const withReceipt = opts.dryRun ? undefined : opts.execution?.withReceipt
      return withReceipt ? withReceipt('erase', erase) : erase()
    },
  }
}
