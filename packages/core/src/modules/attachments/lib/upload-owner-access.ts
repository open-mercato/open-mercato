import type { EntityManager, EntityName } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveEntityAclRequirement } from '@open-mercato/core/modules/entities/lib/entityAcl'
import {
  createKyselyIdQueryRunner,
  createRecordAccess,
  getRecordAccess,
} from '@open-mercato/shared/lib/access/facade'
import { buildAccessSubject } from '@open-mercato/shared/lib/access/subject'
import type { AccessScopeQueryHook, AccessSubject, RowAccessDecision } from '@open-mercato/shared/lib/access/types'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { z } from 'zod'
import { throwAttachmentAccessError } from './access-errors'
import type { AttachmentAssignment } from './metadata'

const CUSTOMER_ENTITY = 'customers:customer_entity'
const DEAL_ENTITY = 'customers:customer_deal'
const ORDER_ENTITY = 'sales:sales_order'
const ownerIdSchema = z.string().uuid()

type OwnerScope = { tenantId: string; organizationId: string }
type ScopedOwner = OwnerScope & { id: string; deletedAt: Date | null }
type CustomerOwner = ScopedOwner & { kind: 'person' | 'company' }
type WriteCapableQueryHook = AccessScopeQueryHook & {
  decideWrite?: (entityId: string, subject: AccessSubject) => Promise<RowAccessDecision>
}

async function assertWritableByRecordAccess(
  recordAccess: ReturnType<typeof getRecordAccess>,
  em: EntityManager,
  entityId: string,
  subject: AccessSubject | null | undefined,
  ids: readonly string[],
): Promise<boolean> {
  const queryHook = recordAccess.queryHook as WriteCapableQueryHook | null
  if (!queryHook || !queryHook.governs(entityId)) return true
  if (!await recordAccess.assertReadable(entityId, subject, ids)) return false
  if (typeof queryHook.decideWrite === 'function') {
    const writeAccess = createRecordAccess({
      queryHook: {
        governs: (target) => queryHook.governs(target),
        decide: (target, nextSubject) => queryHook.decideWrite!(target, nextSubject),
      },
      runIdQuery: createKyselyIdQueryRunner(() => em),
    })
    return writeAccess.assertReadable(entityId, subject, ids)
  }
  return true
}

export async function assertUploadOwnerAccess(input: {
  auth: NonNullable<AuthContext>
  container: AwilixContainer
  em: EntityManager
  scope: OwnerScope
  owners: readonly AttachmentAssignment[]
}): Promise<void> {
  const { auth, container, em, scope } = input
  const customerIds = new Set<string>()
  const dealIds = new Set<string>()
  const orderIds = new Set<string>()
  for (const { type, id } of input.owners) {
    if (type !== CUSTOMER_ENTITY && type !== DEAL_ENTITY && type !== ORDER_ENTITY) continue
    if (!ownerIdSchema.safeParse(id).success) return throwAttachmentAccessError(403)
    const ids = type === CUSTOMER_ENTITY ? customerIds : type === DEAL_ENTITY ? dealIds : orderIds
    ids.add(id.toLowerCase())
  }
  if (!customerIds.size && !dealIds.size && !orderIds.size) return

  const rbac = tryResolve<RbacService>(container, 'rbacService')
  if (!rbac) return throwAttachmentAccessError(403)
  const recordAccess = getRecordAccess(container)

  if (customerIds.size) {
    const entity = tryResolve<EntityName<CustomerOwner>>(container, 'CustomerEntity')
    if (!entity) return throwAttachmentAccessError(403)
    const ids = [...customerIds]
    const owners = await findWithDecryption<CustomerOwner>(em, entity, { ...scope, id: { $in: ids }, deletedAt: null },
      { fields: ['id', 'kind'] }, scope)
    if (owners.length !== ids.length) return throwAttachmentAccessError(403)
    const features = new Set<string>()
    for (const owner of owners) {
      if (owner.kind === 'person') features.add('customers.people.manage')
      else if (owner.kind === 'company') features.add('customers.companies.manage')
      else return throwAttachmentAccessError(403)
    }
    const requiredFeatures = [...features]
    const subject = buildAccessSubject({ auth, requiredFeatures, effectiveOrganizationId: scope.organizationId })
    if (!await rbac.userHasAllFeatures(auth.sub, requiredFeatures, scope)
      || !await assertWritableByRecordAccess(recordAccess, em, CUSTOMER_ENTITY, subject, ids)) return throwAttachmentAccessError(403)
  }

  if (dealIds.size) {
    const entity = tryResolve<EntityName<ScopedOwner>>(container, 'CustomerDeal')
    const requiredFeatures = resolveEntityAclRequirement(DEAL_ENTITY)?.manage
    if (!entity || !requiredFeatures?.length) return throwAttachmentAccessError(403)
    const ids = [...dealIds]
    const subject = buildAccessSubject({ auth, requiredFeatures, effectiveOrganizationId: scope.organizationId })
    if (!await rbac.userHasAllFeatures(auth.sub, [...requiredFeatures], scope)
      || !await assertWritableByRecordAccess(recordAccess, em, DEAL_ENTITY, subject, ids)) return throwAttachmentAccessError(403)
    const owners = await findWithDecryption<ScopedOwner>(em, entity, { ...scope, id: { $in: ids }, deletedAt: null },
      { fields: ['id'] }, scope)
    if (owners.length !== ids.length) return throwAttachmentAccessError(403)
  }

  if (orderIds.size) {
    const entity = tryResolve<EntityName<ScopedOwner>>(container, 'SalesOrder')
    const requiredFeatures = resolveEntityAclRequirement(ORDER_ENTITY)?.manage
    if (!entity || !requiredFeatures?.length) return throwAttachmentAccessError(403)
    const ids = [...orderIds]
    const subject = buildAccessSubject({ auth, requiredFeatures, effectiveOrganizationId: scope.organizationId })
    if (!await rbac.userHasAllFeatures(auth.sub, [...requiredFeatures], scope)
      || !await assertWritableByRecordAccess(recordAccess, em, ORDER_ENTITY, subject, ids)) return throwAttachmentAccessError(403)
    const owners = await findWithDecryption<ScopedOwner>(em, entity, { ...scope, id: { $in: ids }, deletedAt: null },
      { fields: ['id'] }, scope)
    if (owners.length !== ids.length) return throwAttachmentAccessError(403)
  }
}
