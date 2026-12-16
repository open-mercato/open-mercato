import { readAttachmentMetadata } from './metadata'
import type { EntityManager } from '@mikro-orm/postgresql'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { lockEntityReferences, lockLiveEntityReferences, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export type CustomerReference = { entityId: string; recordId: string }
type Scope = { tenantId: string; organizationId: string | null | undefined }
const CUSTOMER_ENTITY_ID = 'customers:customer_entity'
const PROFILE_TABLES = {
  'customers:customer_person_profile': 'customer_people',
  'customers:customer_company_profile': 'customer_companies',
} as const
const isCustomerLive = scopedLiveRecordCheck('customer_entities')

async function missingReference(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw notFound(translate('attachments.errors.customerNotFound', 'Customer not found.'))
}

async function parentIds(em: EntityManager, references: readonly CustomerReference[], scope: Scope): Promise<string[]> {
  const ids = new Set(references.filter((reference) => reference.entityId === CUSTOMER_ENTITY_ID).map((reference) => reference.recordId))
  for (const [entityId, table] of Object.entries(PROFILE_TABLES)) {
    const profileIds = [...new Set(references.filter((reference) => reference.entityId === entityId).map((reference) => reference.recordId))]
    if (!profileIds.length) continue
    const rows = await em.execute<Array<{ id: string; entity_id: string }>>(
      `select id, entity_id from ${table} where tenant_id = ? and organization_id = ? and id in (${profileIds.map(() => '?').join(', ')})`,
      [scope.tenantId, scope.organizationId, ...profileIds],
    )
    if (rows.length !== profileIds.length) return missingReference()
    for (const row of rows) ids.add(row.entity_id)
  }
  return [...ids].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

export async function lockCustomerReferences(em: EntityManager, references: readonly CustomerReference[], scope: Scope, requireLive = true): Promise<void> {
  if (!references.length) return
  if (!scope.organizationId) return missingReference()
  const ids = await parentIds(em, references, scope)
  const locks = ids.map((recordId) => ({ entityId: CUSTOMER_ENTITY_ID, recordId, tenantId: scope.tenantId, organizationId: scope.organizationId! }))
  await lockEntityReferences(em, locks)
  const currentIds = await parentIds(em, references, scope)
  if (currentIds.length !== ids.length || currentIds.some((id, index) => id !== ids[index])) return missingReference()
  if (requireLive && (await lockLiveEntityReferences(em, locks, isCustomerLive)).length) return missingReference()
}

export function collectAttachmentCustomerReferences(input: {
  entityId?: string | null
  recordId?: string | null
  assignments?: readonly { type: string; id: string }[] | null
}): CustomerReference[] {
  const references = [{ type: input.entityId, id: input.recordId }, ...(input.assignments ?? [])]
  return references.filter((reference): reference is { type: string; id: string } => Boolean(reference.id) && (reference.type === CUSTOMER_ENTITY_ID || Object.hasOwn(PROFILE_TABLES, reference.type ?? '')))
    .map((reference) => ({ entityId: reference.type, recordId: reference.id }))
}

export function attachmentCustomerReferences(record: { entityId: string; recordId: string; storageMetadata?: unknown }): CustomerReference[] {
  return collectAttachmentCustomerReferences({ entityId: record.entityId, recordId: record.recordId, assignments: readAttachmentMetadata(record.storageMetadata).assignments })
}

export function customerReferenceKey(references: readonly CustomerReference[]): string {
  return JSON.stringify([...new Set(references.map((reference) => `${reference.entityId}:${reference.recordId}`))].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)))
}
