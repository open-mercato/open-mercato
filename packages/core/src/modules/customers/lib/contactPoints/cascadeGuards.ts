import { isDeepStrictEqual } from 'node:util'
import { asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { CustomerEntity } from '../../data/entities'
import { CONTACT_POINT_RESOURCE_KIND, type ContactPointKind } from './constants'
import { contactPointNotFound, contactPointTargetMismatch } from './errors'
import type { ContactPointPlan, ContactPointSnapshot } from './types'

type Parent = Pick<CustomerEntity, 'id' | 'kind' | 'tenantId' | 'organizationId'>
type Operation = 'create' | 'update' | 'delete'
type Change =
  | { operation: 'create'; id: string; kind: ContactPointKind; value: string; isPrimary: boolean; type?: string | null }
  | { operation: 'update'; id: string; isPrimary?: boolean; value?: string; type?: string | null }
  | { operation: 'delete'; id: string }

const methods = { create: 'POST', update: 'PUT', delete: 'DELETE' }

async function guardCascade(
  em: EntityManager, ctx: CommandRuntimeContext, parent: Parent,
  resourceKind: string, operation: Operation, id: string, payload: Record<string, unknown>, expected?: string,
) {
  if (!ctx.auth && ctx.systemActor === true) return
  if (!ctx.auth?.sub) throw await contactPointNotFound()
  const headers = new Headers(ctx.request?.headers)
  for (const name of Array.from(headers.keys())) {
    if (name.startsWith('x-om-record-lock-') || name.startsWith('x-om-ext-optimistic-lock-')) headers.delete(name)
  }
  if (expected) headers.set(OPTIMISTIC_LOCK_HEADER_NAME, expected)
  const mutationPayload = { ...payload }
  // The parent already holds a connection. Give guard services their own identity
  // map on that transaction so concurrent cascades cannot exhaust the pool.
  const guardEm = typeof ctx.container.createScope === 'function' && em.getTransactionContext?.()
    ? em.fork({ keepTransactionContext: true, useContext: false })
    : null
  const scope = guardEm ? ctx.container.createScope().register({ em: asValue(guardEm) }) : null
  let afterCommit: (() => Promise<void>) | undefined
  onTransactionLifetimeComplete(em, async outcome => {
    try {
      // The guard keeps its scoped services for afterSuccess, even across savepoints.
      guardEm?.resetTransactionContext()
      if (outcome === 'committed') await afterCommit?.()
    } finally {
      await scope?.dispose()
    }
  })
  const pass = await runRouteMutationGuards({
    container: scope ?? ctx.container,
    auth: {
      userId: ctx.auth.sub, tenantId: parent.tenantId, organizationId: parent.organizationId,
      organizationScope: ctx.organizationScope,
    },
    req: { method: methods[operation], headers },
    input: { resourceKind, operation, resourceId: operation === 'create' ? null : id, mutationPayload },
  })
  if (!pass.ok) throw new CrudHttpError(pass.errorStatus, pass.errorBody)
  if (!isDeepStrictEqual(pass.modifiedPayload ?? mutationPayload, payload)) throw await contactPointTargetMismatch()
  afterCommit = () => pass.runAfterSuccess(id)
}

export function contactPointGuards(em: EntityManager, ctx: CommandRuntimeContext, parent: Parent) {
  const child = ({ operation, id, ...fields }: Change) =>
    guardCascade(em, ctx, parent, CONTACT_POINT_RESOURCE_KIND, operation, id,
      operation === 'create' ? { entityId: parent.id, ...fields } : { id, ...fields })

  return {
    child,
    restore(id: string, desired: ContactPointSnapshot | null | undefined, exists: boolean) {
      if (!desired || (exists && desired.deletedAt)) return child({ operation: 'delete', id })
      const { kind, value, isPrimary, type } = desired
      return exists
        ? child({ operation: 'update', id, value, isPrimary, type })
        : child({ operation: 'create', id, kind, value, isPrimary, type })
    },
    parent(projection: ContactPointPlan['projection'], expected?: string) {
      const field = projection?.kind === 'email' ? 'primaryEmail' : 'primaryPhone'
      return guardCascade(em, ctx, parent, parent.kind === 'person' ? 'customers.person' : 'customers.company',
        'update', parent.id, { id: parent.id, ...(projection && { [field]: projection.after }) }, expected)
    },
  }
}

export type ContactPointGuards = ReturnType<typeof contactPointGuards>
