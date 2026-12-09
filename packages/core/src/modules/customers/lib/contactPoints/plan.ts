import type { CustomerContactPoint, CustomerEntity, CustomerEntityKind } from '../../data/entities'
import { contactPointIdentityKey, projectionIdentityKey, projectionSpelling, type ContactPointIdentity } from './canonical'
import { CONTACT_POINT_KINDS, CONTACT_POINT_MAX_NON_PRIMARY_PER_KIND, type ContactPointKind } from './constants'
import { readProjection } from './projection'
import type { ContactPointPlan, ReconciliationPlan } from './types'

type PlanningRow = ContactPointIdentity & Pick<CustomerContactPoint, 'id' | 'isPrimary'>
type MutationState = {
  parentKind: CustomerEntityKind
  entityId: string
  kind: ContactPointKind
  projection: string | null
  primary: PlanningRow | null
  target: PlanningRow | null
}
type MutationRequest =
  | { op: 'create'; isPrimary?: boolean; identity: ContactPointIdentity }
  | { op: 'update'; targetId: string; isPrimary?: boolean; identity?: ContactPointIdentity }
  | { op: 'delete'; targetId: string }

export function planContactPointMutation(state: MutationState, request: MutationRequest): ContactPointPlan {
  const { primary, target, kind, parentKind, entityId, projection: before } = state
  const result: ContactPointPlan = {
    op: request.op, kind, entityId, targetId: request.op === 'create' ? null : request.targetId,
    affected: [], projection: null,
  }
  let after = before
  if (request.op === 'delete') {
    if (target?.isPrimary) after = null
  } else {
    const wasPrimary = request.op === 'update' && target?.isPrimary === true
    if (request.isPrimary === true && !wasPrimary) {
      const identity = request.identity ?? target
      if (!identity) throw new Error('[internal] Missing promoted contact point')
      after = projectionSpelling({ ...identity, parentKind, kind })
      if (primary) result.affected.push({ id: primary.id, action: 'update' })
    } else if (wasPrimary && request.isPrimary === false) {
      after = null
    } else if (wasPrimary && request.identity) {
      after = projectionSpelling({ ...request.identity, parentKind, kind })
    }
  }
  if (before !== after) result.projection = { kind, before, after }
  return result
}

export function planReconciliation(
  { parent, rows }: { parent: CustomerEntity; rows: readonly CustomerContactPoint[] },
  kinds: readonly ContactPointKind[],
): ReconciliationPlan {
  const actions: ReconciliationPlan['actions'] = []
  for (const kind of CONTACT_POINT_KINDS.filter((kind) => kinds.includes(kind))) {
    const siblings = rows.filter((row) => row.kind === kind && !row.deletedAt)
    const primary = siblings.find((row) => row.isPrimary)
    const wanted = projectionIdentityKey(kind, readProjection(parent, kind))
    if ((primary ? contactPointIdentityKey(primary) : null) === wanted) continue
    if (wanted === null) {
      if (primary) actions.push({ kind, id: primary.id, action: 'delete' })
      continue
    }
    const match = siblings.find((row) => !row.isPrimary && contactPointIdentityKey(row) === wanted)
    if (primary) actions.push({ kind, id: primary.id, action: 'update' })
    if (match) actions.push({ kind, id: match.id, action: 'update' })
    else if (!primary) actions.push({ kind, id: null, action: 'create' })
  }
  return { op: 'reconcile', entityId: parent.id, actions }
}

export function exceedsNonPrimaryLimit({ before, after }: { before: number; after: number }): boolean {
  return after > CONTACT_POINT_MAX_NON_PRIMARY_PER_KIND && after > before
}
