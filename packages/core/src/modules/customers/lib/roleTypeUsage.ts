import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ensureDictionaryEntry } from '../commands/shared'
import { CustomerDictionaryEntry, CustomerEntityRole, CustomerPersonCompanyRole } from '../data/entities'
import { CUSTOMER_ROLE_TYPE_KIND, DEFAULT_CUSTOMER_ROLE_TYPES, PERSON_COMPANY_ROLE_KIND } from './customerRoleTypes'
import { resolveDealTypeOrganizationChain } from './dealTypes'

export type RoleTypeUsage = {
  total: number
  ownerAssignments: number
  relationshipAssignments: number
}

type RoleTypeUsageEntry = {
  organizationId: string
  value: string
}

function getUsageKey(organizationId: string, value: string) {
  return `${organizationId}::${value}`
}

async function loadOrganizationScopeMap(
  em: EntityManager,
  tenantId: string,
  organizationIds: string[],
): Promise<Map<string, string[]>> {
  const uniqueOrgIds = Array.from(new Set(organizationIds.filter((value) => value.trim().length > 0)))
  if (uniqueOrgIds.length === 0) return new Map()

  const organizationFilter: FilterQuery<Organization> = {
    tenant: tenantId,
    id: { $in: uniqueOrgIds },
    deletedAt: null,
  }
  const organizations = await findWithDecryption(
    em,
    Organization,
    organizationFilter,
    { fields: ['id', 'descendantIds'] },
    { tenantId, organizationId: null },
  )

  const scopeMap = new Map<string, string[]>()
  organizations.forEach((organization) => {
    const scopeIds = new Set<string>([String(organization.id)])
    if (Array.isArray(organization.descendantIds)) {
      organization.descendantIds.forEach((descendantId) => {
        if (typeof descendantId === 'string' && descendantId.trim().length > 0) {
          scopeIds.add(descendantId.trim())
        }
      })
    }
    scopeMap.set(String(organization.id), Array.from(scopeIds))
  })

  uniqueOrgIds.forEach((organizationId) => {
    if (!scopeMap.has(organizationId)) {
      scopeMap.set(organizationId, [organizationId])
    }
  })

  return scopeMap
}

export async function loadRoleTypeUsageMap(
  em: EntityManager,
  params: {
    tenantId: string
    kind: string
    entries: RoleTypeUsageEntry[]
  },
): Promise<Map<string, RoleTypeUsage>> {
  const normalizedEntries = Array.from(
    new Map(
      params.entries
        .map((entry) => {
          const organizationId = entry.organizationId.trim()
          const value = entry.value.trim()
          if (!organizationId || !value) return null
          return [getUsageKey(organizationId, value), { organizationId, value }] as const
        })
        .filter((entry): entry is readonly [string, RoleTypeUsageEntry] => entry !== null),
    ).values(),
  )

  if (normalizedEntries.length === 0) return new Map()

  // Staff assignments made before the staff dictionary was used still take their label from the
  // contact dictionary, so contact roles count both; staff role types never label a contact.
  const countsRelationships = params.kind !== CUSTOMER_ROLE_TYPE_KIND

  const scopeMap = await loadOrganizationScopeMap(
    em,
    params.tenantId,
    normalizedEntries.map((entry) => entry.organizationId),
  )

  const usageEntries = await Promise.all(
    normalizedEntries.map(async (entry) => {
      const organizationScopeIds = scopeMap.get(entry.organizationId) ?? [entry.organizationId]
      const [ownerAssignments, relationshipAssignments] = await Promise.all([
        em.count(CustomerEntityRole, {
          tenantId: params.tenantId,
          organizationId: { $in: organizationScopeIds },
          roleType: entry.value,
        }),
        countsRelationships
          ? em.count(CustomerPersonCompanyRole, {
              tenantId: params.tenantId,
              organizationId: { $in: organizationScopeIds },
              roleValue: entry.value,
            })
          : 0,
      ])

      return [
        getUsageKey(entry.organizationId, entry.value),
        {
          total: ownerAssignments + relationshipAssignments,
          ownerAssignments,
          relationshipAssignments,
        } satisfies RoleTypeUsage,
      ] as const
    }),
  )

  return new Map(usageEntries)
}

export async function loadRoleTypeUsage(
  em: EntityManager,
  params: {
    tenantId: string
    organizationId: string
    kind: string
    value: string
  },
): Promise<RoleTypeUsage> {
  const usageMap = await loadRoleTypeUsageMap(em, {
    tenantId: params.tenantId,
    kind: params.kind,
    entries: [{ organizationId: params.organizationId, value: params.value }],
  })

  return (
    usageMap.get(getUsageKey(params.organizationId, params.value)) ?? {
      total: 0,
      ownerAssignments: 0,
      relationshipAssignments: 0,
    }
  )
}

export function resolveRoleTypeUsageKey(organizationId: string, value: string) {
  return getUsageKey(organizationId, value)
}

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
