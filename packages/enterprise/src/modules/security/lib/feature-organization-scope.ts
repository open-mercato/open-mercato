import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EnforcementAudience } from '../data/constants'

export type FeatureOrganizationCandidate = {
  id: string
  ancestorIds?: readonly string[] | null
}

export type FeatureOrganizationAccess = {
  unrestricted: boolean
  filterOrganizationIds: (organizations: readonly FeatureOrganizationCandidate[]) => string[]
}

export type FeatureOrganizationRbacService = {
  resolveFeatureOrganizationAccess?: (
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<FeatureOrganizationAccess>
}

export type FeatureSetList = readonly (readonly string[])[]

export function enforcementFeatureSets(audience: EnforcementAudience): FeatureSetList {
  if (audience === EnforcementAudience.PORTAL) {
    return [['security.admin.manage'], ['security.portal_mfa.manage']]
  }
  return [['security.admin.manage']]
}

function normalizeId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function normalizeAncestorIds(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  return values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

async function resolveFeatureAccessList(
  container: SoftResolver,
  userId: string,
  tenantId: string | null | undefined,
  featureSets: FeatureSetList,
): Promise<FeatureOrganizationAccess[]> {
  const normalizedUserId = normalizeId(userId)
  const normalizedTenantId = normalizeId(tenantId)
  if (!normalizedUserId || !normalizedTenantId || featureSets.length === 0) return []
  const rbacService = container.resolve('rbacService') as FeatureOrganizationRbacService | null | undefined
  if (typeof rbacService?.resolveFeatureOrganizationAccess !== 'function') {
    return []
  }
  return Promise.all(
    featureSets.map((required) =>
      rbacService.resolveFeatureOrganizationAccess!(normalizedUserId, required, { tenantId: normalizedTenantId }),
    ),
  )
}

export async function hasUnrestrictedFeatureOrganizationAccess(
  container: SoftResolver,
  userId: string,
  tenantId: string | null | undefined,
  featureSets: FeatureSetList,
): Promise<boolean> {
  const accessList = await resolveFeatureAccessList(container, userId, tenantId, featureSets)
  return accessList.some((access) => access.unrestricted)
}

export async function hasAnyFeatureOrganizationAccess(
  container: SoftResolver,
  userId: string,
  tenantId: string | null | undefined,
  featureSets: FeatureSetList,
): Promise<boolean> {
  const allowed = await resolveAllowedFeatureOrganizationIds(container, userId, tenantId, featureSets)
  return allowed === null || allowed.length > 0
}

export async function canAccessFeatureOrganization(
  container: SoftResolver,
  userId: string,
  tenantId: string | null | undefined,
  organizationId: string | null | undefined,
  featureSets: FeatureSetList,
): Promise<boolean> {
  const normalizedTenantId = normalizeId(tenantId)
  const normalizedOrganizationId = normalizeId(organizationId)
  const accessList = await resolveFeatureAccessList(container, userId, normalizedTenantId, featureSets)
  if (accessList.length === 0) return false
  const isUnrestricted = accessList.some((access) => access.unrestricted)
  if (!normalizedOrganizationId) return isUnrestricted
  if (!normalizedTenantId) return false

  const em = tryResolve<EntityManager>(container, 'em') ?? null
  let candidate: FeatureOrganizationCandidate = { id: normalizedOrganizationId, ancestorIds: [] }
  if (em) {
    const organization = await findOneWithDecryption(
      em,
      Organization,
      { id: normalizedOrganizationId, tenant: normalizedTenantId, deletedAt: null } as FilterQuery<Organization>,
      { fields: ['id', 'ancestorIds'] },
      { tenantId: normalizedTenantId, organizationId: normalizedOrganizationId },
    )
    if (!organization) return false
    candidate = {
      id: String(organization.id),
      ancestorIds: normalizeAncestorIds(organization.ancestorIds),
    }
  }

  if (isUnrestricted) return true
  return accessList.some((access) => access.filterOrganizationIds([candidate]).includes(candidate.id))
}

export async function resolveAllowedFeatureOrganizationIds(
  container: SoftResolver,
  userId: string,
  tenantId: string | null | undefined,
  featureSets: FeatureSetList,
): Promise<string[] | null> {
  const normalizedTenantId = normalizeId(tenantId)
  const accessList = await resolveFeatureAccessList(container, userId, normalizedTenantId, featureSets)
  if (accessList.length === 0) return []
  if (accessList.some((access) => access.unrestricted)) return null
  if (!normalizedTenantId) return []

  const em = container.resolve('em') as EntityManager
  const organizations = await findWithDecryption(
    em,
    Organization,
    { tenant: normalizedTenantId, deletedAt: null } as FilterQuery<Organization>,
    { fields: ['id', 'ancestorIds'] },
    { tenantId: normalizedTenantId, organizationId: null },
  )
  const candidates: FeatureOrganizationCandidate[] = organizations.map((organization) => ({
    id: String(organization.id),
    ancestorIds: normalizeAncestorIds(organization.ancestorIds),
  }))

  const allowed = new Set<string>()
  for (const access of accessList) {
    for (const id of access.filterOrganizationIds(candidates)) {
      allowed.add(id)
    }
  }
  return Array.from(allowed)
}
