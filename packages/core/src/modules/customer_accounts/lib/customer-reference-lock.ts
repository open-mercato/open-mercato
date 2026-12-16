import type { EntityManager } from '@mikro-orm/postgresql'
import { lockLiveEntityReferences, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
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
