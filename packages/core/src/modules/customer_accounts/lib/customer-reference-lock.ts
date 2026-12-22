import type { EntityManager } from '@mikro-orm/postgresql'
import { lockEntityReferences, lockLiveEntityReferences, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

export async function lockPortalCustomerReferences(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  ids: Array<string | null | undefined>,
): Promise<void> {
  const references = ids.filter((id): id is string => Boolean(id)).map((recordId) => ({
    ...scope, recordId, entityId: 'customers:customer_entity',
  }))
  const missing = await lockLiveEntityReferences(em, references, scopedLiveRecordCheck('customer_entities'))
  if (missing.length) throw new CrudHttpError(409, { code: 'customer_reference_changed' })
}

// No liveness check: a portal user whose CRM record is already deleted must stay editable and removable.
export async function lockStoredPortalUserReferences(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  userId: string,
  nextIds: Array<string | null | undefined> = [],
): Promise<void> {
  const [stored] = await em.execute<Array<{ person_entity_id: string | null; customer_entity_id: string | null }>>(
    'select person_entity_id, customer_entity_id from customer_users where id = ? and tenant_id = ? and organization_id = ?',
    [userId, scope.tenantId, scope.organizationId],
  )
  const ids = [stored?.person_entity_id, stored?.customer_entity_id, ...nextIds].filter((id): id is string => Boolean(id))
  await lockEntityReferences(em, ids.map((recordId) => ({
    tenantId: scope.tenantId, organizationId: scope.organizationId, recordId, entityId: 'customers:customer_entity',
  })))
}
