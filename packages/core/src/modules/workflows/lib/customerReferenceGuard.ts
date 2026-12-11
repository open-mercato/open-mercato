import { resolveAliasedTaskEntityId } from './task-entity-aliases'
import type { EntityManager } from '@mikro-orm/postgresql'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { lockEntityReferences, lockLiveEntityReferences, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export type CustomerReference = { entityId: string; recordId: string }
type Scope = { tenantId: string; organizationId: string | null | undefined }
const CUSTOMER_ENTITY_ID = 'customers:customer_entity'
const PROFILE_TABLES = {
  'customers:customer_person_profile': { table: 'customer_people', kind: 'person' },
  'customers:customer_company_profile': { table: 'customer_companies', kind: 'company' },
} as const
const isCustomerLive = scopedLiveRecordCheck('customer_entities')

async function missingReference(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw notFound(translate('workflows.errors.customerNotFound', 'Customer not found.'))
}

async function parentIds(em: EntityManager, references: readonly CustomerReference[], scope: Scope): Promise<string[]> {
  const ids = new Set(references.filter((reference) => reference.entityId === CUSTOMER_ENTITY_ID).map((reference) => reference.recordId))
  for (const [entityId, { table, kind }] of Object.entries(PROFILE_TABLES)) {
    const profileIds = [...new Set(references.filter((reference) => reference.entityId === entityId).map((reference) => reference.recordId))]
    if (!profileIds.length) continue
    const rows = await em.execute<Array<{ id: string; entity_id: string }>>(
      `select id, entity_id from ${table} where tenant_id = ? and organization_id = ? and id in (${profileIds.map(() => '?').join(', ')})`,
      [scope.tenantId, scope.organizationId, ...profileIds],
    )
    const resolved = new Map(rows.map((row) => [row.id.toLowerCase(), row.entity_id]))
    const unresolved = profileIds.filter((id) => !resolved.has(id.toLowerCase()))
    if (unresolved.length) {
      const customers = await em.execute<Array<{ id: string }>>(
        `select id from customer_entities where tenant_id = ? and organization_id = ? and kind = ? and id in (${unresolved.map(() => '?').join(', ')})`,
        [scope.tenantId, scope.organizationId, kind, ...unresolved],
      )
      for (const customer of customers) resolved.set(customer.id.toLowerCase(), customer.id)
    }
    for (const id of profileIds) {
      const parentId = resolved.get(id.toLowerCase())
      if (!parentId) return missingReference()
      ids.add(parentId)
    }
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

export function collectTaskCustomerReferences(bindings: readonly { entityType: string; entityId: string }[]): CustomerReference[] {
  return bindings.flatMap((binding) => {
    const entityId = resolveAliasedTaskEntityId(binding.entityType) ?? binding.entityType
    return entityId === CUSTOMER_ENTITY_ID || Object.hasOwn(PROFILE_TABLES, entityId)
      ? [{ entityId, recordId: binding.entityId }]
      : []
  })
}
