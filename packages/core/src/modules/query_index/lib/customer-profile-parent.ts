import { sql, type RawBuilder } from 'kysely'

const CUSTOMER_PROFILE_ENTITY_TYPES = new Set([
  'customers:customer_person_profile',
  'customers:customer_company_profile',
])

export function isCustomerProfileEntityType(entityType: string): boolean {
  return CUSTOMER_PROFILE_ENTITY_TYPES.has(entityType)
}

export function customerProfileParentActive(profileTable: string): RawBuilder<boolean> {
  return sql<boolean>`exists (select 1 from ${sql.table('customer_entities')} as ${sql.id('parent_entity')} where ${sql.ref('parent_entity.id')} = ${sql.ref(`${profileTable}.entity_id`)} and ${sql.ref('parent_entity.tenant_id')} = ${sql.ref(`${profileTable}.tenant_id`)} and ${sql.ref('parent_entity.organization_id')} = ${sql.ref(`${profileTable}.organization_id`)} and ${sql.ref('parent_entity.deleted_at')} is null)`
}

function readScopeId(row: Record<string, unknown>, snakeKey: string, camelKey: string): string | null {
  const value = row[snakeKey] ?? row[camelKey]
  if (value === undefined || value === null) return null
  const normalized = String(value).trim()
  return normalized.length > 0 ? normalized : null
}

export type CustomerProfileScope = {
  tenantId: string | null
  organizationId: string | null
}

export function readCustomerProfileScope(row: Record<string, unknown>): CustomerProfileScope {
  return {
    tenantId: readScopeId(row, 'tenant_id', 'tenantId'),
    organizationId: readScopeId(row, 'organization_id', 'organizationId'),
  }
}

export function doesCustomerProfileParentMatchScope(
  profileRow: Record<string, unknown>,
  parentRow: Record<string, unknown>,
): boolean {
  const profileScope = readCustomerProfileScope(profileRow)
  const parentScope = readCustomerProfileScope(parentRow)
  if (!profileScope.tenantId || !parentScope.tenantId || profileScope.tenantId !== parentScope.tenantId) {
    return false
  }
  if (!profileScope.organizationId || !parentScope.organizationId || profileScope.organizationId !== parentScope.organizationId) {
    return false
  }
  return true
}
