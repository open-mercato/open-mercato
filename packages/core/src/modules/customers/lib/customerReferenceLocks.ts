import type { EntityManager } from '@mikro-orm/postgresql'
import { conflict, notFound } from '@open-mercato/shared/lib/crud/errors'
import { lockLiveEntityReferences, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

type CustomerReferenceScope = { tenantId: string; organizationId: string }
type CustomerReferenceRecord = CustomerReferenceScope & {
  id: string
  entity: string | { id: string }
  updatedAt: Date | string
}

export function customerReferenceIds(linkedEntities: unknown): string[] {
  if (!Array.isArray(linkedEntities)) return []
  return linkedEntities.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return []
    const chip = entry as { type?: unknown; id?: unknown }
    return (chip.type === 'person' || chip.type === 'company') && typeof chip.id === 'string'
      ? [chip.id]
      : []
  })
}

export async function lockCustomerReferences(
  em: EntityManager,
  scope: CustomerReferenceScope,
  ids: Array<string | null | undefined>,
): Promise<void> {
  if (typeof em.isInTransaction === 'function' && !em.isInTransaction()) {
    throw new Error('[internal] customer reference locks require an active transaction')
  }
  const missing = await lockLiveEntityReferences(
    em,
    ids.filter((id): id is string => Boolean(id)).map((recordId) => ({
      tenantId: scope.tenantId, organizationId: scope.organizationId, entityId: 'customers:customer_entity', recordId,
    })),
    scopedLiveRecordCheck('customer_entities'),
  )
  if (missing.length) {
    const { translate } = await resolveTranslations()
    throw notFound(translate('customers.errors.entity_not_found', 'Entity not found'))
  }
}

export async function lockCustomerReferenceRecord(
  em: EntityManager,
  table: 'customer_interactions' | 'customer_comments' | 'customer_addresses',
  record: CustomerReferenceRecord,
  additionalIds: Array<string | null | undefined> = [],
  verifyVersion = true,
): Promise<void> {
  const entityId = typeof record.entity === 'string' ? record.entity : record.entity.id
  await lockCustomerReferences(em, record, [entityId, ...additionalIds])
  const rows = await em.execute<Array<{ entity_id: string | null; updated_at: Date | string }>>(
    `select entity_id, updated_at from ${table} where id = ? and tenant_id = ? and organization_id = ?`,
    [record.id, record.tenantId, record.organizationId],
  )
  const current = rows[0]
  if (
    !current || current.entity_id?.toLowerCase() !== entityId.toLowerCase()
    || (verifyVersion && new Date(current.updated_at).getTime() !== new Date(record.updatedAt).getTime())
  ) {
    const { translate } = await resolveTranslations()
    throw conflict(translate('customers.errors.record_changed', 'This record changed in the meantime. Refresh and try again.'))
  }
}

// A concurrent writer may legitimately change the deal's links while we wait for the lock; re-lock the new set before giving up.
const DEAL_REFERENCE_LOCK_ATTEMPTS = 3

const compareStrings = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const lockedIdSet = (rows: Array<{ id: string } & Record<string, unknown>>, column: string): string =>
  [...new Set(rows.flatMap((row) => (typeof row[column] === 'string' ? [(row[column] as string).toLowerCase()] : [])))].sort(compareStrings).join(',')

export async function lockPersonCompanyReferences(
  em: EntityManager,
  scope: CustomerReferenceScope,
  personId: string,
  additionalCompanyIds: Array<string | null | undefined> = [],
): Promise<void> {
  const readReferences = () => em.execute<Array<{ id: string; company_entity_id: string | null; updated_at: Date | string }>>(
    `select id, company_entity_id, updated_at from customer_person_company_links where person_entity_id = ? and tenant_id = ? and organization_id = ? and deleted_at is null
     union all select id, company_entity_id, updated_at from customer_people where entity_id = ? and tenant_id = ? and organization_id = ? order by id`,
    [personId, scope.tenantId, scope.organizationId, personId, scope.tenantId, scope.organizationId],
  )
  const before = await readReferences()
  await lockCustomerReferences(em, scope, [personId, ...additionalCompanyIds, ...before.map((row) => row.company_entity_id)])
  const after = await readReferences()
  if (lockedIdSet(before, 'company_entity_id') !== lockedIdSet(after, 'company_entity_id')) {
    const { translate } = await resolveTranslations()
    throw conflict(translate('customers.errors.record_changed', 'This record changed in the meantime. Refresh and try again.'))
  }
}

const heldDealReferenceIds = new WeakMap<object, Map<string, Set<string>>>()

const readDealReferences = (em: EntityManager, scope: CustomerReferenceScope, dealId: string) => em.execute<Array<{ id: string; entity_id: string }>>(
  `select link.id, link.person_entity_id as entity_id from customer_deal_people link join customer_deals deal on deal.id = link.deal_id where deal.id = ? and deal.tenant_id = ? and deal.organization_id = ?
   union all select link.id, link.company_entity_id as entity_id from customer_deal_companies link join customer_deals deal on deal.id = link.deal_id where deal.id = ? and deal.tenant_id = ? and deal.organization_id = ? order by id`,
  [dealId, scope.tenantId, scope.organizationId, dealId, scope.tenantId, scope.organizationId],
)

export async function lockDealCustomerReferences(
  em: EntityManager,
  scope: CustomerReferenceScope,
  dealId: string,
  additionalIds: Array<string | null | undefined> = [],
): Promise<void> {
  const readReferences = () => readDealReferences(em, scope, dealId)
  let before = await readReferences()
  for (let attempt = 0; attempt < DEAL_REFERENCE_LOCK_ATTEMPTS; attempt += 1) {
    const ids = [...additionalIds, ...before.map((row) => row.entity_id)]
    await lockCustomerReferences(em, scope, ids)
    const after = await readReferences()
    if (lockedIdSet(before, 'entity_id') === lockedIdSet(after, 'entity_id')) {
      const held = heldDealReferenceIds.get(em) ?? new Map<string, Set<string>>()
      held.set(dealId, new Set([...(held.get(dealId) ?? []), ...ids.flatMap((id) => (id ? [id.toLowerCase()] : []))]))
      heldDealReferenceIds.set(em, held)
      return
    }
    before = after
  }
  const { translate } = await resolveTranslations()
  throw conflict(translate('customers.errors.record_changed', 'This record changed in the meantime. Refresh and try again.'))
}

export async function assertDealReferencesHeld(em: EntityManager, scope: CustomerReferenceScope, dealId: string): Promise<void> {
  const held = heldDealReferenceIds.get(em)?.get(dealId)
  if (!held) return
  const rows = await readDealReferences(em, scope, dealId)
  if (rows.every((row) => held.has(row.entity_id.toLowerCase()))) return
  const { translate } = await resolveTranslations()
  throw conflict(translate('customers.errors.record_changed', 'This record changed in the meantime. Refresh and try again.'))
}
