import type { EntityManager } from '@mikro-orm/postgresql'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

export const STAFF_TENANT_ELIGIBILITY_BATCH_SIZE = 200

export async function isStaffTenantActive(
  em: EntityManager,
  tenantId: string | null | undefined,
): Promise<boolean> {
  if (tenantId == null) return true
  const normalized = String(tenantId).trim()
  if (normalized.length === 0) return false
  const tenant = await findOneWithDecryption(
    em,
    Tenant,
    { id: normalized, isActive: true, deletedAt: null },
    { fields: ['id'], refresh: true },
  )
  return tenant !== null
}

export async function findActiveStaffTenantIds(
  em: EntityManager,
  tenantIds: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const uniqueIds = Array.from(
    new Set(
      tenantIds
        .map((id) => (id == null ? '' : String(id).trim()))
        .filter((id) => id.length > 0),
    ),
  )
  if (uniqueIds.length === 0) return new Set<string>()
  const activeIds = new Set<string>()
  for (let offset = 0; offset < uniqueIds.length; offset += STAFF_TENANT_ELIGIBILITY_BATCH_SIZE) {
    const batch = uniqueIds.slice(offset, offset + STAFF_TENANT_ELIGIBILITY_BATCH_SIZE)
    const tenants = await findWithDecryption(
      em,
      Tenant,
      { id: { $in: batch }, isActive: true, deletedAt: null },
      { fields: ['id'], refresh: true },
    )
    for (const tenant of tenants) {
      activeIds.add(String(tenant.id))
    }
  }
  return activeIds
}
