import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import type { RoleAcl } from '../data/entities'

export type RoleOrganizationScope = ReadonlySet<string> | null

export function roleAclHasGlobalOrganizationScope(acl: Pick<RoleAcl, 'organizationsJson'>): boolean {
  const organizations = acl.organizationsJson
  return organizations == null || (Array.isArray(organizations) && organizations.includes('__all__'))
}

export function userAclHasGlobalOrganizationScope(acl: Pick<RoleAcl, 'organizationsJson'>): boolean {
  const organizations = acl.organizationsJson
  return organizations == null || (Array.isArray(organizations) && organizations.includes('__all__'))
}

function normalizeId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export async function resolveRoleOrganizationScope(
  hierarchyService: OrganizationHierarchyService | null | undefined,
  tenantId: string | null | undefined,
  organizationId: string | null | undefined,
): Promise<RoleOrganizationScope> {
  const selectedId = normalizeId(organizationId)
  if (!selectedId) return null
  const normalizedTenantId = normalizeId(tenantId)
  if (!normalizedTenantId) return new Set()

  const ids = new Set<string>([selectedId])
  // Auth remains independently usable when Directory is disabled: exact-org
  // grants still apply, while parent-to-descendant expansion fails closed.
  if (!hierarchyService) return ids

  const ancestorIds = await hierarchyService.resolveAncestorIds({
    tenantId: normalizedTenantId,
    organizationId: selectedId,
  })
  // A registered Directory seam can prove an invalid/wrong-tenant selection.
  // Fail closed for restricted roles in that case.
  if (ancestorIds === null) return new Set()
  for (const ancestorId of ancestorIds) {
    const normalized = normalizeId(ancestorId)
    if (normalized) ids.add(normalized)
  }
  return ids
}

export function roleAclAllowsOrganization(
  acl: Pick<RoleAcl, 'organizationsJson'>,
  scope: RoleOrganizationScope,
): boolean {
  const organizations = Array.isArray(acl.organizationsJson) ? acl.organizationsJson : null
  if (organizations && organizations.length === 0) return false
  if (!scope) return true
  if (!organizations || organizations.includes('__all__')) return true
  return organizations.some((organizationId) => scope.has(organizationId))
}

/**
 * Principal eligibility — which roles may be selected as, or resolved into, an explicit share
 * target — shares the unified deny-all contract with `roleAclAllowsOrganization`: an empty
 * allowlist (`[]`) grants no organization reach, no features, and no principal eligibility (#4033).
 */
export function roleAclGrantsPrincipalOrganization(
  acl: Pick<RoleAcl, 'organizationsJson'>,
  scope: RoleOrganizationScope,
): boolean {
  return roleAclAllowsOrganization(acl, scope)
}
