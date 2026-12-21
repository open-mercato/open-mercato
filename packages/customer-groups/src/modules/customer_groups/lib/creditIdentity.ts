import type { EntityManager } from '@mikro-orm/postgresql'

// Credit and approvals belong to the company (spec §6.5, G11). A buyer arrives as person
// first, then company (§6.0); the credit account holder is the first company among those
// ids, or the first live id when none is a company. An approval requires a company and has
// no person fallback. `customers` owns `customer_entities` and `customer_entity_roles`,
// and `customer_accounts` owns `customer_users`: this module reads them by FK id with SQL
// through the caller's `em` (never an import of those modules and never `getConnection()`,
// which would take a second pooled connection outside the caller's transaction), scoped to
// the tenant and organization of the call.
export const CUSTOMER_TABLE = 'customer_entities'
export const CUSTOMER_USERS_TABLE = 'customer_users'
export const CUSTOMER_ENTITY_ROLES_TABLE = 'customer_entity_roles'
export const ACCOUNT_MANAGER_ROLE_TYPE = 'account_manager'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type CreditIdentityScope = { tenantId: string; organizationId: string }

export function isCustomerIdShape(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

async function readLiveCustomerKinds(
  em: EntityManager,
  customerIds: readonly string[],
  scope: CreditIdentityScope,
): Promise<{ liveIds: string[]; kindById: Map<string, string | null> }> {
  const candidateIds = Array.from(new Set(customerIds.filter(isCustomerIdShape)))
  const kindById = new Map<string, string | null>()
  if (!candidateIds.length) return { liveIds: [], kindById }

  const placeholders = candidateIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string; kind: string | null }>>(
    `select id, kind from ${CUSTOMER_TABLE}
      where tenant_id = ? and organization_id = ? and deleted_at is null and id in (${placeholders})`,
    [scope.tenantId, scope.organizationId, ...candidateIds],
  )
  for (const row of rows) {
    if (typeof row.id === 'string') kindById.set(row.id.toLowerCase(), typeof row.kind === 'string' ? row.kind : null)
  }
  return { liveIds: candidateIds.filter((id) => kindById.has(id.toLowerCase())), kindById }
}

export async function resolveCompanyFirstCustomerId(
  em: EntityManager,
  customerIds: readonly string[],
  scope: CreditIdentityScope,
): Promise<string | null> {
  const { liveIds, kindById } = await readLiveCustomerKinds(em, customerIds, scope)
  return liveIds.find((id) => kindById.get(id.toLowerCase()) === 'company') ?? liveIds[0] ?? null
}

export async function resolveCompanyCustomerId(
  em: EntityManager,
  customerIds: readonly string[],
  scope: CreditIdentityScope,
): Promise<string | null> {
  const { liveIds, kindById } = await readLiveCustomerKinds(em, customerIds, scope)
  return liveIds.find((id) => kindById.get(id.toLowerCase()) === 'company') ?? null
}

export async function resolveCustomerUserCompanyId(
  em: EntityManager,
  customerUserId: string,
  scope: CreditIdentityScope,
): Promise<string | null> {
  if (!isCustomerIdShape(customerUserId)) return null
  const rows = await em.execute<Array<{ customer_entity_id: string | null }>>(
    `select customer_entity_id from ${CUSTOMER_USERS_TABLE}
      where id = ? and tenant_id = ? and organization_id = ? and deleted_at is null
      limit 1`,
    [customerUserId, scope.tenantId, scope.organizationId],
  )
  const companyId = rows[0]?.customer_entity_id
  return typeof companyId === 'string' && companyId.length > 0 ? companyId : null
}

export async function resolveAccountManagerUserId(
  em: EntityManager,
  customerId: string,
  scope: CreditIdentityScope,
): Promise<string | null> {
  const rows = await em.execute<Array<{ user_id: string | null }>>(
    `select user_id from ${CUSTOMER_ENTITY_ROLES_TABLE}
       where tenant_id = ? and organization_id = ? and entity_id = ?
         and entity_type = 'company' and role_type = '${ACCOUNT_MANAGER_ROLE_TYPE}' and deleted_at is null
       limit 1`,
    [scope.tenantId, scope.organizationId, customerId],
  )
  const userId = rows[0]?.user_id
  return typeof userId === 'string' && userId.length > 0 ? userId : null
}

export async function resolveCustomerEntityKind(
  em: EntityManager,
  customerId: string,
  scope: CreditIdentityScope,
): Promise<'company' | 'person' | null> {
  if (!isCustomerIdShape(customerId)) return null
  const rows = await em.execute<Array<{ kind: string | null }>>(
    `select kind from ${CUSTOMER_TABLE}
      where id = ? and tenant_id = ? and organization_id = ? and deleted_at is null
      limit 1`,
    [customerId, scope.tenantId, scope.organizationId],
  )
  const kind = rows[0]?.kind
  return kind === 'company' || kind === 'person' ? kind : null
}
