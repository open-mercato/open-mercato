import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { lockEntityReferences, lockLiveEntityReferences, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
import type { DocumentEntityType } from '../data/validators'

const isCustomerLive = scopedLiveRecordCheck('customer_entities')

export async function lockDocumentCustomerReference(em: EntityManager, entityType: DocumentEntityType, recordId: string, scope: { tenantId: string; organizationId: string }): Promise<void> {
  if (entityType !== 'customer-person' && entityType !== 'customer-company') return
  const missing = await lockLiveEntityReferences(em, [{ entityId: 'customers:customer_entity', recordId, ...scope }], isCustomerLive)
  if (missing.length) throw new CrudHttpError(404, { error: 'documents.links.notFound' })
}

export async function lockDocumentCustomerTargets(em: EntityManager, targets: readonly { entityType: DocumentEntityType; entityId: string }[], scope: { tenantId: string; organizationId: string }): Promise<void> {
  const references = targets.filter((target) => target.entityType === 'customer-person' || target.entityType === 'customer-company')
    .map((target) => ({ entityId: 'customers:customer_entity', recordId: target.entityId, ...scope }))
  if ((await lockLiveEntityReferences(em, references, isCustomerLive)).length) throw new CrudHttpError(404, { error: 'documents.links.notFound' })
}

export async function lockExistingDocumentCustomerReferences(em: EntityManager, documentId: string, scope: { tenantId: string; organizationId: string }, targets: readonly { entityType: DocumentEntityType; entityId: string }[] = []): Promise<() => Promise<void>> {
  const load = () => em.execute<Array<{ customer_entity_id: string }>>(
    'select distinct customer_entity_id from document_entity_links where document_id = ? and tenant_id = ? and organization_id = ? and customer_entity_id is not null order by customer_entity_id',
    [documentId, scope.tenantId, scope.organizationId],
  )
  const rows = await load()
  const key = JSON.stringify(rows)
  await lockEntityReferences(em, [...rows.map((row) => ({ entityId: 'customers:customer_entity', recordId: row.customer_entity_id, ...scope })), ...targets.filter((target) => target.entityType === 'customer-person' || target.entityType === 'customer-company').map((target) => ({ entityId: 'customers:customer_entity', recordId: target.entityId, ...scope }))])
  await lockDocumentCustomerTargets(em, targets, scope)
  return async () => {
    if (JSON.stringify(await load()) !== key) throw new CrudHttpError(409, { error: 'documents.links.targetUnavailable' })
  }
}
