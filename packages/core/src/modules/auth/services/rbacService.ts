import { invalidateStaffAuth } from '../lib/staffAuthCache'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'
import { UserAcl, RoleAcl, Role, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { isSessionBoundApiKey, resolveApiKeyRoleIds } from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { buildOrgScopeUserCacheTag, buildOrgScopeTenantCacheTag } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  authorizeFeatures,
  resolveEffectiveFeatures,
} from '@open-mercato/shared/security/featurePolicy'
import { filterGrantsByEnabledModules } from '@open-mercato/shared/security/enabledModulesRegistry'
import { hasFeature } from '@open-mercato/shared/security/features'
import { resolveRoleOrganizationScope, roleAclAllowsOrganization, roleAclHasGlobalOrganizationScope, roleAclGrantsPrincipalOrganization, userAclHasGlobalOrganizationScope } from './roleOrganizationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { runOnPrimary } from '@open-mercato/shared/lib/db/read-routing'
import type { EffectiveOrganizationResolution, ResolveEffectiveOrganizationInput } from '@open-mercato/shared/lib/access/effectiveOrganization'

const logger = createLogger('auth.rbac')

interface AclData {
  isSuperAdmin: boolean
  features: string[]
  organizations: string[] | null
}

/**
 * `tenantWide` asks for the grants that hold in every organization of the tenant:
 * grants limited to specific organizations contribute nothing. It differs from
 * `organizationId: null`, which merges the features of all roles.
 *
 * `includeDeletedOrganization` resolves a soft-deleted organization like a live
 * one. ACL lists keep the ids of deleted organizations and a deletion can be
 * undone, so grant checks must still compare grants made for them. Honoured only
 * by the loaders bound to an EntityManager.
 */
interface AclScope {
  tenantId: string | null
  organizationId: string | null
  tenantWide?: boolean
  includeDeletedOrganization?: boolean
}

const API_KEY_SUBJECT_PREFIX = 'api_key:'

function canResolveSubjectAcl(subject: string): boolean {
  if (subject.startsWith(API_KEY_SUBJECT_PREFIX)) return !subject.includes(':', API_KEY_SUBJECT_PREFIX.length)
  return !subject.includes(':')
}

function noAccessAcl(): AclData {
  return { isSuperAdmin: false, features: [], organizations: [] }
}

type DelegatedKeyOwnerResolution =
  | { bound: false; ownerId: null }
  | { bound: true; ownerId: string | null }

function resolveDelegatedKeyOwner(
  key: Pick<ApiKey, 'sessionUserId' | 'actingUserId'>,
): DelegatedKeyOwnerResolution {
  const hasSessionOwner = key.sessionUserId !== null && key.sessionUserId !== undefined
  const hasActingOwner = key.actingUserId !== null && key.actingUserId !== undefined
  if (!hasSessionOwner && !hasActingOwner) {
    return { bound: false, ownerId: null }
  }
  const sessionOwner = typeof key.sessionUserId === 'string' ? key.sessionUserId.trim() : ''
  const actingOwner = typeof key.actingUserId === 'string' ? key.actingUserId.trim() : ''
  if (hasSessionOwner && !sessionOwner) return { bound: true, ownerId: null }
  if (hasActingOwner && !actingOwner) return { bound: true, ownerId: null }
  if (sessionOwner && actingOwner && sessionOwner !== actingOwner) return { bound: true, ownerId: null }
  return { bound: true, ownerId: sessionOwner || actingOwner || null }
}

function intersectDelegatedAcl(keyAcl: AclData, ownerAcl: AclData): AclData {
  const keyFeatures = keyAcl.isSuperAdmin ? ['*'] : keyAcl.features
  const ownerFeatures = ownerAcl.isSuperAdmin ? ['*'] : ownerAcl.features
  const features = Array.from(new Set([
    ...keyFeatures.filter((feature) => hasFeature(ownerFeatures, feature)),
    ...ownerFeatures.filter((feature) => hasFeature(keyFeatures, feature)),
  ]))
  const keyOrganizations = keyAcl.isSuperAdmin || keyAcl.organizations?.includes('__all__')
    ? null : keyAcl.organizations
  const ownerOrganizations = ownerAcl.isSuperAdmin || ownerAcl.organizations?.includes('__all__')
    ? null : ownerAcl.organizations
  const organizations = keyOrganizations === null ? ownerOrganizations
    : ownerOrganizations === null ? keyOrganizations
      : keyOrganizations.filter((organizationId) => ownerOrganizations.includes(organizationId))
  return {
    isSuperAdmin: keyAcl.isSuperAdmin && ownerAcl.isSuperAdmin,
    features: organizations?.length === 0 ? [] : features,
    organizations,
  }
}

async function resolveRoleOrganizationScopeWithEntityManager(
  em: EntityManager,
  tenantId: string | null,
  organizationId: string | null,
  includeDeleted = false,
): Promise<ReadonlySet<string> | null> {
  if (!organizationId) return null
  if (!tenantId) return new Set()
  const organization = await findOneWithDecryption(
    em,
    Organization,
    {
      id: organizationId, tenant: tenantId, ...(includeDeleted ? {} : { deletedAt: null }),
    } as FilterQuery<Organization>,
    { fields: ['id', 'ancestorIds'] },
    { tenantId, organizationId },
  )
  if (!organization) return new Set()
  const ancestors = Array.isArray(organization.ancestorIds)
    ? organization.ancestorIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : []
  return new Set([organizationId, ...ancestors])
}

async function resolveRoleOrganizationScopesWithEntityManager(
  em: EntityManager,
  tenantId: string | null,
  organizationIds: readonly string[],
  includeDeleted = false,
): Promise<Map<string, ReadonlySet<string>>> {
  const uniqueIds = Array.from(new Set(organizationIds.filter((id) => typeof id === 'string' && id.length > 0)))
  const result = new Map<string, ReadonlySet<string>>()
  if (!uniqueIds.length) return result
  if (!tenantId) {
    for (const id of uniqueIds) result.set(id, new Set())
    return result
  }
  const organizations = await findWithDecryption(
    em,
    Organization,
    {
      id: { $in: uniqueIds },
      tenant: tenantId,
      ...(includeDeleted ? {} : { deletedAt: null }),
    } as FilterQuery<Organization>,
    { fields: ['id', 'ancestorIds'] },
    { tenantId, organizationId: null },
  )
  for (const organization of Array.isArray(organizations) ? organizations : []) {
    const orgId = typeof organization.id === 'string' ? organization.id : String(organization.id)
    const ancestors = Array.isArray(organization.ancestorIds)
      ? organization.ancestorIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : []
    result.set(orgId, new Set([orgId, ...ancestors]))
  }
  for (const id of uniqueIds) {
    if (!result.has(id)) result.set(id, new Set())
  }
  return result
}

function projectApiKeyRoleAcls(
  roleAcls: readonly RoleAcl[],
  roleScope: ReadonlySet<string> | null,
  evaluatedOrganizationId: string | null,
  keyOrganizationId: string | null,
  keyScope: ReadonlySet<string> | null,
  tenantWide: boolean,
): AclData {
  let isSuperAdmin = false
  const features: string[] = []
  let organizations: string[] | null = []
  let hasApplicableRestrictedRole = false
  for (const acl of roleAcls) {
    if (roleAclAllowsOrganization(acl, roleScope)) {
      isSuperAdmin = isSuperAdmin || acl.isSuperAdmin === true
      for (const feature of Array.isArray(acl.featuresJson) ? acl.featuresJson : []) {
        if (!features.includes(feature)) features.push(feature)
      }
      if (isRestrictedRoleAcl(acl)) hasApplicableRestrictedRole = true
    }
    if (organizations !== null) {
      if (
        acl.organizationsJson == null
        || acl.organizationsJson.length === 0
        || acl.organizationsJson.includes('__all__')
      ) {
        organizations = null
      } else {
        organizations = Array.from(new Set([...organizations, ...acl.organizationsJson]))
      }
    }
  }
  if (
    organizations !== null
    && evaluatedOrganizationId
    && roleScope !== null
    && roleScope.size > 0
    && hasApplicableRestrictedRole
    && !organizations.includes(evaluatedOrganizationId)
  ) {
    organizations.push(evaluatedOrganizationId)
  }
  if (keyOrganizationId) {
    organizations = organizations === null
      || organizations.some((organizationId) => keyScope?.has(organizationId))
      ? [keyOrganizationId]
      : []
    if (tenantWide) {
      isSuperAdmin = false
      features.length = 0
    }
  }
  if (isSuperAdmin && organizations !== null && !features.includes('*')) features.push('*')
  return { isSuperAdmin: isSuperAdmin && organizations === null, features, organizations }
}

function isAclData(value: unknown): value is AclData {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<AclData>
  if (typeof record.isSuperAdmin !== 'boolean') return false
  if (!Array.isArray(record.features) || record.features.some((feature) => typeof feature !== 'string')) return false
  if (record.organizations !== null && record.organizations !== undefined) {
    if (!Array.isArray(record.organizations)) return false
    if (record.organizations.some((org) => typeof org !== 'string')) return false
  }
  return true
}

function aclAllowsOrganizationScope(acl: AclData, organizationId: string | null): boolean {
  if (acl.isSuperAdmin || !acl.organizations) return true
  if (acl.organizations.includes('__all__')) return true
  if (!organizationId) return acl.organizations.length > 0
  return acl.organizations.includes(organizationId)
}

function isRestrictedRoleAcl(acl: Pick<RoleAcl, 'organizationsJson'>): boolean {
  return !roleAclHasGlobalOrganizationScope(acl)
}

function userAclAllowsOrganizationScope(
  organizations: readonly string[] | null,
  organizationScope: ReadonlySet<string> | null,
  organizationId: string | null,
): boolean {
  if (organizations === null || organizations.includes('__all__')) return true
  if (!organizationId) return organizations.length > 0
  if (organizationScope !== null) {
    return organizations.some((id) => organizationScope.has(id))
  }
  return organizations.includes(organizationId)
}

function projectUserAcl(
  acl: UserAcl,
  organizationScope: ReadonlySet<string> | null,
  organizationId: string | null,
  isHomeTenant: boolean,
): AclData {
  const globalScope = userAclHasGlobalOrganizationScope(acl)
  const organizations = acl.organizationsJson == null
    ? null
    : Array.isArray(acl.organizationsJson) ? [...acl.organizationsJson] : []
  const allowedInScope = globalScope || userAclAllowsOrganizationScope(organizations, organizationScope, organizationId)
  if (
    organizations !== null
    && organizationId
    && organizationScope !== null
    && organizationScope.size > 0
    && allowedInScope
    && !organizations.includes(organizationId)
  ) {
    organizations.push(organizationId)
  }
  const superAdmin = isHomeTenant && acl.isSuperAdmin === true
  const scopedWildcard = superAdmin && (globalScope || (organizationId !== null && allowedInScope))
  return {
    isSuperAdmin: superAdmin && globalScope,
    features: scopedWildcard ? ['*'] : Array.isArray(acl.featuresJson) ? [...acl.featuresJson] : [],
    organizations,
  }
}

function projectRoleAcls(
  roleAcls: readonly RoleAcl[],
  roleScope: ReadonlySet<string> | null,
  organizationId: string | null,
  isHomeTenant: boolean,
): AclData {
  let isSuperAdmin = false
  const features: string[] = []
  let organizations: string[] | null = []
  let hasApplicableRestrictedRole = false
  for (const acl of roleAcls) {
    if (roleAclAllowsOrganization(acl, roleScope)) {
      const superAdmin = acl.isSuperAdmin === true && isHomeTenant
      isSuperAdmin = isSuperAdmin || (superAdmin && roleAclHasGlobalOrganizationScope(acl))
      if (superAdmin && roleScope?.size && !features.includes('*')) features.push('*')
      for (const feature of Array.isArray(acl.featuresJson) ? acl.featuresJson : []) {
        if (!features.includes(feature)) features.push(feature)
      }
      if (isRestrictedRoleAcl(acl)) hasApplicableRestrictedRole = true
    }
    if (organizations !== null) {
      if (acl.organizationsJson == null || acl.organizationsJson.includes('__all__')) {
        organizations = null
      } else {
        organizations = Array.from(new Set([...organizations, ...acl.organizationsJson]))
      }
    }
  }
  if (
    organizations !== null
    && organizationId
    && roleScope
    && roleScope.size > 0
    && hasApplicableRestrictedRole
    && !organizations.includes(organizationId)
  ) {
    organizations.push(organizationId)
  }
  return { isSuperAdmin, features, organizations }
}

type FeatureOrganizationCandidate = {
  id: string
  ancestorIds?: readonly string[] | null
}

type FeatureOrganizationAccess = {
  unrestricted: boolean
  filterOrganizationIds: (organizations: readonly FeatureOrganizationCandidate[]) => string[]
}

type FeatureOrganizationRoleGrant = {
  isSuperAdmin: boolean
  featuresJson: string[] | null
  organizationsJson: string[] | null
}

type FeatureOrganizationGrants =
  | { kind: 'none' }
  | { kind: 'global_super_admin' }
  | { kind: 'api_key'; organizationId: string | null; ownerId: string | null; roleGrants: FeatureOrganizationRoleGrant[] }
  | { kind: 'user_acl'; isSuperAdmin: boolean; features: string[]; organizations: string[] | null }
  | { kind: 'roles'; roleGrants: FeatureOrganizationRoleGrant[] }

function isStringListOrNull(value: unknown): value is string[] | null {
  return value === null || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'))
}

function isFeatureOrganizationRoleGrant(value: unknown): value is FeatureOrganizationRoleGrant {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<FeatureOrganizationRoleGrant>
  return typeof record.isSuperAdmin === 'boolean'
    && isStringListOrNull(record.featuresJson)
    && isStringListOrNull(record.organizationsJson)
}

function isFeatureOrganizationGrants(value: unknown): value is FeatureOrganizationGrants {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  switch (record.kind) {
    case 'none':
    case 'global_super_admin':
      return true
    case 'api_key':
      return (record.organizationId === null || typeof record.organizationId === 'string')
        && (record.ownerId === null || typeof record.ownerId === 'string')
        && Array.isArray(record.roleGrants)
        && record.roleGrants.every(isFeatureOrganizationRoleGrant)
    case 'user_acl':
      return typeof record.isSuperAdmin === 'boolean'
        && Array.isArray(record.features)
        && record.features.every((feature) => typeof feature === 'string')
        && isStringListOrNull(record.organizations)
    case 'roles':
      return Array.isArray(record.roleGrants) && record.roleGrants.every(isFeatureOrganizationRoleGrant)
    default:
      return false
  }
}

function toFeatureOrganizationRoleGrant(
  acl: Pick<RoleAcl, 'isSuperAdmin' | 'featuresJson' | 'organizationsJson'>,
): FeatureOrganizationRoleGrant {
  return {
    isSuperAdmin: acl.isSuperAdmin === true,
    featuresJson: Array.isArray(acl.featuresJson) ? [...acl.featuresJson] : null,
    organizationsJson: Array.isArray(acl.organizationsJson) ? [...acl.organizationsJson] : null,
  }
}

function normalizeFeatureOrganizationCandidates(
  organizations: readonly FeatureOrganizationCandidate[],
): FeatureOrganizationCandidate[] {
  const normalized = new Map<string, FeatureOrganizationCandidate>()
  for (const organization of organizations) {
    const id = typeof organization.id === 'string' ? organization.id.trim() : ''
    if (!id || normalized.has(id)) continue
    const ancestorIds = Array.isArray(organization.ancestorIds)
      ? Array.from(new Set(organization.ancestorIds
        .map((ancestorId) => typeof ancestorId === 'string' ? ancestorId.trim() : '')
        .filter(Boolean)))
      : []
    normalized.set(id, { id, ancestorIds })
  }
  return Array.from(normalized.values())
}

function buildFeatureOrganizationScope(
  organization: FeatureOrganizationCandidate,
): ReadonlySet<string> {
  return new Set([organization.id, ...(organization.ancestorIds ?? [])])
}

function roleAclProvidesGlobalFeatureScope(acl: Pick<RoleAcl, 'organizationsJson'>): boolean {
  return roleAclHasGlobalOrganizationScope(acl)
}

function roleAclProvidesGlobalVisibility(
  acl: Pick<RoleAcl, 'organizationsJson'>,
  emptyOrganizationsAreUnrestricted: boolean,
): boolean {
  const organizations = Array.isArray(acl.organizationsJson) ? acl.organizationsJson : null
  if (!organizations || organizations.includes('__all__')) return true
  return emptyOrganizationsAreUnrestricted && organizations.length === 0
}

function roleAclProvidesOrganizationVisibility(
  acl: Pick<RoleAcl, 'organizationsJson'>,
  organizationScope: ReadonlySet<string>,
  emptyOrganizationsAreUnrestricted: boolean,
): boolean {
  const organizations = Array.isArray(acl.organizationsJson) ? acl.organizationsJson : null
  if (!organizations || organizations.includes('__all__')) return true
  if (organizations.length === 0) return emptyOrganizationsAreUnrestricted
  return organizations.some((organizationId) => organizationScope.has(organizationId))
}

function roleAclsAuthorizeFeatures(
  roleAcls: readonly FeatureOrganizationRoleGrant[],
  required: readonly string[],
  organization: FeatureOrganizationCandidate,
  emptyOrganizationsAreUnrestricted: boolean,
): boolean {
  const organizationScope = buildFeatureOrganizationScope(organization)
  const grantedFeatures = new Set<string>()
  let unrestricted = false
  let scopeAllowed = false

  for (const acl of roleAcls) {
    if (roleAclProvidesOrganizationVisibility(acl, organizationScope, emptyOrganizationsAreUnrestricted)) {
      scopeAllowed = true
    }
    if (!roleAclAllowsOrganization(acl, organizationScope)) continue
    unrestricted = unrestricted || acl.isSuperAdmin === true
    for (const feature of Array.isArray(acl.featuresJson) ? acl.featuresJson : []) {
      grantedFeatures.add(feature)
    }
  }

  return authorizeFeatures([...required], {
    grantedFeatures: Array.from(grantedFeatures),
    unrestricted,
    scopeAllowed: scopeAllowed || unrestricted,
  })
}

function roleAclsAuthorizeFeaturesGlobally(
  roleAcls: readonly FeatureOrganizationRoleGrant[],
  required: readonly string[],
  emptyOrganizationsAreUnrestricted: boolean,
): boolean {
  const grantedFeatures = new Set<string>()
  let unrestricted = false
  let scopeAllowed = false

  for (const acl of roleAcls) {
    if (roleAclProvidesGlobalVisibility(acl, emptyOrganizationsAreUnrestricted)) {
      scopeAllowed = true
    }
    if (!roleAclProvidesGlobalFeatureScope(acl)) continue
    unrestricted = unrestricted || acl.isSuperAdmin === true
    for (const feature of Array.isArray(acl.featuresJson) ? acl.featuresJson : []) {
      grantedFeatures.add(feature)
    }
  }

  return authorizeFeatures([...required], {
    grantedFeatures: Array.from(grantedFeatures),
    unrestricted,
    scopeAllowed: scopeAllowed || unrestricted,
  })
}

export class RbacService {
  private cacheTtlMs: number = 5 * 60 * 1000 // 5 minutes default
  private cache: CacheStrategy | null = null
  private globalSuperAdminCache = new Map<string, boolean>()

  constructor(
    private em: EntityManager,
    cache?: CacheStrategy,
    private readonly organizationHierarchyService?: OrganizationHierarchyService,
  ) {
    this.cache = cache || null
  }

  /**
   * Optional extension seam. OSS never implements it: a module that decorates or replaces
   * `rbacService` may add it to decide the effective organization of a request (cookie
   * selection, the `x-om-effective-organization` header and the route's required features).
   * `resolveFeatureCheckContext` delegates to it only when present.
   */
  resolveEffectiveOrganization?(input: ResolveEffectiveOrganizationInput): Promise<EffectiveOrganizationResolution | null>

  /**
   * Set cache TTL in milliseconds
   * @param ttlMs - Time to live in milliseconds
   */
  setCacheTtl(ttlMs: number) {
    this.cacheTtlMs = ttlMs
  }

  /** Compatibility wrapper for callers that already have both feature lists. */
  public hasAllFeatures(required: string[], granted: string[]): boolean {
    return authorizeFeatures(required, { grantedFeatures: granted })
  }

  private getCacheKey(userId: string, scope: { tenantId: string | null; organizationId: string | null }): string {
    const namespace = userId.startsWith('api_key:') ? 'rbac:delegated-v2' : 'rbac:scoped-admin-v1'
    return `${namespace}:${userId}:${scope.tenantId || 'null'}:${scope.organizationId || 'null'}`
  }

  private getUserTag(userId: string): string {
    return `rbac:user:${userId}`
  }

  private getTenantTag(tenantId: string): string {
    return `rbac:tenant:${tenantId}`
  }

  private getOrganizationTag(organizationId: string): string {
    return `rbac:org:${organizationId}`
  }

  private async getFromCache(cacheKey: string): Promise<AclData | null> {
    if (!this.cache) return null
    const cached = await this.cache.get(cacheKey)
    if (!cached) return null
    return isAclData(cached) ? cached : null
  }

  private async setCache(cacheKey: string, data: AclData, userId: string, scope: { tenantId: string | null; organizationId: string | null }, ownerId?: string | null): Promise<void> {
    if (!this.cache) return

    await this.cache.set(cacheKey, data, {
      ttl: this.cacheTtlMs,
      tags: [...this.buildCacheTags(userId, scope), ...(ownerId ? [this.getUserTag(ownerId)] : [])],
    })
  }

  private buildCacheTags(userId: string, scope: { tenantId: string | null; organizationId: string | null }): string[] {
    const tags = [
      this.getUserTag(userId),
      'rbac:all'
    ]

    if (scope.tenantId) {
      tags.push(this.getTenantTag(scope.tenantId))
      // Scoped role projections depend on the selected organization's ancestor
      // chain, so Directory hierarchy changes must evict them as well as the
      // separately cached OrganizationScope entries.
      tags.push(buildOrgScopeTenantCacheTag(scope.tenantId))
    }

    if (scope.organizationId) {
      tags.push(this.getOrganizationTag(scope.organizationId))
    }

    return tags
  }

  /**
   * Invalidates cached ACL data for a specific user across all tenants and organizations.
   * Call this when a user's roles or user-specific ACL is modified.
   *
   * @param userId - The ID of the user whose cache should be invalidated
   * @param tenantId - Optional target tenant ID so cross-tenant mutations (e.g. a superadmin
   *   editing another tenant's user ACL) also evict entries sealed under that tenant's cache namespace.
   */
  async invalidateUserCache(userId: string, tenantId?: string | null): Promise<void> {
    invalidateStaffAuth(userId)
    this.globalSuperAdminCache.delete(userId)
    // Also drop the directory OrganizationScope cache for this user. That scope's
    // accessible-org set is derived from this user's ACL/role grants, so any
    // permission change that invalidates the RBAC cache must invalidate the
    // resolved scope too. This is the missing `org-scope:user:*` caller required
    // before the cross-request scope TTL can be safely enabled (issue #2259).
    await this.deleteCacheByTags(
      [this.getUserTag(userId), buildOrgScopeUserCacheTag(userId)],
      tenantId ? [tenantId] : undefined,
    )
  }

  /**
   * Invalidates cached ACL data for all users within a specific tenant.
   * Call this when a role's ACL is modified, since roles are tenant-scoped
   * and affect all users in that tenant who have that role.
   * 
   * @param tenantId - The ID of the tenant whose cache should be invalidated
   */
  async invalidateTenantCache(tenantId: string): Promise<void> {
    invalidateStaffAuth()
    this.globalSuperAdminCache.clear()
    // Role ACL changes invalidate every user in the tenant; the resolved
    // OrganizationScope for those users derives from the same grants, so drop
    // the tenant-tagged scope entries alongside the RBAC ones (issue #2259).
    await this.deleteCacheByTags([this.getTenantTag(tenantId), buildOrgScopeTenantCacheTag(tenantId)], [tenantId])
  }

  /**
   * Invalidates cached ACL data for all users within a specific organization.
   * Call this when organization-level permissions or visibility changes.
   *
   * @param organizationId - The ID of the organization whose cache should be invalidated
   * @param tenantId - Optional target tenant ID to evict entries in that tenant's cache namespace
   */
  async invalidateOrganizationCache(organizationId: string, tenantId?: string | null): Promise<void> {
    invalidateStaffAuth()
    await this.deleteCacheByTags(
      [this.getOrganizationTag(organizationId)],
      tenantId ? [tenantId] : undefined,
    )
  }

  /**
   * Clears all cached ACL data.
   * Use this for bulk operations or system-wide ACL changes.
   */
  async invalidateAllCache(): Promise<void> {
    invalidateStaffAuth()
    this.globalSuperAdminCache.clear()
    await this.deleteCacheByTags(['rbac:all'])
  }

  private async deleteCacheByTags(tags: string[], tenantHints?: Array<string | null>): Promise<void> {
    if (!this.cache) return
    const contexts = new Set<string | null>()
    const current = getCurrentCacheTenant()
    contexts.add(current ?? null)
    contexts.add(null)
    if (Array.isArray(tenantHints)) {
      for (const hint of tenantHints) {
        contexts.add(hint ?? null)
      }
    }
    for (const ctx of contexts) {
      if (ctx === current) {
        await this.cache.deleteByTags(tags)
      } else {
        await runWithCacheTenant(ctx, async () => {
          await this.cache!.deleteByTags(tags)
        })
      }
    }
  }

  // A super-admin grant is deliberately GLOBAL: it survives every scope the
  // caller asks about, which is what lets a platform super-admin work inside a
  // customer tenant. What it must not do is survive the question of whose grant
  // it is. Both lookups below are therefore evaluated against the user's OWN
  // tenant (`users.tenant_id`), never against no tenant at all.
  //
  // Without that binding a single `user_acls` row — or a role link — stamped
  // with ANY tenant confers platform super-admin everywhere, so a row written
  // under the wrong tenant becomes a full privilege escalation with nothing in
  // the schema or the UI to show for it. `user_acls` has no organization column
  // and no uniqueness beyond its primary key, so such a row is cheap to create
  // and invisible to the tenant/organization cross-wire checks.
  //
  // This is the tenant binding `resolveCanonicalStaffAuthContext` already
  // applies when it computes `auth.isSuperAdmin` (see lib/sessionIntegrity.ts:
  // `userAclGrantsSuperAdmin` / `roleAclGrantsSuperAdmin`, both bound to the
  // user's own tenant). Before this change the two authorities disagreed:
  // session integrity would say "not a super-admin" while `loadAcl` handed the
  // same request `['*']`.
  //
  // The memo stays keyed by `userId` alone because the answer now depends only
  // on the user's own tenant, which is a property of the user — not on the scope
  // being asked about. `invalidateUserCache` therefore still clears it correctly.
  private async isGlobalSuperAdmin(
    em: EntityManager,
    userId: string,
    userTenantId: string | null,
    useCache = true,
  ): Promise<boolean> {
    if (useCache && this.globalSuperAdminCache.has(userId)) return this.globalSuperAdminCache.get(userId)!
    if (!userTenantId) {
      logger.warn('Tenant-less principal cannot receive super-admin grants; assign an owning tenant before upgrading', { userId })
      if (useCache) this.globalSuperAdminCache.set(userId, false)
      return false
    }
    const userSuper = await em.findOne(UserAcl, {
      user: userId as unknown as User,
      tenantId: userTenantId,
      isSuperAdmin: true,
      deletedAt: null,
    } as FilterQuery<UserAcl>)
    if (userSuper?.isSuperAdmin && userAclHasGlobalOrganizationScope(userSuper)) {
      if (useCache) this.globalSuperAdminCache.set(userId, true)
      return true
    }
    const links = await findWithDecryption(
      em,
      UserRole,
      // Roles that belong to the user's own tenant, as
      // `resolveCanonicalStaffAuthContext` already requires. The encryption
      // scope stays `{ null, null }` as before — this change is about which rows
      // count, not about which key decrypts them.
      {
        user: userId as unknown as User,
        deletedAt: null,
        role: { tenantId: userTenantId, deletedAt: null },
      } as FilterQuery<UserRole>,
      { populate: ['role'] },
      { tenantId: null, organizationId: null },
    )
    const linkList = Array.isArray(links) ? links : []
    if (!linkList.length) {
      if (useCache) this.globalSuperAdminCache.set(userId, false)
      return false
    }
    const roleIds = Array.from(new Set(linkList.map((link) => {
      const role = link.role
      return role?.id ? String(role.id) : null
    }).filter((id): id is string => typeof id === 'string' && id.length > 0)))
    if (!roleIds.length) {
      if (useCache) this.globalSuperAdminCache.set(userId, false)
      return false
    }
    const roleSupers = await em.find(RoleAcl, {
      isSuperAdmin: true,
      tenantId: userTenantId,
      deletedAt: null,
      role: { $in: roleIds as unknown as Role[] },
    } as FilterQuery<RoleAcl>)
    const result = roleSupers.some((roleAcl) => (
      !!roleAcl.isSuperAdmin && !isRestrictedRoleAcl(roleAcl)
    ))
    if (useCache) this.globalSuperAdminCache.set(userId, result)
    return result
  }

  /**
   * Loads the Access Control List (ACL) for a user within a given scope.
   * 
   * The ACL resolution follows this priority:
   * 1. Per-user ACL (UserAcl) - if exists, use it exclusively
   * 2. Aggregated role ACLs (RoleAcl) - combine permissions from all user's roles
   * 
   * Results are cached for performance (default 5 minutes TTL).
   * Cache is automatically invalidated when ACL-related data changes.
   * 
   * @param userId - The ID of the user
   * @param scope - The tenant and organization context for ACL evaluation
   * @returns An object containing:
   *   - isSuperAdmin: If true, user has unrestricted access to all features
   *   - features: Array of feature strings (may include wildcards like 'entities.*')
   *   - organizations: Array of organization IDs user can access, or null for all organizations
   * 
   * @example
   * const acl = await rbacService.loadAcl('user-123', { tenantId: 'tenant-1', organizationId: 'org-1' })
   * // Returns: { isSuperAdmin: false, features: ['users.view', 'entities.*'], organizations: ['org-1', 'org-2'] }
   */
  async loadAcl(userId: string, scope: AclScope): Promise<{
    isSuperAdmin: boolean
    features: string[]
    organizations: string[] | null
  }> {
    if (!canResolveSubjectAcl(userId)) return noAccessAcl()
    if (scope.tenantWide) return this.loadAclWithEntityManager(this.em.fork(), userId, scope)
    return runOnPrimary(() =>
      runWithSealedReadsKept(() => this.loadAclWithSealedReads(userId, scope), { driverOutage: true }),
    )
  }

  private async loadAclWithSealedReads(userId: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<AclData> {
    const cacheKey = this.getCacheKey(userId, scope)
    const cached = userId.startsWith('api_key:') ? null : await this.getFromCache(cacheKey)
    if (cached) return cached

    if (userId.startsWith('api_key:')) {
      const apiKeyId = userId.slice('api_key:'.length)
      const em = this.em.fork()
      const key = await em.findOne(ApiKey, { id: apiKeyId, deletedAt: null })
      if (!key || (key.expiresAt && key.expiresAt.getTime() < Date.now())) {
        const result = { isSuperAdmin: false, features: [], organizations: null }
        await this.setCache(cacheKey, result, userId, scope)
        return result
      }
      const delegatedOwner = resolveDelegatedKeyOwner(key)
      const cacheable = !isSessionBoundApiKey(key) && !delegatedOwner.bound
      if (cacheable) {
        const cachedKeyAcl = await this.getFromCache(cacheKey)
        if (cachedKeyAcl) return cachedKeyAcl
      }
      const tenantId = scope.tenantId || key.tenantId || null
      const roleIds = await resolveApiKeyRoleIds(em, key, tenantId)
      const keyOrganizationId = typeof key.organizationId === 'string' && key.organizationId.trim().length > 0
        ? key.organizationId.trim()
        : null
      const evaluatedOrganizationId = scope.organizationId || keyOrganizationId
      let isSuper = false
      const features: string[] = []
      let roleOrganizations: string[] | null = []
      let hasApplicableRestrictedRole = false
      if (tenantId && roleIds.length) {
        const roleOrganizationScope = await resolveRoleOrganizationScope(
          this.organizationHierarchyService,
          tenantId,
          evaluatedOrganizationId,
        )
        const racls = await em.find(RoleAcl, {
          tenantId,
          deletedAt: null,
          role: { $in: roleIds as unknown as Role[], deletedAt: null },
        } as FilterQuery<RoleAcl>)
        for (const acl of racls) {
          if (roleAclAllowsOrganization(acl, roleOrganizationScope)) {
            isSuper = isSuper || !!acl.isSuperAdmin
            if (Array.isArray(acl.featuresJson)) {
              for (const f of acl.featuresJson) if (!features.includes(f)) features.push(f)
            }
            if (isRestrictedRoleAcl(acl)) hasApplicableRestrictedRole = true
          }
          if (roleOrganizations !== null) {
            if (acl.organizationsJson == null || (Array.isArray(acl.organizationsJson) && acl.organizationsJson.length === 0)) {
              roleOrganizations = null
            } else if (Array.isArray(acl.organizationsJson) && acl.organizationsJson.includes('__all__')) {
              roleOrganizations = null
            } else {
              roleOrganizations = Array.from(new Set([
                ...roleOrganizations,
                ...(Array.isArray(acl.organizationsJson) ? acl.organizationsJson : []),
              ]))
            }
          }
        }
        if (
          roleOrganizations !== null
          && evaluatedOrganizationId
          && roleOrganizationScope !== null
          && roleOrganizationScope.size > 0
          && hasApplicableRestrictedRole
          && !roleOrganizations.includes(evaluatedOrganizationId)
        ) {
          roleOrganizations.push(evaluatedOrganizationId)
        }
      }
      let organizations = roleOrganizations
      if (keyOrganizationId) {
        const keyOrganizationScope = await resolveRoleOrganizationScope(
          this.organizationHierarchyService,
          tenantId,
          keyOrganizationId,
        )
        organizations = roleOrganizations === null
          || roleOrganizations.some((organizationId) => keyOrganizationScope?.has(organizationId))
          ? [keyOrganizationId]
          : []
      }
      // A role-level super-admin grant still respects the API key's effective
      // organization allowlist. Represent it as a wildcard feature whenever
      // the key is restricted so downstream super-admin shortcuts cannot
      // bypass the key or role organization bounds.
      if (isSuper && organizations !== null && !features.includes('*')) features.push('*')
      const keyAcl = { isSuperAdmin: isSuper && organizations === null, features, organizations }
      const result = await this.limitDelegatedKeyAcl(em, key, { tenantId, organizationId: evaluatedOrganizationId }, keyAcl)
      if (cacheable) await this.setCache(cacheKey, result, userId, { tenantId, organizationId: evaluatedOrganizationId }, delegatedOwner.ownerId)
      return result
    }

    // Use a forked EntityManager to avoid inheriting an aborted transaction from callers
    const em = this.em.fork()
    const user = await em.findOne(User, { id: userId })
    if (!user) {
      const result = { isSuperAdmin: false, features: [], organizations: null }
      await this.setCache(cacheKey, result, userId, scope)
      return result
    }

    // Direct user-level super-admin grants and unrestricted role-level
    // super-admin grants are global. Organization-restricted role grants are
    // deliberately excluded by isGlobalSuperAdmin and continue through the
    // scoped ACL projection below.
    //
    // The check runs AFTER the user is loaded because it is evaluated against
    // the user's own tenant — see isGlobalSuperAdmin. It reuses that load and
    // that EntityManager rather than issuing its own, so the reordering costs
    // no extra query. API-key principals never reached it and still do not:
    // their branch above has already returned.
    if (await this.isGlobalSuperAdmin(em, userId, user.tenantId ?? null)) {
      const result = { isSuperAdmin: true, features: ['*'], organizations: null }
      await this.setCache(cacheKey, result, userId, scope)
      return result
    }

    const tenantId = scope.tenantId || user.tenantId || null
    const orgId = scope.organizationId || user.organizationId || null

    if (!tenantId) {
      const result = { isSuperAdmin: false, features: [], organizations: null }
      await this.setCache(cacheKey, result, userId, scope)
      return result
    }

    // Per-user ACL first. This row REPLACES the role ACLs rather than merging
    // with them, so which row is returned decides the whole feature set. A
    // partial unique index now makes a second live row impossible
    // (`user_acls_active_unique_idx`, Migration20260828120000_auth), but the
    // ordering is stated anyway: an index can be dropped by an operator, and an
    // unordered `findOne` over a table that used to allow duplicates is exactly
    // the read this pairs with. Soft-deleted rows are excluded — a revoked
    // override must not keep answering.
    const uacl = await em.findOne(
      UserAcl,
      { user: userId as unknown as User, tenantId, deletedAt: null } as FilterQuery<UserAcl>,
      // `createdAt`/`id`, not `updatedAt`: `updated_at` is nullable and Postgres
      // sorts NULLs FIRST under DESC, so ordering by it would prefer a row that
      // was never updated. The migration's one-time collapse uses
      // `coalesce(updated_at, created_at)` because there it is picking the row
      // an operator would call current; here the only requirement is that the
      // answer not vary between requests.
      { orderBy: { createdAt: 'desc', id: 'desc' } } as const,
    )
    if (uacl) {
      const userOrganizationScope = userAclHasGlobalOrganizationScope(uacl)
        ? null
        : await resolveRoleOrganizationScope(
          this.organizationHierarchyService,
          tenantId,
          scope.organizationId,
        )
      const result = projectUserAcl(uacl, userOrganizationScope, scope.organizationId, tenantId === user.tenantId)
      await this.setCache(cacheKey, result, userId, scope)
      return result
    }

    // Aggregate role ACLs
    const links = await findWithDecryption(
      em,
      UserRole,
      {
        user: userId as unknown as User,
        deletedAt: null,
        role: { tenantId, deletedAt: null },
      } as FilterQuery<UserRole>,
      { populate: ['role'] },
      { tenantId, organizationId: orgId },
    )
    const linkList = Array.isArray(links) ? links : []
    const roleIds = linkList
      .map((link) => link.role?.id ? String(link.role.id) : null)
      .filter((roleId): roleId is string => roleId !== null)
    let isSuper = false
    const features: string[] = []
    let organizations: string[] | null = []
    let hasApplicableRestrictedRole = false
    if (roleIds.length) {
      const roleOrganizationScope = await resolveRoleOrganizationScope(
        this.organizationHierarchyService,
        tenantId,
        scope.organizationId,
      )
      const racls = await em.find(RoleAcl, {
        tenantId,
        deletedAt: null,
        role: { $in: roleIds as unknown as Role[] },
      } as FilterQuery<RoleAcl>, {})
      const roleAcls = Array.isArray(racls) ? racls : []
      for (const r of roleAcls) {
        if (roleAclAllowsOrganization(r, roleOrganizationScope)) {
          const superAdmin = r.isSuperAdmin === true && tenantId === user.tenantId
          isSuper = isSuper || (superAdmin && roleAclHasGlobalOrganizationScope(r))
          if (superAdmin && roleOrganizationScope?.size && !features.includes('*')) features.push('*')
          if (Array.isArray(r.featuresJson)) for (const f of r.featuresJson) if (!features.includes(f)) features.push(f)
          if (isRestrictedRoleAcl(r)) hasApplicableRestrictedRole = true
        }
        if (organizations !== null) {
          // For a user principal an empty allowlist is a deny-all scope (#4033), not
          // "unrestricted": it must merge to an empty set so scoped reads and deletes
          // fail closed. Only an absent allowlist or an explicit '__all__' widens to
          // every organization. (The API-key branch above deliberately differs — an
          // empty role list there means the key inherits the key's own scope.)
          if (r.organizationsJson == null) organizations = null
          else if (Array.isArray(r.organizationsJson) && r.organizationsJson.includes('__all__')) organizations = null
          else organizations = Array.from(new Set([...(organizations || []), ...r.organizationsJson]))
        }
      }
      if (
        organizations !== null
        && scope.organizationId
        && roleOrganizationScope !== null
        && roleOrganizationScope.size > 0
        && hasApplicableRestrictedRole
        && !organizations.includes(scope.organizationId)
      ) {
        organizations.push(scope.organizationId)
      }
    }
    if (organizations && orgId && !organizations.includes(orgId) && !organizations.includes('__all__')) {
      // Out-of-scope org; caller will enforce
    }
    const result = { isSuperAdmin: isSuper, features, organizations }
    await this.setCache(cacheKey, result, userId, scope)
    return result
  }

  /**
   * Cache-bypassing ACL resolution bound to a caller-supplied EntityManager.
   * Replay authorization uses this additive seam after taking its canonical
   * locks so every user, membership, role, ACL, API-key, and organization-scope
   * read observes the exact transaction that performs the mutation.
   */
  async loadAclWithEntityManager(
    em: EntityManager,
    userId: string,
    scope: AclScope,
  ): Promise<AclData> {
    if (!canResolveSubjectAcl(userId)) return noAccessAcl()
    return runOnPrimary(() =>
      runWithSealedReadsKept(() => this.loadAclWithEntityManagerAndSealedReads(em, userId, scope), { driverOutage: true }),
    )
  }

  private async loadAclWithEntityManagerAndSealedReads(
    em: EntityManager,
    userId: string,
    scope: AclScope,
  ): Promise<AclData> {
    if (userId.startsWith('api_key:')) {
      const key = await em.findOne(ApiKey, {
        id: userId.slice('api_key:'.length),
        deletedAt: null,
      })
      if (!key || (key.expiresAt && key.expiresAt.getTime() < Date.now())) {
        return { isSuperAdmin: false, features: [], organizations: null }
      }
      const tenantId = scope.tenantId || key.tenantId || null
      const roleIds = await resolveApiKeyRoleIds(em, key, tenantId)
      const keyOrganizationId = typeof key.organizationId === 'string' && key.organizationId.trim().length > 0
        ? key.organizationId.trim()
        : null
      const evaluatedOrganizationId = scope.organizationId || keyOrganizationId
      const roleScope = scope.tenantWide
        ? new Set<string>()
        : await resolveRoleOrganizationScopeWithEntityManager(em, tenantId, evaluatedOrganizationId, scope.includeDeletedOrganization)
      const roleAcls = tenantId && roleIds.length
        ? await em.find(RoleAcl, { tenantId, deletedAt: null, role: { $in: roleIds as never, deletedAt: null } } as never)
        : []
      const keyScope = keyOrganizationId
        ? await resolveRoleOrganizationScopeWithEntityManager(em, tenantId, keyOrganizationId, scope.includeDeletedOrganization)
        : null
      const keyAcl = projectApiKeyRoleAcls(
        roleAcls,
        roleScope,
        evaluatedOrganizationId,
        keyOrganizationId,
        keyScope,
        scope.tenantWide === true,
      )
      return this.limitDelegatedKeyAcl(
        em,
        key,
        { tenantId, organizationId: evaluatedOrganizationId, tenantWide: scope.tenantWide, includeDeletedOrganization: scope.includeDeletedOrganization },
        keyAcl,
        true,
      )
    }

    const user = await findOneWithDecryption(
      em, User, { id: userId }, { disableIdentityMap: true }, { tenantId: null, organizationId: null },
    )
    if (!user) return { isSuperAdmin: false, features: [], organizations: null }
    if (await this.isGlobalSuperAdmin(em, userId, user.tenantId ?? null, false)) {
      return { isSuperAdmin: true, features: ['*'], organizations: null }
    }
    const tenantId = scope.tenantId || user.tenantId || null
    const organizationId = scope.organizationId || user.organizationId || null
    if (!tenantId) return { isSuperAdmin: false, features: [], organizations: null }

    const userAcl = await em.findOne(
      UserAcl,
      { user: userId as never, tenantId, deletedAt: null } as FilterQuery<UserAcl>,
      { orderBy: { createdAt: 'desc', id: 'desc' } },
    )
    if (userAcl) {
      if (scope.tenantWide && !userAclHasGlobalOrganizationScope(userAcl)) {
        return {
          isSuperAdmin: false,
          features: [],
          organizations: Array.isArray(userAcl.organizationsJson) ? [...userAcl.organizationsJson] : [],
        }
      }
      const userOrganizationScope = userAclHasGlobalOrganizationScope(userAcl)
        ? null
        : await resolveRoleOrganizationScopeWithEntityManager(em, tenantId, scope.organizationId, scope.includeDeletedOrganization)
      return projectUserAcl(userAcl, userOrganizationScope, scope.organizationId, tenantId === user.tenantId)
    }

    const links = await findWithDecryption(
      em,
      UserRole,
      { user: userId as never, deletedAt: null, role: { tenantId, deletedAt: null } } as never,
      { populate: ['role'] },
      { tenantId, organizationId },
    )
    const roleIds = links
      .map((link) => typeof link.role === 'string' ? link.role : link.role?.id ? String(link.role.id) : null)
      .filter((roleId): roleId is string => typeof roleId === 'string' && roleId.length > 0)
    const roleAcls = roleIds.length
      ? await em.find(RoleAcl, { tenantId, deletedAt: null, role: { $in: roleIds as never, deletedAt: null } } as never)
      : []
    const roleScope = scope.tenantWide
      ? new Set<string>()
      : await resolveRoleOrganizationScopeWithEntityManager(em, tenantId, scope.organizationId, scope.includeDeletedOrganization)
    return projectRoleAcls(roleAcls, roleScope, scope.organizationId, tenantId === user.tenantId)
  }

  /**
   * Batched counterpart to `loadAclWithEntityManager`: loads the principal's
   * user/roles/ACLs once and projects them across every requested target
   * organization using a single `Organization` `$in` query. A `null` entry in
   * `organizationIds` represents the `tenantWide: true` projection.
   */
  async loadAclsForOrganizationsWithEntityManager(
    em: EntityManager,
    userId: string,
    scope: {
      tenantId: string | null
      organizationIds: readonly (string | null)[]
      includeDeletedOrganization?: boolean
    },
  ): Promise<Map<string | null, AclData>> {
    const targets = Array.from(new Set(scope.organizationIds))
    if (!targets.length) return new Map()
    if (!canResolveSubjectAcl(userId)) {
      return new Map(targets.map((target) => [target, noAccessAcl()]))
    }
    return runOnPrimary(() =>
      runWithSealedReadsKept(
        () => this.loadAclsForOrganizationsWithEntityManagerAndSealedReads(em, userId, { ...scope, organizationIds: targets }),
        { driverOutage: true },
      ),
    )
  }

  private async loadAclsForOrganizationsWithEntityManagerAndSealedReads(
    em: EntityManager,
    userId: string,
    scope: {
      tenantId: string | null
      organizationIds: readonly (string | null)[]
      includeDeletedOrganization?: boolean
    },
  ): Promise<Map<string | null, AclData>> {
    const targets = scope.organizationIds
    const nonNullOrgIds = targets.filter((id): id is string => id !== null)
    const emptyTenantAcl = (): AclData => ({ isSuperAdmin: false, features: [], organizations: null })

    if (userId.startsWith('api_key:')) {
      const key = await em.findOne(ApiKey, {
        id: userId.slice('api_key:'.length),
        deletedAt: null,
      })
      if (!key || (key.expiresAt && key.expiresAt.getTime() < Date.now())) {
        return new Map(targets.map((target) => [target, emptyTenantAcl()]))
      }
      const tenantId = scope.tenantId || key.tenantId || null
      const roleIds = await resolveApiKeyRoleIds(em, key, tenantId)
      const keyOrganizationId = typeof key.organizationId === 'string' && key.organizationId.trim().length > 0
        ? key.organizationId.trim()
        : null
      const roleAcls = tenantId && roleIds.length
        ? await em.find(RoleAcl, { tenantId, deletedAt: null, role: { $in: roleIds as never, deletedAt: null } } as never)
        : []
      const orgIdsToFetch = keyOrganizationId ? [...nonNullOrgIds, keyOrganizationId] : nonNullOrgIds
      const orgScopes = await resolveRoleOrganizationScopesWithEntityManager(
        em,
        tenantId,
        orgIdsToFetch,
        scope.includeDeletedOrganization,
      )
      const keyScope = keyOrganizationId ? (orgScopes.get(keyOrganizationId) ?? new Set<string>()) : null
      const keyAcls = new Map<string | null, AclData>()
      for (const target of targets) {
        const isTenantWide = target === null
        const evaluatedOrganizationId = target || keyOrganizationId
        const roleScope = isTenantWide
          ? new Set<string>()
          : (evaluatedOrganizationId ? (orgScopes.get(evaluatedOrganizationId) ?? new Set<string>()) : null)
        keyAcls.set(target, projectApiKeyRoleAcls(
          roleAcls,
          roleScope,
          evaluatedOrganizationId,
          keyOrganizationId,
          keyScope,
          isTenantWide,
        ))
      }
      if (!key.sessionUserId) return keyAcls
      if (!key.tenantId || key.tenantId !== tenantId) {
        return new Map(targets.map((target) => [target, noAccessAcl()]))
      }
      const owner = await findOneWithDecryption(em, User, {
        id: key.sessionUserId,
        tenantId: key.tenantId,
        deletedAt: null,
      }, undefined, { tenantId, organizationId: null })
      if (!owner) {
        return new Map(targets.map((target) => [target, noAccessAcl()]))
      }
      const ownerTargets = Array.from(new Set(targets.map((target) => (
        target === null ? null : (target || keyOrganizationId)
      ))))
      const ownerAcls = await this.loadAclsForOrganizationsWithEntityManagerAndSealedReads(em, key.sessionUserId, {
        tenantId,
        organizationIds: ownerTargets,
        includeDeletedOrganization: scope.includeDeletedOrganization,
      })
      const delegated = new Map<string | null, AclData>()
      for (const target of targets) {
        const keyAcl = keyAcls.get(target)!
        const ownerTarget = target === null ? null : (target || keyOrganizationId)
        const ownerAcl = ownerAcls.get(ownerTarget) ?? noAccessAcl()
        const intersected = intersectDelegatedAcl(keyAcl, ownerAcl)
        const evaluatedOrganizationId = target || keyOrganizationId
        delegated.set(
          target,
          evaluatedOrganizationId && intersected.organizations && !intersected.organizations.includes(evaluatedOrganizationId)
            ? { ...intersected, isSuperAdmin: false, features: [] }
            : intersected,
        )
      }
      return delegated
    }

    const user = await findOneWithDecryption(
      em, User, { id: userId }, { disableIdentityMap: true }, { tenantId: null, organizationId: null },
    )
    if (!user) return new Map(targets.map((target) => [target, emptyTenantAcl()]))
    if (await this.isGlobalSuperAdmin(em, userId, user.tenantId ?? null, false)) {
      return new Map(targets.map((target) => [target, { isSuperAdmin: true, features: ['*'], organizations: null }]))
    }
    const tenantId = scope.tenantId || user.tenantId || null
    if (!tenantId) return new Map(targets.map((target) => [target, emptyTenantAcl()]))
    const isHomeTenant = tenantId === user.tenantId

    const userAcl = await em.findOne(
      UserAcl,
      { user: userId as never, tenantId, deletedAt: null } as FilterQuery<UserAcl>,
      { orderBy: { createdAt: 'desc', id: 'desc' } },
    )
    if (userAcl) {
      const hasGlobalScope = userAclHasGlobalOrganizationScope(userAcl)
      const orgScopes = hasGlobalScope
        ? new Map<string, ReadonlySet<string>>()
        : await resolveRoleOrganizationScopesWithEntityManager(em, tenantId, nonNullOrgIds, scope.includeDeletedOrganization)
      const results = new Map<string | null, AclData>()
      for (const target of targets) {
        if (target === null && !hasGlobalScope) {
          results.set(null, {
            isSuperAdmin: false,
            features: [],
            organizations: Array.isArray(userAcl.organizationsJson) ? [...userAcl.organizationsJson] : [],
          })
          continue
        }
        const userOrganizationScope = hasGlobalScope
          ? null
          : (target ? (orgScopes.get(target) ?? new Set<string>()) : null)
        results.set(target, projectUserAcl(userAcl, userOrganizationScope, target, isHomeTenant))
      }
      return results
    }

    const links = await findWithDecryption(
      em,
      UserRole,
      { user: userId as never, deletedAt: null, role: { tenantId, deletedAt: null } } as never,
      { populate: ['role'] },
      { tenantId, organizationId: user.organizationId || null },
    )
    const roleIds = links
      .map((link) => typeof link.role === 'string' ? link.role : link.role?.id ? String(link.role.id) : null)
      .filter((roleId): roleId is string => typeof roleId === 'string' && roleId.length > 0)
    const roleAcls = roleIds.length
      ? await em.find(RoleAcl, { tenantId, deletedAt: null, role: { $in: roleIds as never, deletedAt: null } } as never)
      : []
    const orgScopes = nonNullOrgIds.length
      ? await resolveRoleOrganizationScopesWithEntityManager(em, tenantId, nonNullOrgIds, scope.includeDeletedOrganization)
      : new Map<string, ReadonlySet<string>>()
    const results = new Map<string | null, AclData>()
    for (const target of targets) {
      const roleScope = target === null
        ? new Set<string>()
        : (orgScopes.get(target) ?? new Set<string>())
      results.set(target, projectRoleAcls(roleAcls, roleScope, target, isHomeTenant))
    }
    return results
  }

  async getFeatureDecisionsForOrganizations(
    em: EntityManager,
    userId: string,
    required: readonly string[],
    scope: { tenantId: string; organizationIds: readonly string[] },
  ): Promise<Map<string, ReadonlySet<string>>> {
    const acls = await this.loadAclsForOrganizationsWithEntityManager(em, userId, scope)
    const decisions = new Map<string, ReadonlySet<string>>()
    for (const organizationId of scope.organizationIds) {
      const acl = acls.get(organizationId)
      if (!acl) continue
      const policy = {
        grantedFeatures: acl.features,
        unrestricted: acl.isSuperAdmin,
        scopeAllowed: aclAllowsOrganizationScope(acl, organizationId),
      }
      decisions.set(organizationId, new Set(required.filter((feature) => authorizeFeatures([feature], policy))))
    }
    return decisions
  }

  async userHasAllFeaturesWithEntityManager(
    em: EntityManager,
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean> {
    if (!required.length) return true
    const acl = await this.loadAclWithEntityManager(em, userId, scope)
    return authorizeFeatures(required, {
      grantedFeatures: acl.features,
      unrestricted: acl.isSuperAdmin,
      scopeAllowed: aclAllowsOrganizationScope(acl, scope.organizationId),
    })
  }

  async getGrantedFeaturesWithEntityManager(
    em: EntityManager,
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<string[]> {
    const acl = await this.loadAclWithEntityManager(em, userId, scope)
    if (acl.isSuperAdmin) return filterGrantsByEnabledModules(['*'])
    if (!aclAllowsOrganizationScope(acl, scope.organizationId)) return []
    return filterGrantsByEnabledModules(acl.features)
  }

  /**
   * Checks whether any tenant role grants a feature.
   *
   * This supports non-user runtimes such as scheduler workers that execute with
   * tenant scope but without an authenticated user.
   */
  async tenantHasFeature(
    tenantId: string | null | undefined,
    feature: string,
    opts?: { organizationId?: string | null },
  ): Promise<boolean> {
    if (!tenantId || !feature) return false

    return runOnPrimary(async () => {
      const em = this.em.fork()
      const roleOrganizationScope = await resolveRoleOrganizationScope(
        this.organizationHierarchyService,
        tenantId,
        opts?.organizationId,
      )
      const roleAcls = await em.find(RoleAcl, { tenantId, deletedAt: null } as FilterQuery<RoleAcl>, {})
      const list = Array.isArray(roleAcls) ? roleAcls : []

      for (const acl of list) {
        if (!roleAclAllowsOrganization(acl, roleOrganizationScope)) continue
        const grants = Array.isArray(acl.featuresJson) ? acl.featuresJson : []
        if (authorizeFeatures([feature], {
          grantedFeatures: grants,
          unrestricted: acl.isSuperAdmin,
        })) {
          return true
        }
      }

      return false
    })
  }

  /**
   * Checks if a user has all required features within a given scope.
   *
   * This is the primary authorization check method used throughout the application.
   * It combines feature checking with organization visibility validation.
   *
   * Authorization logic:
   * 1. No features required → always returns true
   * 2. User is super admin → always returns true
   * 3. Organization restriction check: If the user's ACL has a restricted organization list
   *    and the requested organization is not in that list → returns false
   * 4. Feature matching: User must have all required features (supports wildcards)
   *
   * @param userId - The ID of the user
   * @param required - Array of feature strings to check (e.g., ['users.view', 'users.edit'])
   * @param scope - The tenant and organization context for authorization
   * @returns true if the user has all required features and organization access, false otherwise
   *
   * @example
   * // Check if user can view and edit users
   * const canManageUsers = await rbacService.userHasAllFeatures(
   *   'user-123',
   *   ['users.view', 'users.edit'],
   *   { tenantId: 'tenant-1', organizationId: 'org-1' }
   * )
   *
   * @example
   * // Check with wildcard features
   * const canAccessEntities = await rbacService.userHasAllFeatures(
   *   'user-123',
   *   ['entities.records.view'],
   *   { tenantId: 'tenant-1', organizationId: 'org-1' }
   * )
   * // Returns true if user has 'entities.*', '*', or 'entities.records.view'
   */
  async userHasAllFeatures(userId: string, required: string[], scope: { tenantId: string | null; organizationId: string | null }): Promise<boolean> {
    if (!required.length) return true
    const acl = await this.loadAcl(userId, scope)
    return authorizeFeatures(required, {
      grantedFeatures: acl.features,
      unrestricted: acl.isSuperAdmin,
      scopeAllowed: aclAllowsOrganizationScope(acl, scope.organizationId),
    })
  }

  private async limitDelegatedKeyAcl(
    em: EntityManager,
    key: ApiKey,
    scope: AclScope,
    keyAcl: AclData,
    uncached = false,
  ): Promise<AclData> {
    const delegatedOwner = resolveDelegatedKeyOwner(key)
    if (!delegatedOwner.bound) return keyAcl
    if (!delegatedOwner.ownerId || !key.tenantId || key.tenantId !== scope.tenantId) {
      return noAccessAcl()
    }
    const owner = await findOneWithDecryption(em, User, {
      id: delegatedOwner.ownerId,
      tenantId: key.tenantId,
      deletedAt: null,
    }, undefined, scope)
    if (!owner) return noAccessAcl()
    const ownerAcl = uncached
      ? await this.loadAclWithEntityManager(em, delegatedOwner.ownerId, scope)
      : await this.loadAcl(delegatedOwner.ownerId, scope)
    const result = intersectDelegatedAcl(keyAcl, ownerAcl)
    if (scope.organizationId && result.organizations && !result.organizations.includes(scope.organizationId)) {
      return { ...result, isSuperAdmin: false, features: [] }
    }
    return result
  }

  async loadAclsForUsersWithEntityManager(
    em: EntityManager,
    userIds: readonly string[],
    scope: { tenantId: string; organizationId: string | null },
  ): Promise<Map<string, AclData>> {
    const principalIds = [...new Set(userIds)].filter((id) => !id.startsWith(API_KEY_SUBJECT_PREFIX) && canResolveSubjectAcl(id))
    if (!principalIds.length) return new Map()
    return runOnPrimary(() => runWithSealedReadsKept(async () => {
      const users = await findWithDecryption(em, User, {
        id: { $in: principalIds }, tenantId: scope.tenantId, deletedAt: null,
      }, { disableIdentityMap: true }, scope)
      if (!users.length) return new Map()
      const ownedIds = users.map((user) => user.id)
      const [overrides, memberships, roleScope] = await Promise.all([
        em.find(UserAcl, { user: { $in: ownedIds }, tenantId: scope.tenantId, deletedAt: null }, {
          orderBy: { createdAt: 'desc', id: 'desc' },
        }),
        findWithDecryption(em, UserRole, {
          user: { $in: ownedIds }, deletedAt: null, role: { tenantId: scope.tenantId, deletedAt: null },
        }, { populate: ['role'] }, scope),
        resolveRoleOrganizationScopeWithEntityManager(em, scope.tenantId, scope.organizationId),
      ])
      const roleIds = [...new Set(memberships.map((membership) => membership.role.id))]
      const roleAcls = roleIds.length ? await em.find(RoleAcl, {
        tenantId: scope.tenantId, deletedAt: null, role: { $in: roleIds, deletedAt: null },
      }) : []
      const directAcls = new Map<string, UserAcl>()
      const globalUsers = new Set<string>()
      for (const acl of overrides) {
        if (!directAcls.has(acl.user.id)) directAcls.set(acl.user.id, acl)
        if (acl.isSuperAdmin && userAclHasGlobalOrganizationScope(acl)) globalUsers.add(acl.user.id)
      }
      const aclsByRole = new Map<string, RoleAcl[]>()
      for (const acl of roleAcls) {
        const existing = aclsByRole.get(acl.role.id) ?? []
        existing.push(acl)
        aclsByRole.set(acl.role.id, existing)
      }
      const aclsByUser = new Map<string, RoleAcl[]>()
      for (const membership of memberships) {
        const acls = aclsByRole.get(membership.role.id) ?? []
        if (acls.some((acl) => acl.isSuperAdmin && roleAclHasGlobalOrganizationScope(acl))) {
          globalUsers.add(membership.user.id)
        }
        const existing = aclsByUser.get(membership.user.id) ?? []
        existing.push(...acls)
        aclsByUser.set(membership.user.id, existing)
      }
      return new Map(users.map((user) => {
        const direct = directAcls.get(user.id)
        const acl: AclData = globalUsers.has(user.id)
          ? { isSuperAdmin: true, features: ['*'], organizations: null }
          : direct ? projectUserAcl(direct, roleScope, scope.organizationId, true)
            : projectRoleAcls(aclsByUser.get(user.id) ?? [], roleScope, scope.organizationId, true)
        return [user.id, acl]
      }))
    }, { driverOutage: true }))
  }

  async filterUsersByOrganizationAccess(
    userIds: string[],
    scope: { tenantId: string; organizationId: string },
  ): Promise<string[]> {
    return this.filterUsersByScopedAcl(userIds, scope, [])
  }

  async filterUsersByOrganizationFeatures(
    userIds: string[],
    scope: { tenantId: string; organizationId: string | null },
    requiredFeatures: readonly string[],
  ): Promise<string[]> {
    if (scope.organizationId === null) {
      if (userIds.length === 0) return []
      // Use a fresh identity map so this authorization batch reads persisted ACLs independently of the caller.
      const acls = await this.loadAclsForUsersWithEntityManager(this.em.fork(), userIds, scope)
      return userIds.filter((userId) => {
        const acl = acls.get(userId)
        return acl !== undefined
          && aclAllowsOrganizationScope(acl, null)
          && authorizeFeatures(requiredFeatures, {
            grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin,
            scopeAllowed: true,
          })
      })
    }
    return this.filterUsersByScopedAcl(userIds, { ...scope, organizationId: scope.organizationId }, requiredFeatures)
  }

  private async filterUsersByScopedAcl(
    userIds: string[],
    scope: { tenantId: string; organizationId: string },
    requiredFeatures: readonly string[],
  ): Promise<string[]> {
    if (userIds.length === 0) return []
    const { tenantId, organizationId } = scope
    return runOnPrimary(() => runWithSealedReadsKept(async () => {
      // Use a fresh identity map so this authorization batch reads persisted ACLs independently of the caller.
      const em = this.em.fork()
      const users = await findWithDecryption(em, User, {
        id: { $in: userIds }, tenantId, deletedAt: null,
      }, { fields: ['id'] }, scope)
      const ownedIds = users.map((user) => user.id)
      if (ownedIds.length === 0) return []

      const [overrides, memberships, roleScope] = await Promise.all([
        em.find(UserAcl, { user: { $in: ownedIds }, tenantId, deletedAt: null }, {
          orderBy: { createdAt: 'desc', id: 'desc' },
        }),
        findWithDecryption(em, UserRole, {
          user: { $in: ownedIds }, deletedAt: null, role: { tenantId, deletedAt: null },
        }, {}, scope),
        resolveRoleOrganizationScope(this.organizationHierarchyService, tenantId, organizationId),
      ])
      const roleIds = [...new Set(memberships.map((membership) => membership.role.id))]
      const roleAcls = roleIds.length
        ? await em.find(RoleAcl, { role: { $in: roleIds }, tenantId, deletedAt: null })
        : []
      const globalRoleIds = new Set<string>()
      const eligibleRoleIds = new Set<string>()
      const featuresByRole = new Map<string, Set<string>>()
      for (const acl of roleAcls) {
        if (acl.isSuperAdmin && roleAclHasGlobalOrganizationScope(acl)) globalRoleIds.add(acl.role.id)
        if (acl.organizationsJson?.includes(organizationId) || roleAclGrantsPrincipalOrganization(acl, roleScope)) {
          eligibleRoleIds.add(acl.role.id)
        }
        if (requiredFeatures.length && roleAclAllowsOrganization(acl, roleScope)) {
          const features = featuresByRole.get(acl.role.id) ?? new Set<string>()
          for (const feature of Array.isArray(acl.featuresJson) ? acl.featuresJson : []) features.add(feature)
          if (acl.isSuperAdmin && roleScope?.size) features.add('*')
          featuresByRole.set(acl.role.id, features)
        }
      }
      const globalUsers = new Set<string>()
      const eligibleUsers = new Set<string>()
      const featuresByUser = new Map<string, Set<string>>()
      for (const membership of memberships) {
        const roleId = membership.role.id
        const userId = membership.user.id
        if (globalRoleIds.has(roleId)) globalUsers.add(userId)
        if (eligibleRoleIds.has(roleId)) eligibleUsers.add(userId)
        const roleFeatures = featuresByRole.get(roleId)
        if (roleFeatures) {
          const features = featuresByUser.get(userId) ?? new Set<string>()
          for (const feature of roleFeatures) features.add(feature)
          featuresByUser.set(userId, features)
        }
      }
      const directAcls = new Map<string, UserAcl>()
      for (const acl of overrides) {
        if (!directAcls.has(acl.user.id)) directAcls.set(acl.user.id, acl)
        if (acl.isSuperAdmin && userAclHasGlobalOrganizationScope(acl)) globalUsers.add(acl.user.id)
      }
      return ownedIds.filter((userId) => {
        if (globalUsers.has(userId)) {
          return authorizeFeatures(requiredFeatures, { grantedFeatures: ['*'], unrestricted: true })
        }
        const directAcl = directAcls.get(userId)
        if (directAcl) {
          const acl = projectUserAcl(directAcl, roleScope, organizationId, true)
          return aclAllowsOrganizationScope(acl, organizationId)
            && authorizeFeatures(requiredFeatures, { grantedFeatures: acl.features })
        }
        return eligibleUsers.has(userId)
          && authorizeFeatures(requiredFeatures, { grantedFeatures: [...(featuresByUser.get(userId) ?? [])] })
      })
    }, { driverOutage: true }))
  }

  async loadOrganizationAcls(
    userId: string,
    tenantId: string,
    organizationIds: readonly string[] | null,
  ): Promise<Map<string | null, AclData>> {
    return runOnPrimary(() =>
      runWithSealedReadsKept(() => this.loadOrganizationAclsWithSealedReads(userId, tenantId, organizationIds), { driverOutage: true }),
    )
  }

  private async loadOrganizationAclsWithSealedReads(
    userId: string,
    tenantId: string,
    organizationIds: readonly string[] | null,
  ): Promise<Map<string | null, AclData>> {
    if (organizationIds?.length === 0) return new Map()
    const organizations = await findWithDecryption(
      this.em.fork(),
      Organization,
      { tenant: tenantId, deletedAt: null, ...(organizationIds ? { id: { $in: [...organizationIds] } } : {}) },
      { fields: ['id', 'ancestorIds'] },
      { tenantId, organizationId: null },
    )
    const candidates = normalizeFeatureOrganizationCandidates(organizations)
    const scopes = organizationIds === null ? [null, ...candidates] : candidates
    return this.projectOrganizationAcls(userId, tenantId, scopes)
  }

  private async projectOrganizationAcls(
    userId: string,
    tenantId: string,
    scopes: readonly (FeatureOrganizationCandidate | null)[],
  ): Promise<Map<string | null, AclData>> {
    if (!scopes.length) return new Map()

    const grants = await this.loadFeatureOrganizationGrants(userId, tenantId)
    if (grants.kind === 'global_super_admin') {
      return new Map(scopes.map((scope) => [
        scope?.id ?? null, { isSuperAdmin: true, features: ['*'], organizations: null },
      ]))
    }
    if (grants.kind === 'none') return new Map()
    if (grants.kind === 'user_acl') {
      const hasGlobalScope = grants.organizations === null || grants.organizations.includes('__all__')
      const results = new Map<string | null, AclData>()
      for (const scope of scopes) {
        if (!scope) {
          if (hasGlobalScope) {
            results.set(null, {
              isSuperAdmin: grants.isSuperAdmin,
              features: grants.isSuperAdmin ? ['*'] : grants.features,
              organizations: grants.organizations,
            })
          }
          continue
        }
        const candidateScope = buildFeatureOrganizationScope(scope)
        if (!userAclAllowsOrganizationScope(grants.organizations, candidateScope, scope.id)) {
          continue
        }
        const projectedOrganizations = grants.organizations !== null
          && !grants.organizations.includes('__all__')
          && !grants.organizations.includes(scope.id)
          ? [...grants.organizations, scope.id]
          : grants.organizations
        results.set(scope.id, {
          isSuperAdmin: grants.isSuperAdmin && hasGlobalScope,
          features: grants.isSuperAdmin ? ['*'] : grants.features,
          organizations: projectedOrganizations,
        })
      }
      return results
    }

    const isKey = grants.kind === 'api_key'
    const keyOrganizationId = isKey ? grants.organizationId : null
    const ownerAcls = isKey && grants.ownerId
      ? await this.projectOrganizationAcls(grants.ownerId, tenantId, scopes)
      : null
    const hasGlobalVisibility = grants.roleGrants.some((acl) => roleAclProvidesGlobalVisibility(acl, isKey))
    const results = new Map<string | null, AclData>()
    for (const candidate of scopes) {
      const id = candidate?.id ?? null
      if (keyOrganizationId && id !== keyOrganizationId) continue
      const scope = candidate ? buildFeatureOrganizationScope(candidate) : null
      if (!hasGlobalVisibility && (!scope || !grants.roleGrants.some(
        (acl) => roleAclProvidesOrganizationVisibility(acl, scope, isKey),
      ))) continue

      const applicableGrants = scope
        ? grants.roleGrants.filter((acl) => roleAclAllowsOrganization(acl, scope))
        : grants.roleGrants.filter(roleAclProvidesGlobalFeatureScope)
      const features = new Set(applicableGrants.flatMap((acl) => acl.featuresJson ?? []))
      const hasSuperGrant = applicableGrants.some((acl) => acl.isSuperAdmin)
      const globallyVisible = hasGlobalVisibility && !keyOrganizationId
      const isSuperAdmin = hasSuperGrant && (!isKey || globallyVisible)
      if (isKey && hasSuperGrant && !isSuperAdmin) features.add('*')
      const acl: AclData = { isSuperAdmin, features: [...features], organizations: globallyVisible || id === null ? null : [id] }
      const ownerAcl = ownerAcls?.get(id)
      if (ownerAcl) results.set(id, intersectDelegatedAcl(acl, ownerAcl))
      else if (!ownerAcls) results.set(id, acl)
    }
    return results
  }

  async resolveFeatureOrganizationAccess(
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<FeatureOrganizationAccess> {
    return runOnPrimary(() =>
      runWithSealedReadsKept(() => this.resolveFeatureOrganizationAccessWithSealedReads(userId, required, input), { driverOutage: true }),
    )
  }

  async resolveFeatureOrganizationAccessWithEntityManager(
    em: EntityManager,
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<FeatureOrganizationAccess> {
    return runWithSealedReadsKept(
      () => this.resolveFeatureOrganizationAccessWithEmAndSealedReads(em, userId, required, input),
      { driverOutage: true },
    )
  }

  private async resolveFeatureOrganizationAccessWithEmAndSealedReads(
    em: EntityManager,
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<FeatureOrganizationAccess> {
    const allowAll = (organizations: readonly FeatureOrganizationCandidate[]) =>
      normalizeFeatureOrganizationCandidates(organizations).map((organization) => organization.id)
    const denyAll = () => []
    if (!required.length) return { unrestricted: true, filterOrganizationIds: allowAll }
    if (!input.tenantId) return { unrestricted: false, filterOrganizationIds: denyAll }

    const { grants } = await this.queryFeatureOrganizationGrantsWithEntityManager(em, userId, input.tenantId, undefined, false)
    return this.evaluateFeatureOrganizationGrants(grants, required, input, (ownerId) =>
      this.resolveFeatureOrganizationAccessWithEmAndSealedReads(em, ownerId, required, input),
    )
  }

  private async resolveFeatureOrganizationAccessWithSealedReads(
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<FeatureOrganizationAccess> {
    const allowAll = (organizations: readonly FeatureOrganizationCandidate[]) =>
      normalizeFeatureOrganizationCandidates(organizations).map((organization) => organization.id)
    const denyAll = () => []
    if (!required.length) return { unrestricted: true, filterOrganizationIds: allowAll }
    if (!input.tenantId) return { unrestricted: false, filterOrganizationIds: denyAll }

    const grants = await this.loadFeatureOrganizationGrants(userId, input.tenantId)
    return this.evaluateFeatureOrganizationGrants(grants, required, input, (ownerId) =>
      this.resolveFeatureOrganizationAccess(ownerId, required, input),
    )
  }

  private async evaluateFeatureOrganizationGrants(
    grants: FeatureOrganizationGrants,
    required: readonly string[],
    _input: { tenantId: string | null },
    resolveOwnerAccess: (ownerId: string) => Promise<FeatureOrganizationAccess>,
  ): Promise<FeatureOrganizationAccess> {
    const allowAll = (organizations: readonly FeatureOrganizationCandidate[]) =>
      normalizeFeatureOrganizationCandidates(organizations).map((organization) => organization.id)
    const denyAll = () => []
    if (grants.kind === 'none') return { unrestricted: false, filterOrganizationIds: denyAll }
    if (grants.kind === 'global_super_admin') {
      return authorizeFeatures(required, { grantedFeatures: ['*'], unrestricted: true })
        ? { unrestricted: true, filterOrganizationIds: allowAll }
        : { unrestricted: false, filterOrganizationIds: denyAll }
    }

    if (grants.kind === 'api_key') {
      const keyOrganizationId = grants.organizationId
      const ownerAccess = grants.ownerId
        ? await resolveOwnerAccess(grants.ownerId)
        : { unrestricted: true, filterOrganizationIds: allowAll }
      const unrestricted = keyOrganizationId === null
        && ownerAccess.unrestricted
        && roleAclsAuthorizeFeaturesGlobally(grants.roleGrants, required, true)
      if (unrestricted) return { unrestricted: true, filterOrganizationIds: allowAll }

      return {
        unrestricted: false,
        filterOrganizationIds: (candidates) => normalizeFeatureOrganizationCandidates(candidates)
          .filter((organization) => ownerAccess.filterOrganizationIds([organization]).length > 0)
          .filter((organization) => (
            (!keyOrganizationId || organization.id === keyOrganizationId)
            && roleAclsAuthorizeFeatures(grants.roleGrants, required, organization, true)
          ))
          .map((organization) => organization.id),
      }
    }

    if (grants.kind === 'user_acl') {
      const grantedFeatures = grants.features
      const allowedOrganizations = grants.organizations
      const hasGlobalScope = allowedOrganizations === null
        || allowedOrganizations.includes('__all__')
      const unrestricted = hasGlobalScope && authorizeFeatures([...required], {
        grantedFeatures: grants.isSuperAdmin ? ['*'] : grantedFeatures,
        unrestricted: grants.isSuperAdmin,
        scopeAllowed: true,
      })
      if (unrestricted) return { unrestricted: true, filterOrganizationIds: allowAll }

      return {
        unrestricted: false,
        filterOrganizationIds: (candidates) => normalizeFeatureOrganizationCandidates(candidates)
          .filter((organization) => {
            const candidateScope = buildFeatureOrganizationScope(organization)
            const scopeAllowed = userAclAllowsOrganizationScope(
              allowedOrganizations,
              candidateScope,
              organization.id,
            )
            return authorizeFeatures([...required], {
              grantedFeatures: grants.isSuperAdmin ? ['*'] : grantedFeatures,
              unrestricted: false,
              scopeAllowed,
            })
          })
          .map((organization) => organization.id),
      }
    }

    if (roleAclsAuthorizeFeaturesGlobally(grants.roleGrants, required, false)) {
      return { unrestricted: true, filterOrganizationIds: allowAll }
    }

    return {
      unrestricted: false,
      filterOrganizationIds: (candidates) => normalizeFeatureOrganizationCandidates(candidates)
        .filter((organization) => roleAclsAuthorizeFeatures(grants.roleGrants, required, organization, false))
        .map((organization) => organization.id),
    }
  }

  private async loadFeatureOrganizationGrants(
    userId: string,
    tenantId: string,
  ): Promise<FeatureOrganizationGrants> {
    const cacheKey = `rbac:feature-organizations:scoped-admin-v2:${userId}:${tenantId}`
    const key = userId.startsWith('api_key:')
      ? await this.em.fork().findOne(ApiKey, { id: userId.slice('api_key:'.length), deletedAt: null })
      : undefined
    const cacheable = key === undefined
      || (key !== null && !isSessionBoundApiKey(key) && !resolveDelegatedKeyOwner(key).bound)
    if (this.cache && cacheable) {
      const cached = await this.cache.get(cacheKey)
      if (isFeatureOrganizationGrants(cached)) return cached
    }
    const { grants, homeTenantId } = await this.queryFeatureOrganizationGrantsWithEntityManager(
      this.em.fork(),
      userId,
      tenantId,
      key,
      true,
    )
    if (this.cache && cacheable) {
      await this.cache.set(cacheKey, grants, {
        ttl: this.cacheTtlMs,
        tags: [
          ...this.buildCacheTags(userId, { tenantId, organizationId: null }),
          ...(homeTenantId && homeTenantId !== tenantId ? [this.getTenantTag(homeTenantId)] : []),
          ...(grants.kind === 'api_key' && grants.ownerId ? [this.getUserTag(grants.ownerId)] : []),
        ],
      })
    }
    return grants
  }

  private async queryFeatureOrganizationGrantsWithEntityManager(
    em: EntityManager,
    userId: string,
    tenantId: string,
    knownApiKey?: ApiKey | null,
    useCache = false,
  ): Promise<{ grants: FeatureOrganizationGrants; homeTenantId: string | null }> {
    if (userId.startsWith('api_key:')) {
      const apiKeyId = userId.slice('api_key:'.length)
      const key = knownApiKey === undefined
        ? await em.findOne(ApiKey, { id: apiKeyId, deletedAt: null })
        : knownApiKey
      if (
        !key
        || (key.expiresAt && key.expiresAt.getTime() < Date.now())
        || (key.tenantId && key.tenantId !== tenantId)
      ) {
        return { grants: { kind: 'none' }, homeTenantId: null }
      }

      const delegatedOwner = resolveDelegatedKeyOwner(key)
      if (delegatedOwner.bound) {
        if (!delegatedOwner.ownerId || key.tenantId !== tenantId) {
          return { grants: { kind: 'none' }, homeTenantId: null }
        }
        const owner = await findOneWithDecryption(em, User, {
          id: delegatedOwner.ownerId,
          tenantId,
          deletedAt: null,
        }, undefined, { tenantId, organizationId: null })
        if (!owner) return { grants: { kind: 'none' }, homeTenantId: null }
      }

      const roleIds = await resolveApiKeyRoleIds(em, key, tenantId)
      if (!roleIds.length) return { grants: { kind: 'none' }, homeTenantId: null }
      const roleAcls = await em.find(RoleAcl, {
        tenantId,
        deletedAt: null,
        role: { $in: roleIds, deletedAt: null },
      })
      const keyOrganizationId = typeof key.organizationId === 'string' && key.organizationId.trim().length > 0
        ? key.organizationId.trim()
        : null
      return {
        grants: {
          kind: 'api_key',
          organizationId: keyOrganizationId,
          ownerId: delegatedOwner.ownerId,
          roleGrants: roleAcls.map(toFeatureOrganizationRoleGrant),
        },
        homeTenantId: null,
      }
    }

    const user = await findOneWithDecryption(
      em, User, { id: userId }, {}, { tenantId: null, organizationId: null },
    )
    if (!user) return { grants: { kind: 'none' }, homeTenantId: null }
    const homeTenantId = user.tenantId ?? null
    if (await this.isGlobalSuperAdmin(em, userId, homeTenantId, useCache)) {
      return { grants: { kind: 'global_super_admin' }, homeTenantId }
    }

    const userAcl = await em.findOne(
      UserAcl,
      { user: userId, tenantId, deletedAt: null },
      { orderBy: { createdAt: 'desc', id: 'desc' } },
    )
    if (userAcl) {
      return {
        grants: {
          kind: 'user_acl',
          isSuperAdmin: user.tenantId === tenantId && userAcl.isSuperAdmin === true,
          features: Array.isArray(userAcl.featuresJson) ? [...userAcl.featuresJson] : [],
          organizations: Array.isArray(userAcl.organizationsJson) ? [...userAcl.organizationsJson] : null,
        },
        homeTenantId,
      }
    }

    const links = await findWithDecryption(
      em,
      UserRole,
      { user: userId, deletedAt: null, role: { tenantId, deletedAt: null } },
      { populate: ['role'] },
      { tenantId, organizationId: null },
    )
    const roleIds = Array.from(new Set(links
      .map((link) => link.role?.id)
      .filter((roleId): roleId is string => typeof roleId === 'string' && roleId.length > 0)))
    if (!roleIds.length) return { grants: { kind: 'none' }, homeTenantId }

    const roleAcls = await em.find(RoleAcl, {
      tenantId,
      deletedAt: null,
      role: { $in: roleIds, deletedAt: null },
    })
    return {
      grants: {
        kind: 'roles',
        roleGrants: roleAcls.map((acl) => ({
          ...toFeatureOrganizationRoleGrant(acl),
          isSuperAdmin: user.tenantId === tenantId && acl.isSuperAdmin === true,
        })),
      },
      homeTenantId,
    }
  }

  /**
   * Returns the user's infrastructure grant list, filtered to enabled modules.
   * The result may contain wildcards; authoritative checks must still go through
   * `authorizeFeatures` or `userHasAllFeatures` so null overrides are enforced.
   */
  async getGrantedFeatures(
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<string[]> {
    const acl = await this.loadAcl(userId, scope)
    if (acl.isSuperAdmin) return filterGrantsByEnabledModules(['*'])
    if (!aclAllowsOrganizationScope(acl, scope.organizationId)) return []
    return filterGrantsByEnabledModules(acl.features)
  }

  /** Returns concrete active feature IDs for browser capability payloads. */
  async getEffectiveFeatures(
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<string[]> {
    const acl = await this.loadAcl(userId, scope)
    if (!aclAllowsOrganizationScope(acl, scope.organizationId)) return []
    return resolveEffectiveFeatures(acl.isSuperAdmin ? ['*'] : acl.features)
  }
}
