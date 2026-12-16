import type { EntityManager } from '@mikro-orm/postgresql'

// Credit belongs to the company (spec §6.5, G11). A buyer arrives as person first, then
// company (§6.0); the credit account holder is the first company among those ids, or the
// first live id when none is a company. `customers` owns `customer_entities`: this module
// reads it by FK id with SQL through the caller's `em` (never an import of `customers` and
// never `getConnection()`, which would take a second pooled connection outside the
// caller's transaction), scoped to the tenant and organization of the credit call.
export const CUSTOMER_TABLE = 'customer_entities'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type CreditIdentityScope = { tenantId: string; organizationId: string }

export function isCustomerIdShape(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export async function resolveCompanyFirstCustomerId(
  em: EntityManager,
  customerIds: readonly string[],
  scope: CreditIdentityScope,
): Promise<string | null> {
  const candidateIds = Array.from(new Set(customerIds.filter(isCustomerIdShape)))
  if (!candidateIds.length) return null

  const placeholders = candidateIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string; kind: string | null }>>(
    `select id, kind from ${CUSTOMER_TABLE}
      where tenant_id = ? and organization_id = ? and deleted_at is null and id in (${placeholders})`,
    [scope.tenantId, scope.organizationId, ...candidateIds],
  )
  const kindById = new Map<string, string | null>()
  for (const row of rows) {
    if (typeof row.id === 'string') kindById.set(row.id.toLowerCase(), typeof row.kind === 'string' ? row.kind : null)
  }
  const liveIds = candidateIds.filter((id) => kindById.has(id.toLowerCase()))
  return liveIds.find((id) => kindById.get(id.toLowerCase()) === 'company') ?? liveIds[0] ?? null
}
