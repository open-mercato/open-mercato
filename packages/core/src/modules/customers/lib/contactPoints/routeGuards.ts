import {
  runRouteMutationGuards, type RouteMutationGuardAuth,
} from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { AwilixContainer } from 'awilix'
import { contactPointReconcileRequestSchema } from '../../data/validators'
import {
  CONTACT_POINT_KINDS, CONTACT_POINT_RECONCILE_RESOURCE_KIND, CONTACT_POINT_RESOURCE_KIND, type ContactPointKind,
} from './constants'
import { contactPointTargetMismatch } from './errors'

export type ContactPointOperation = 'create' | 'update' | 'delete'
export type GuardedContactPoint =
  | { operation: 'create'; entityId: string; kind: ContactPointKind }
  | { operation: 'update' | 'delete'; id: string }

type RequestGuard = { container: AwilixContainer; req: Request; auth: RouteMutationGuardAuth }

async function guardedIdentity(operation: ContactPointOperation, resourceId: string | null, payload: Record<string, unknown>): Promise<GuardedContactPoint> {
  if (operation === 'create') {
    if (resourceId !== null || typeof payload.entityId !== 'string' || (payload.kind !== 'email' && payload.kind !== 'phone')) {
      throw await contactPointTargetMismatch()
    }
    return { operation, entityId: payload.entityId, kind: payload.kind }
  }
  if (!resourceId || payload.id !== resourceId) throw await contactPointTargetMismatch()
  return { operation, id: resourceId }
}

export function matchesGuardedContactPoint(guarded: GuardedContactPoint, input: Record<string, unknown>): boolean {
  return guarded.operation === 'create'
    ? guarded.entityId === input.entityId && guarded.kind === input.kind
    : guarded.id === input.id
}

export async function runContactPointGuardPass<TInput extends Record<string, unknown>>({
  container, req, auth, operation, resourceId, payload, reparse,
}: RequestGuard & {
  operation: ContactPointOperation
  resourceId: string | null
  payload: TInput
  reparse: (raw: unknown) => TInput
}) {
  const guarded = await guardedIdentity(operation, resourceId, payload)
  const pass = await runRouteMutationGuards({
    container, req, auth,
    input: { resourceKind: CONTACT_POINT_RESOURCE_KIND, operation, resourceId, mutationPayload: { ...payload } },
  })
  if (!pass.ok) return { ok: false as const, response: pass.response }
  const input = pass.modifiedPayload ? reparse(pass.modifiedPayload) : payload
  if (!matchesGuardedContactPoint(guarded, input)) throw await contactPointTargetMismatch()
  return { ok: true as const, input, guarded, runAfterSuccess: pass.runAfterSuccess }
}

export function reconcileKindsAreSubset(kinds: unknown, guardedKinds: readonly ContactPointKind[]): boolean {
  return Array.isArray(kinds) && kinds.length > 0 && kinds.every(kind => guardedKinds.includes(kind))
}

export async function runReconcileGuardPass({
  container, req, auth, parentId, entityId, kinds = [...CONTACT_POINT_KINDS],
}: RequestGuard & { parentId: string; entityId: string; kinds?: readonly ContactPointKind[] }) {
  if (parentId !== entityId) throw await contactPointTargetMismatch()
  const guardedKinds = [...kinds]
  const payload = { entityId, kinds: [...kinds] }
  const pass = await runRouteMutationGuards({
    container, req, auth,
    input: { resourceKind: CONTACT_POINT_RECONCILE_RESOURCE_KIND, operation: 'update', resourceId: parentId, mutationPayload: payload },
  })
  if (!pass.ok) return { ok: false as const, response: pass.response }
  const candidate = pass.modifiedPayload ?? payload
  if (Array.isArray(candidate.kinds) && candidate.kinds.length === 0) throw await contactPointTargetMismatch()
  const parsed = contactPointReconcileRequestSchema.parse(candidate)
  const input = { ...parsed, kinds: parsed.kinds ?? [...CONTACT_POINT_KINDS] }
  if (input.entityId !== entityId || !reconcileKindsAreSubset(input.kinds, guardedKinds)) throw await contactPointTargetMismatch()
  return { ok: true as const, input, guardedKinds: [...input.kinds], runAfterSuccess: pass.runAfterSuccess }
}
