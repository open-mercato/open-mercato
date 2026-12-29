import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ensureDictionaryEntry } from '../commands/shared'
import { CustomerDictionaryEntry } from '../data/entities'
import { CUSTOMER_ROLE_TYPE_KIND, DEFAULT_CUSTOMER_ROLE_TYPES, PERSON_COMPANY_ROLE_KIND } from './customerRoleTypes'
import { resolveDealTypeOrganizationChain } from './dealTypes'
import { loadRoleTypeUsageMap, resolveRoleTypeUsageKey } from './roleTypeUsage'

/**
 * Gives an organization staff role types: the defaults when neither it nor an ancestor has any, plus
 * a copy of every contact role it owns that staff assignments already use. Existing entries stay as they are.
 */
export async function seedStaffRoleTypes(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const { tenantId, organizationId } = scope
  const chain = await resolveDealTypeOrganizationChain(em, scope)
  if (chain === null) throw new Error('[internal] Cannot resolve organization for staff role type seeding')

  const configured = await findWithDecryption(
    em,
    CustomerDictionaryEntry,
    { tenantId, organizationId: { $in: chain }, kind: CUSTOMER_ROLE_TYPE_KIND },
    {},
    scope,
  )
  const contactRoles = await findWithDecryption(
    em,
    CustomerDictionaryEntry,
    { tenantId, organizationId, kind: PERSON_COMPANY_ROLE_KIND },
    {},
    scope,
  )
  const usage = await loadRoleTypeUsageMap(em, {
    tenantId,
    kind: CUSTOMER_ROLE_TYPE_KIND,
    entries: contactRoles.map((entry) => ({ organizationId, value: entry.value })),
  })
  const usedContactRoles = contactRoles.filter(
    (entry) => (usage.get(resolveRoleTypeUsageKey(organizationId, entry.value))?.ownerAssignments ?? 0) > 0,
  )

  const taken = new Set(configured.map((entry) => entry.normalizedValue))
  const candidates = [...usedContactRoles, ...(configured.length === 0 ? DEFAULT_CUSTOMER_ROLE_TYPES : [])]
  for (const { value, label, color, icon } of candidates) {
    const normalized = value.trim().toLowerCase()
    if (taken.has(normalized)) continue
    taken.add(normalized)
    await ensureDictionaryEntry(em, { tenantId, organizationId, kind: CUSTOMER_ROLE_TYPE_KIND, value, label, color, icon })
  }
}
