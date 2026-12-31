import { createHash } from 'node:crypto'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { resolveApiKeyRoleIds } from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { runOnPrimary } from '@open-mercato/shared/lib/db/read-routing'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import {
  isReadHttpMethod,
  type EffectiveOrganizationResolution,
  type ResolveEffectiveOrganizationInput,
} from '@open-mercato/shared/lib/access/effectiveOrganization'
import { getConcreteFeatureIds } from '@open-mercato/shared/security/enabledModulesRegistry'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { AccessScopeGrant } from '../data/entities'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import {
  collectConcreteGrantFeatures,
  explainOrganizationsForFeature,
  explainRestrictionsForFeature,
  featureFingerprint,
  grantCoversFeature,
  grantCoversOrganization,
  hasUnrestrictedSuperAdminGrant,
  intersectFeatureLists,
  intersectOrganizationScopes,
  intersectRestrictionScopes,
  isFeatureAllowedInScope,
  isOrganizationAllowedForFeatures,
  isWildcardCarvedInScope,
  isWildcardFeature,
  normalizeRequiredFeatures,
  patternsCoverFeature,
  pickAdjustedSelection,
  resolveBaseOrganizationsForFeature,
  resolveExpandableOrganizationsForFeature,
  resolveFeatureRestrictions,
  resolveFeatureScope,
  resolveOrganizationsForFeature,
  resolveRestrictionsAcrossGrants,
  type FeatureRestrictionExplanation,
  type FeatureScopeResolution,
  type OrganizationScope,
  type ResolutionOptions,
  type ResolvedGrant,
  type RestrictionScope,
} from '../lib/resolution'
import {
  assembleResolvedGrants,
  buildDescendantIndex,
  expandWithDescendantIndex,
  hasApplicableGrantRows,
  listGrantFeatureCandidates,
  type GrantAssemblyInput,
} from '../lib/grantAssembly'
import {
  ACCESS_SCOPE_ALL_CACHE_TAG,
  buildAccessScopeDecisionTags,
  buildAccessScopeTenantCacheTag,
  buildAccessScopeUserCacheTag,
} from '../lib/cacheTags'
import type { RowAccessScope } from '../lib/rowAccess'
import { deleteAccessScopeCacheByTags, runInAccessScopeCacheTenant } from './cacheContext'

type AclScope = {
  tenantId: string | null
  organizationId: string | null
  tenantWide?: boolean
  includeDeletedOrganization?: boolean
}

type AclResult = { isSuperAdmin: boolean; features: string[]; organizations: string[] | null }

type FeatureOrganizationCandidate = { id: string; ancestorIds?: readonly string[] | null }

type FeatureOrganizationAccess = {
  unrestricted: boolean
  filterOrganizationIds: (organizations: readonly FeatureOrganizationCandidate[]) => string[]
}

export type AccessScopeSnapshot = {
  grants: ResolvedGrant[] | null
  descendants: Record<string, string[]>
  organizationOrder: string[]
}

export type FeatureAccessGrantExplanation = {
  grant: ResolvedGrant
  applies: boolean
  coversOrganization: boolean | null
}

export type FeatureAccessExplanation = {
  source: 'oss' | 'grants'
  allowed: boolean
  featureGranted: boolean
  isSuperAdmin: boolean
  replacingApplied: boolean
  organizationIds: OrganizationScope
  grants: FeatureAccessGrantExplanation[]
  restrictions: FeatureRestrictionExplanation | null
}

export type ExplainFeatureAccessInput = {
  userId: string
  tenantId: string
  feature: string
  organizationId: string | null
  organizations: readonly FeatureOrganizationCandidate[]
}

type GrantContext = {
  userId: string
  tenantId: string
  snapshot: AccessScopeSnapshot & { grants: ResolvedGrant[] }
}

type DelegatedKeyOwnerResolution =
  | { bound: false; ownerId: null }
  | { bound: true; ownerId: string | null }

type ResolvedApiKeyContext =
  | { status: 'invalid' }
  | {
    status: 'valid'
    key: ApiKey
    tenantId: string
    bound: boolean
    ownerId: string | null
    keyOrganizationId: string | null
    roleIds: string[]
  }

export type RowAccessScopeResolution = {
  subjectId: string | null
  scope: RowAccessScope | null
}

export type RelationshipBroadScope = {
  subjectId: string | null
  organizations: OrganizationScope
}

const SNAPSHOT_CACHE_PREFIX = 'access_scopes:grants:v1'
const FEATURE_SCOPE_CACHE_PREFIX = 'access_scopes:features:v1'
const API_KEY_PREFIX = 'api_key:'

function noAccessAcl(): AclResult {
  return { isSuperAdmin: false, features: [], organizations: [] }
}

function noFeatureOrganizationAccess(): FeatureOrganizationAccess {
  return { unrestricted: false, filterOrganizationIds: () => [] }
}

function canResolveSubjectAcl(subject: string): boolean {
  if (subject.startsWith(API_KEY_PREFIX)) return !subject.includes(':', API_KEY_PREFIX.length)
  return !subject.includes(':')
}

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

function intersectDelegatedAcl(keyAcl: AclResult, ownerAcl: AclResult): AclResult {
  const keyFeatures = keyAcl.isSuperAdmin ? ['*'] : keyAcl.features
  const ownerFeatures = ownerAcl.isSuperAdmin ? ['*'] : ownerAcl.features
  const features = intersectFeatureLists(keyFeatures, ownerFeatures)
  const keyOrganizations = keyAcl.isSuperAdmin || keyAcl.organizations?.includes(ACCESS_SCOPE_ALL)
    ? null : keyAcl.organizations
  const ownerOrganizations = ownerAcl.isSuperAdmin || ownerAcl.organizations?.includes(ACCESS_SCOPE_ALL)
    ? null : ownerAcl.organizations
  const organizations = intersectOrganizationScopes([keyOrganizations, ownerOrganizations])
  return {
    isSuperAdmin: keyAcl.isSuperAdmin && ownerAcl.isSuperAdmin,
    features: organizations?.length === 0 ? [] : features,
    organizations,
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isAccessScopeSnapshot(value: unknown): value is AccessScopeSnapshot {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<AccessScopeSnapshot>
  if (record.grants !== null && !Array.isArray(record.grants)) return false
  if (!isStringList(record.organizationOrder)) return false
  return typeof record.descendants === 'object' && record.descendants !== null
}

function isOrganizationScope(value: unknown): value is OrganizationScope {
  return value === null || isStringList(value)
}

function isFeatureScopeResolution(value: unknown): value is FeatureScopeResolution {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<FeatureScopeResolution>
  if (!isOrganizationScope(record.intersection)) return false
  if (typeof record.perFeature !== 'object' || record.perFeature === null) return false
  return Object.values(record.perFeature).every(isOrganizationScope)
}

function normalizeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeCandidates(organizations: readonly FeatureOrganizationCandidate[]): string[] {
  const ids: string[] = []
  for (const organization of organizations) {
    const id = normalizeId(organization.id)
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function unionOrganizationScopes(scopes: readonly OrganizationScope[]): OrganizationScope {
  if (scopes.some((scope) => scope === null)) return null
  return Array.from(new Set(scopes.flatMap((scope) => scope ?? [])))
}

function readRoleOrganizations(value: unknown): string[] | null {
  return isStringList(value) ? [...value] : null
}

function readRelationId(relation: unknown): string | null {
  if (relation && typeof relation === 'object') return normalizeId((relation as { id?: unknown }).id)
  return normalizeId(relation)
}

function readRoleId(link: UserRole): string | null {
  return readRelationId(link.role)
}

function readAclRoleId(acl: RoleAcl): string | null {
  return readRelationId((acl as unknown as { role?: unknown }).role)
}

function hashFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

function buildUserAssemblyInput(input: {
  isHomeTenant: boolean
  userId: string
  userAcl: UserAcl | null
  roleIds: readonly string[]
  roleAclRows: readonly RoleAcl[]
  grantRows: readonly AccessScopeGrant[]
}): GrantAssemblyInput {
  return {
    isHomeTenant: input.isHomeTenant,
    userId: input.userId,
    userAcl: input.userAcl
      ? {
        isSuperAdmin: input.userAcl.isSuperAdmin === true,
        features: isStringList(input.userAcl.featuresJson) ? [...input.userAcl.featuresJson] : [],
        organizations: readRoleOrganizations(input.userAcl.organizationsJson),
      }
      : null,
    assignments: input.roleIds.map((roleId) => ({ roleId })),
    roleAcls: input.roleAclRows
      .map((acl) => ({
        roleId: readAclRoleId(acl),
        isSuperAdmin: acl.isSuperAdmin === true,
        features: isStringList(acl.featuresJson) ? [...acl.featuresJson] : [],
        organizations: readRoleOrganizations(acl.organizationsJson),
      }))
      .filter((acl): acl is { roleId: string; isSuperAdmin: boolean; features: string[]; organizations: string[] | null } => !!acl.roleId),
    grantRows: input.grantRows.map((row) => ({
      id: row.id,
      subjectKind: row.subjectKind,
      subjectId: row.subjectId,
      roleId: row.roleId ?? null,
      featurePatterns: isStringList(row.featurePatterns) ? [...row.featurePatterns] : null,
      organizationIds: isStringList(row.organizationIds) ? [...row.organizationIds] : null,
      includeDescendants: row.includeDescendants === true,
      replacesGeneral: row.replacesGeneral === true,
      restrictions: row.restrictions && typeof row.restrictions === 'object' ? { ...row.restrictions } : {},
    })),
  }
}

function clampAclToKeyOrganization(
  acl: AclResult,
  keyOrganizationId: string | null,
  evaluatedOrganizationId: string | null,
  tenantWide: boolean,
): AclResult {
  if (!keyOrganizationId) return acl
  const allowedByKey = acl.organizations === null || acl.organizations.includes(keyOrganizationId)
  const organizations = allowedByKey ? [keyOrganizationId] : []
  if (tenantWide || !allowedByKey || (evaluatedOrganizationId && evaluatedOrganizationId !== keyOrganizationId)) {
    return { isSuperAdmin: false, features: [], organizations }
  }
  return {
    isSuperAdmin: false,
    features: acl.isSuperAdmin ? Array.from(new Set([...acl.features, '*'])) : [...acl.features],
    organizations,
  }
}

function intersectFeatureOrganizationAccess(
  first: FeatureOrganizationAccess,
  second: FeatureOrganizationAccess,
): FeatureOrganizationAccess {
  if (first.unrestricted && second.unrestricted) return first
  if (first.unrestricted) return second
  if (second.unrestricted) return first
  return {
    unrestricted: false,
    filterOrganizationIds: (candidates) => {
      const allowed = new Set(second.filterOrganizationIds(candidates))
      return first.filterOrganizationIds(candidates).filter((id) => allowed.has(id))
    },
  }
}

function clampFeatureOrganizationAccessToOrg(
  access: FeatureOrganizationAccess,
  organizationId: string | null,
): FeatureOrganizationAccess {
  if (!organizationId) return access
  return {
    unrestricted: false,
    filterOrganizationIds: (candidates) => access.filterOrganizationIds(candidates).filter((id) => id === organizationId),
  }
}

export class EnterpriseRbacService extends RbacService {
  private readonly accessScopeEm: EntityManager
  private readonly accessScopeCache: CacheStrategy | null
  private readonly cachedTenantIds = new Set<string>()
  private accessScopeTtlMs = 5 * 60 * 1000

  constructor(
    em: EntityManager,
    cache?: CacheStrategy,
    organizationHierarchyService?: OrganizationHierarchyService,
  ) {
    super(em, cache, organizationHierarchyService)
    this.accessScopeEm = em
    this.accessScopeCache = cache ?? null
  }

  override setCacheTtl(ttlMs: number) {
    super.setCacheTtl(ttlMs)
    this.accessScopeTtlMs = ttlMs
  }

  /**
   * Evicts access-scope cache entries across the active cache-tenant context,
   * the global (`null`) partition, and `input.tenantId`. When `userId` is set,
   * only that user's tag is deleted while `tenantId` scopes the partition sweep.
   */
  async invalidateAccessScopeCache(input: { userId?: string | null; tenantId?: string | null }): Promise<void> {
    if (!this.accessScopeCache) return
    const tags = input.userId
      ? [buildAccessScopeUserCacheTag(input.userId)]
      : input.tenantId
        ? [buildAccessScopeTenantCacheTag(input.tenantId)]
        : []
    if (!tags.length) return
    await deleteAccessScopeCacheByTags(this.accessScopeCache, tags, [input.tenantId])
  }

  override async invalidateUserCache(userId: string, tenantId?: string | null): Promise<void> {
    await super.invalidateUserCache(userId, tenantId)
    await deleteAccessScopeCacheByTags(
      this.accessScopeCache,
      [buildAccessScopeUserCacheTag(userId)],
      [tenantId],
    )
  }

  override async invalidateTenantCache(tenantId: string): Promise<void> {
    await super.invalidateTenantCache(tenantId)
    await deleteAccessScopeCacheByTags(
      this.accessScopeCache,
      [buildAccessScopeTenantCacheTag(tenantId)],
      [tenantId],
    )
  }

  override async invalidateAllCache(): Promise<void> {
    const tenantHints = new Set<string>(this.cachedTenantIds)
    this.cachedTenantIds.clear()
    try {
      const em = this.accessScopeEm.fork()
      if (typeof em.find === 'function') {
        const rows = await em.find(AccessScopeGrant, { deletedAt: null }, { fields: ['tenantId'] })
        for (const row of rows) {
          const normalized = normalizeId(row.tenantId)
          if (normalized) tenantHints.add(normalized)
        }
      }
    } catch {
      // Fall back to tracked tenant hints if DB query is unavailable.
    }
    await super.invalidateAllCache()
    for (const tenantId of tenantHints) {
      await super.invalidateTenantCache(tenantId)
    }
    await deleteAccessScopeCacheByTags(
      this.accessScopeCache,
      [ACCESS_SCOPE_ALL_CACHE_TAG],
      Array.from(tenantHints),
    )
  }

  override async loadAcl(userId: string, scope: AclScope): Promise<AclResult> {
    if (userId.startsWith(API_KEY_PREFIX)) {
      return this.loadApiKeyAcl(userId, scope)
    }
    if (scope.tenantWide || scope.includeDeletedOrganization) {
      return this.loadAclWithEntityManager(this.accessScopeEm.fork(), userId, scope)
    }
    const context = await this.loadGrantContext(userId, scope.tenantId)
    if (!context) return super.loadAcl(userId, scope)
    return this.projectAcl(context, scope.organizationId, false)
  }

  override async loadAclWithEntityManager(em: EntityManager, userId: string, scope: AclScope): Promise<AclResult> {
    if (userId.startsWith(API_KEY_PREFIX)) {
      return this.loadApiKeyAcl(userId, scope, em)
    }
    const context = await this.loadGrantContext(userId, scope.tenantId, em, {
      includeDeletedOrganization: scope.includeDeletedOrganization === true,
    })
    if (!context) return super.loadAclWithEntityManager(em, userId, scope)
    return this.projectAcl(context, scope.organizationId, scope.tenantWide === true)
  }

  override async loadAclsForOrganizationsWithEntityManager(
    em: EntityManager,
    userId: string,
    scope: {
      tenantId: string | null
      organizationIds: readonly (string | null)[]
      includeDeletedOrganization?: boolean
    },
  ): Promise<Map<string | null, AclResult>> {
    const targets = Array.from(new Set(scope.organizationIds))
    if (!targets.length) return new Map()
    if (!canResolveSubjectAcl(userId)) {
      return new Map(targets.map((target) => [target, noAccessAcl()]))
    }
    if (userId.startsWith(API_KEY_PREFIX)) {
      return this.loadApiKeyAclsForOrganizations(em, userId, { ...scope, organizationIds: targets })
    }
    const context = await this.loadGrantContext(userId, scope.tenantId, em, {
      includeDeletedOrganization: scope.includeDeletedOrganization === true,
    })
    if (!context) return super.loadAclsForOrganizationsWithEntityManager(em, userId, scope)
    return new Map(targets.map((target) => [target, this.projectAcl(context, target, target === null)]))
  }

  override async loadOrganizationAcls(
    userId: string,
    tenantId: string,
    organizationIds: readonly string[] | null,
  ): Promise<Map<string | null, AclResult>> {
    if (organizationIds?.length === 0 || !canResolveSubjectAcl(userId)) return new Map()
    if (userId.startsWith(API_KEY_PREFIX)) {
      return this.loadApiKeyOrganizationAcls(userId, tenantId, organizationIds)
    }
    const context = await this.loadGrantContext(userId, tenantId)
    if (!context) return super.loadOrganizationAcls(userId, tenantId, organizationIds)
    const candidates = await this.loadTenantOrganizationCandidates(tenantId, organizationIds)
    const targets: Array<string | null> = organizationIds === null
      ? [null, ...candidates.map((candidate) => candidate.id)]
      : candidates.map((candidate) => candidate.id)
    const results = new Map<string | null, AclResult>()
    for (const target of targets) {
      const acl = this.projectAcl(context, target, target === null)
      if (!acl.isSuperAdmin && acl.features.length === 0) continue
      if (target === null && acl.organizations !== null && !acl.organizations.includes(ACCESS_SCOPE_ALL)) continue
      if (target !== null && acl.organizations !== null && !acl.organizations.includes(target)) continue
      results.set(target, acl)
    }
    return results
  }

  override async loadAclsForUsersWithEntityManager(
    em: EntityManager,
    userIds: readonly string[],
    scope: { tenantId: string; organizationId: string | null },
  ): Promise<Map<string, AclResult>> {
    const base = await super.loadAclsForUsersWithEntityManager(em, userIds, scope)
    if (base.size === 0) return base
    const tenantHasGrants = await this.tenantHasAnyLiveGrants(em, scope.tenantId)
    if (!tenantHasGrants) return base
    const contexts = await this.loadGrantContextsForUsers(em, Array.from(base.keys()), scope.tenantId)
    const results = new Map<string, AclResult>()
    for (const [uid, fallbackAcl] of base.entries()) {
      const context = contexts.get(uid)
      results.set(uid, context ? this.projectAcl(context, scope.organizationId, false) : fallbackAcl)
    }
    return results
  }

  override async filterUsersByOrganizationAccess(
    userIds: string[],
    scope: { tenantId: string; organizationId: string },
  ): Promise<string[]> {
    if (userIds.length === 0) return []
    const em = this.accessScopeEm.fork()
    if (!await this.tenantHasAnyLiveGrants(em, scope.tenantId)) {
      return super.filterUsersByOrganizationAccess(userIds, scope)
    }
    return this.filterUsersByAccessScope(em, userIds, scope, [])
  }

  override async filterUsersByOrganizationFeatures(
    userIds: string[],
    scope: { tenantId: string; organizationId: string | null },
    requiredFeatures: readonly string[],
  ): Promise<string[]> {
    if (userIds.length === 0) return []
    const em = this.accessScopeEm.fork()
    if (!await this.tenantHasAnyLiveGrants(em, scope.tenantId)) {
      return super.filterUsersByOrganizationFeatures(userIds, scope, requiredFeatures)
    }
    return this.filterUsersByAccessScope(em, userIds, scope, requiredFeatures)
  }

  override async userHasAllFeatures(userId: string, required: string[], scope: AclScope): Promise<boolean> {
    if (!required.length) return true
    if (userId.startsWith(API_KEY_PREFIX)) {
      return this.apiKeyHasAllFeatures(userId, required, scope)
    }
    if (scope.tenantWide || scope.includeDeletedOrganization) {
      return this.userHasAllFeaturesWithEntityManager(this.accessScopeEm.fork(), userId, required, scope)
    }
    const context = await this.loadGrantContext(userId, scope.tenantId)
    if (!context) return super.userHasAllFeatures(userId, required, scope)
    return this.authorizeWithGrants(context, required, scope.organizationId, false)
  }

  override async userHasAllFeaturesWithEntityManager(
    em: EntityManager,
    userId: string,
    required: string[],
    scope: AclScope,
  ): Promise<boolean> {
    if (!required.length) return true
    if (userId.startsWith(API_KEY_PREFIX)) {
      return this.apiKeyHasAllFeatures(userId, required, scope, em)
    }
    const context = await this.loadGrantContext(userId, scope.tenantId, em, {
      includeDeletedOrganization: scope.includeDeletedOrganization === true,
    })
    if (!context) return super.userHasAllFeaturesWithEntityManager(em, userId, required, scope)
    return this.authorizeWithGrants(context, required, scope.organizationId, scope.tenantWide === true)
  }

  override async getEffectiveFeatures(userId: string, scope: AclScope): Promise<string[]> {
    const effective = await super.getEffectiveFeatures(userId, scope)
    if (userId.startsWith(API_KEY_PREFIX)) {
      const acl = await this.loadApiKeyAcl(userId, scope)
      if (acl.isSuperAdmin) return effective
      return effective.filter((feature) => patternsCoverFeature(feature, acl.features))
    }
    const context = await this.loadGrantContext(userId, scope.tenantId, undefined, {
      includeDeletedOrganization: scope.includeDeletedOrganization === true,
    })
    if (!context) return effective
    return effective.filter((feature) => this.authorizeWithGrants(context, [feature], scope.organizationId, scope.tenantWide === true))
  }

  override async resolveFeatureOrganizationAccess(
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<FeatureOrganizationAccess> {
    if (!required.length || !input.tenantId) {
      return super.resolveFeatureOrganizationAccess(userId, required, input)
    }
    if (!canResolveSubjectAcl(userId)) return noFeatureOrganizationAccess()
    if (userId.startsWith(API_KEY_PREFIX)) {
      return this.resolveApiKeyFeatureOrganizationAccess(userId, required, input)
    }
    const context = await this.loadGrantContext(userId, input.tenantId)
    if (!context) return super.resolveFeatureOrganizationAccess(userId, required, input)
    return this.featureOrganizationAccessFromContext(context, required, true)
  }

  override async resolveFeatureOrganizationAccessWithEntityManager(
    em: EntityManager,
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<FeatureOrganizationAccess> {
    if (!required.length || !input.tenantId) {
      return super.resolveFeatureOrganizationAccessWithEntityManager(em, userId, required, input)
    }
    if (!canResolveSubjectAcl(userId)) return noFeatureOrganizationAccess()
    if (userId.startsWith(API_KEY_PREFIX)) {
      return this.resolveApiKeyFeatureOrganizationAccess(userId, required, input, em)
    }
    const context = await this.loadGrantContext(userId, input.tenantId, em)
    if (!context) return super.resolveFeatureOrganizationAccessWithEntityManager(em, userId, required, input)
    return this.featureOrganizationAccessFromContext(context, required, false)
  }

  async resolveFeatureRestrictionScope(
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<RestrictionScope> {
    const features = normalizeRequiredFeatures(required)
    const tenantId = normalizeId(input.tenantId)
    const principal = normalizeId(userId)
    if (!features.length || !tenantId || !principal) return {}
    if (principal.startsWith(API_KEY_PREFIX)) {
      const keyCtx = await this.resolveApiKeyContext(principal, tenantId)
      if (keyCtx.status === 'invalid') return {}
      const roleCtx = await this.loadApiKeyRoleGrantContext(keyCtx)
      const ownerCtx = keyCtx.bound && keyCtx.ownerId
        ? await this.loadGrantContext(keyCtx.ownerId, keyCtx.tenantId)
        : null
      const scopes: RestrictionScope[] = []
      if (roleCtx) scopes.push(resolveFeatureRestrictions(roleCtx.snapshot.grants, features).intersection)
      if (ownerCtx) scopes.push(resolveFeatureRestrictions(ownerCtx.snapshot.grants, features).intersection)
      return intersectRestrictionScopes(scopes)
    }
    const context = await this.loadGrantContext(principal, tenantId)
    if (!context) return {}
    return resolveFeatureRestrictions(context.snapshot.grants, features).intersection
  }

  async resolveRowAccessScope(
    principalId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<RowAccessScopeResolution> {
    const tenantId = normalizeId(input.tenantId)
    const principal = normalizeId(principalId)
    if (!tenantId || !principal) return { subjectId: null, scope: null }
    if (!canResolveSubjectAcl(principal)) return { subjectId: null, scope: { organizations: [], restrictions: {} } }
    const features = normalizeRequiredFeatures(required)
    if (principal.startsWith(API_KEY_PREFIX)) {
      const keyCtx = await this.resolveApiKeyContext(principal, tenantId)
      if (keyCtx.status === 'invalid') {
        return { subjectId: null, scope: { organizations: [], restrictions: {} } }
      }
      const roleCtx = await this.loadApiKeyRoleGrantContext(keyCtx)
      const ownerCtx = keyCtx.bound && keyCtx.ownerId
        ? await this.loadGrantContext(keyCtx.ownerId, keyCtx.tenantId)
        : null
      if (!roleCtx && !ownerCtx) {
        return { subjectId: keyCtx.ownerId, scope: null }
      }
      const orgScopes: OrganizationScope[] = []
      const restrictionScopes: RestrictionScope[] = []
      let cachedCandidates: Array<{ id: string; ancestorIds: string[] }> | null = null
      const loadCandidates = async () => {
        if (!cachedCandidates) cachedCandidates = await this.loadTenantOrganizationCandidates(tenantId)
        return cachedCandidates
      }
      if (roleCtx) {
        orgScopes.push(features.length
          ? resolveFeatureScope(roleCtx.snapshot.grants, features, this.resolutionOptions(roleCtx)).intersection
          : null)
        restrictionScopes.push(features.length
          ? resolveFeatureRestrictions(roleCtx.snapshot.grants, features).intersection
          : resolveRestrictionsAcrossGrants(roleCtx.snapshot.grants))
      } else if (features.length) {
        const keyAccess = await super.resolveFeatureOrganizationAccess(principal, features, { tenantId })
        if (!keyAccess.unrestricted) {
          orgScopes.push(keyAccess.filterOrganizationIds(await loadCandidates()))
        }
      }
      if (ownerCtx) {
        orgScopes.push(features.length
          ? (await this.resolveCachedFeatureScope(ownerCtx, features)).intersection
          : null)
        restrictionScopes.push(features.length
          ? resolveFeatureRestrictions(ownerCtx.snapshot.grants, features).intersection
          : resolveRestrictionsAcrossGrants(ownerCtx.snapshot.grants))
      } else if (keyCtx.bound && keyCtx.ownerId && features.length) {
        const ownerAccess = await super.resolveFeatureOrganizationAccess(keyCtx.ownerId, features, { tenantId: keyCtx.tenantId })
        if (!ownerAccess.unrestricted) {
          orgScopes.push(ownerAccess.filterOrganizationIds(await loadCandidates()))
        }
      }
      if (keyCtx.keyOrganizationId) {
        orgScopes.push([keyCtx.keyOrganizationId])
      }
      return {
        subjectId: keyCtx.ownerId,
        scope: {
          organizations: intersectOrganizationScopes(orgScopes),
          restrictions: intersectRestrictionScopes(restrictionScopes),
        },
      }
    }
    const context = await this.loadGrantContext(principal, tenantId)
    if (!context) return { subjectId: principal, scope: null }
    if (!features.length) {
      return {
        subjectId: principal,
        scope: { organizations: null, restrictions: resolveRestrictionsAcrossGrants(context.snapshot.grants) },
      }
    }
    const organizations = (await this.resolveCachedFeatureScope(context, features)).intersection
    const restrictions = resolveFeatureRestrictions(context.snapshot.grants, features).intersection
    return { subjectId: principal, scope: { organizations, restrictions } }
  }

  /**
   * Scope of a record type's own features (`recordFeatures`) for a route that requires `required`.
   * A feature the principal does not hold cannot be narrowed by a grant, so it adds nothing.
   * `organizations` covers only the held record features; the route's own companies stay with the engines.
   */
  async resolveRecordAccessScope(
    principalId: string,
    required: readonly string[],
    recordFeatures: readonly string[],
    input: { tenantId: string | null },
  ): Promise<RowAccessScope | null> {
    const tenantId = normalizeId(input.tenantId)
    const principal = normalizeId(principalId)
    if (!tenantId || !principal) return null
    if (!canResolveSubjectAcl(principal)) return { organizations: [], restrictions: {} }
    let contexts: Array<GrantContext | null>
    if (principal.startsWith(API_KEY_PREFIX)) {
      const keyCtx = await this.resolveApiKeyContext(principal, tenantId)
      if (keyCtx.status === 'invalid') return { organizations: [], restrictions: {} }
      contexts = [
        await this.loadApiKeyRoleGrantContext(keyCtx),
        keyCtx.bound && keyCtx.ownerId ? await this.loadGrantContext(keyCtx.ownerId, keyCtx.tenantId) : null,
      ]
    } else {
      contexts = [await this.loadGrantContext(principal, tenantId)]
    }
    const applicable = contexts.filter((context): context is GrantContext => context !== null)
    if (applicable.length === 0) return null
    const requiredFeatures = normalizeRequiredFeatures(required)
    const declaredFeatures = normalizeRequiredFeatures(recordFeatures)
    const organizationScopes: OrganizationScope[] = []
    const restrictionScopes: RestrictionScope[] = []
    for (const context of applicable) {
      const grants = context.snapshot.grants
      const held = declaredFeatures.filter((feature) => grants.some((grant) => grantCoversFeature(grant, feature)))
      const features = [...requiredFeatures, ...held]
      organizationScopes.push(resolveFeatureScope(grants, held, this.resolutionOptions(context)).intersection)
      restrictionScopes.push(features.length
        ? resolveFeatureRestrictions(grants, features).intersection
        : resolveRestrictionsAcrossGrants(grants))
    }
    return {
      organizations: intersectOrganizationScopes(organizationScopes),
      restrictions: intersectRestrictionScopes(restrictionScopes),
    }
  }

  async resolveRelationshipBroadScope(
    principalId: string,
    feature: string | null,
    input: { tenantId: string | null },
  ): Promise<RelationshipBroadScope> {
    const tenantId = normalizeId(input.tenantId)
    const principal = normalizeId(principalId)
    if (!tenantId || !principal || !canResolveSubjectAcl(principal)) return { subjectId: null, organizations: [] }
    const broadFeature = normalizeId(feature)
    if (principal.startsWith(API_KEY_PREFIX)) {
      const keyCtx = await this.resolveApiKeyContext(principal, tenantId)
      if (keyCtx.status === 'invalid') return { subjectId: null, organizations: [] }
      if (!broadFeature) return { subjectId: keyCtx.ownerId, organizations: [] }
      const access = await this.resolveFeatureOrganizationAccess(principal, [broadFeature], { tenantId })
      if (access.unrestricted) return { subjectId: keyCtx.ownerId, organizations: null }
      const candidates = await this.loadTenantOrganizationCandidates(tenantId)
      return { subjectId: keyCtx.ownerId, organizations: access.filterOrganizationIds(candidates) }
    }
    if (!broadFeature) {
      const acl = await this.loadAcl(principal, { tenantId, organizationId: null })
      return { subjectId: principal, organizations: acl.isSuperAdmin && acl.organizations === null ? null : [] }
    }
    const context = await this.loadGrantContext(principal, tenantId)
    if (context) {
      return { subjectId: principal, organizations: (await this.resolveCachedFeatureScope(context, [broadFeature])).intersection }
    }
    const access = await this.resolveFeatureOrganizationAccess(principal, [broadFeature], { tenantId })
    if (access.unrestricted) return { subjectId: principal, organizations: null }
    const candidates = await this.loadTenantOrganizationCandidates(tenantId)
    return { subjectId: principal, organizations: access.filterOrganizationIds(candidates) }
  }

  /**
   * Organizations where the principal holds every feature in `features` (`null` = everywhere).
   * With no features, the principal's organization reach. Used for per-company field unlocking.
   */
  async resolveFeatureOrganizationScope(
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ): Promise<RelationshipBroadScope> {
    const tenantId = normalizeId(input.tenantId)
    const principal = normalizeId(principalId)
    if (!tenantId || !principal || !canResolveSubjectAcl(principal)) return { subjectId: null, organizations: [] }
    const required = normalizeRequiredFeatures(features)
    if (principal.startsWith(API_KEY_PREFIX)) {
      const keyCtx = await this.resolveApiKeyContext(principal, tenantId)
      if (keyCtx.status === 'invalid') return { subjectId: null, organizations: [] }
      if (!required.length) {
        const roleCtx = await this.loadApiKeyRoleGrantContext(keyCtx)
        const ownerCtx = keyCtx.bound && keyCtx.ownerId
          ? await this.loadGrantContext(keyCtx.ownerId, keyCtx.tenantId)
          : null
        const organizations = await this.resolveAllFeatureOrganizationScope(principal, tenantId, Boolean(roleCtx || ownerCtx))
        return { subjectId: keyCtx.ownerId, organizations }
      }
      const access = await this.resolveFeatureOrganizationAccess(principal, required, { tenantId })
      if (access.unrestricted) return { subjectId: keyCtx.ownerId, organizations: null }
      const candidates = await this.loadTenantOrganizationCandidates(tenantId)
      return { subjectId: keyCtx.ownerId, organizations: access.filterOrganizationIds(candidates) }
    }
    const context = await this.loadGrantContext(principal, tenantId)
    if (!required.length) {
      const organizations = await this.resolveAllFeatureOrganizationScope(principal, tenantId, Boolean(context))
      return { subjectId: principal, organizations }
    }
    if (context) {
      return { subjectId: principal, organizations: (await this.resolveCachedFeatureScope(context, required)).intersection }
    }
    const access = await this.resolveFeatureOrganizationAccess(principal, required, { tenantId })
    if (access.unrestricted) return { subjectId: principal, organizations: null }
    const candidates = await this.loadTenantOrganizationCandidates(tenantId)
    return { subjectId: principal, organizations: access.filterOrganizationIds(candidates) }
  }

  /**
   * Organizations where the principal's own reach on `features` dynamically expands to future
   * descendants (`null` = unrestricted). Used by grant anti-escalation checks.
   */
  async resolveFeatureExpandableOrganizationScope(
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ): Promise<RelationshipBroadScope> {
    const tenantId = normalizeId(input.tenantId)
    const principal = normalizeId(principalId)
    if (!tenantId || !principal || !canResolveSubjectAcl(principal)) return { subjectId: null, organizations: [] }
    const required = normalizeRequiredFeatures(features)
    if (!required.length) return this.resolveFeatureOrganizationScope(principal, required, { tenantId })
    if (principal.startsWith(API_KEY_PREFIX)) {
      const keyCtx = await this.resolveApiKeyContext(principal, tenantId)
      if (keyCtx.status === 'invalid') return { subjectId: null, organizations: [] }
      const roleCtx = await this.loadApiKeyRoleGrantContext(keyCtx)
      const scopes: OrganizationScope[] = []
      if (roleCtx) {
        const options = this.resolutionOptions(roleCtx)
        scopes.push(intersectOrganizationScopes(
          required.map((feature) => resolveExpandableOrganizationsForFeature(roleCtx.snapshot.grants ?? [], feature, options)),
        ))
      } else {
        const keyAccess = await super.resolveFeatureOrganizationAccess(principal, required, { tenantId })
        if (!keyAccess.unrestricted) {
          const candidates = await this.loadTenantOrganizationCandidates(tenantId)
          scopes.push(keyAccess.filterOrganizationIds(candidates))
        }
      }
      if (keyCtx.keyOrganizationId) scopes.push([])
      if (keyCtx.bound && keyCtx.ownerId) {
        scopes.push((await this.resolveFeatureExpandableOrganizationScope(keyCtx.ownerId, required, { tenantId })).organizations)
      }
      return { subjectId: keyCtx.ownerId, organizations: intersectOrganizationScopes(scopes) }
    }
    const context = await this.loadGrantContext(principal, tenantId)
    if (context) {
      const options = this.resolutionOptions(context)
      const organizations = intersectOrganizationScopes(
        required.map((feature) => resolveExpandableOrganizationsForFeature(context.snapshot.grants ?? [], feature, options)),
      )
      return { subjectId: principal, organizations }
    }
    const access = await this.resolveFeatureOrganizationAccess(principal, required, { tenantId })
    if (access.unrestricted) return { subjectId: principal, organizations: null }
    const candidates = await this.loadTenantOrganizationCandidates(tenantId)
    return { subjectId: principal, organizations: access.filterOrganizationIds(candidates) }
  }

  private async resolveAllFeatureOrganizationScope(
    principal: string,
    tenantId: string,
    hasGrantContext: boolean,
  ): Promise<string[] | null> {
    const acl = await this.loadAcl(principal, { tenantId, organizationId: null })
    if (acl.isSuperAdmin || acl.organizations === null || acl.organizations.includes(ACCESS_SCOPE_ALL)) {
      return null
    }
    if (acl.organizations.length === 0) return []
    if (hasGrantContext) return [...acl.organizations]
    const roots = new Set(acl.organizations)
    const candidates = await this.loadTenantOrganizationCandidates(tenantId)
    const expanded = candidates
      .filter((candidate) => roots.has(candidate.id) || candidate.ancestorIds.some((ancestorId) => roots.has(ancestorId)))
      .map((candidate) => candidate.id)
    return expanded.length > 0 ? expanded : [...acl.organizations]
  }

  async resolveEffectiveOrganization(input: ResolveEffectiveOrganizationInput): Promise<EffectiveOrganizationResolution | null> {
    const tenantId = normalizeId(input.tenantId) ?? normalizeId(input.auth.tenantId)
    const required = normalizeRequiredFeatures(input.requiredFeatures)
    const principal = normalizeId(input.auth.sub)
    if (!tenantId || !required.length || !principal) return null

    let subjectContext: GrantContext | null = null
    let keyOrganizationId: string | null = null
    let roleContext: GrantContext | null = null
    let boundOwnerId: string | null = null
    let boundOwnerTenantId: string = tenantId
    const isApiKey = principal.startsWith(API_KEY_PREFIX)
    if (isApiKey) {
      const keyCtx = await this.resolveApiKeyContext(principal, tenantId)
      if (keyCtx.status === 'invalid') return null
      keyOrganizationId = keyCtx.keyOrganizationId
      roleContext = await this.loadApiKeyRoleGrantContext(keyCtx)
      if (keyCtx.bound && keyCtx.ownerId) {
        boundOwnerId = keyCtx.ownerId
        boundOwnerTenantId = keyCtx.tenantId
        subjectContext = await this.loadGrantContext(keyCtx.ownerId, keyCtx.tenantId)
      }
      if (!roleContext && !subjectContext) return null
    } else {
      subjectContext = await this.loadGrantContext(principal, tenantId)
      if (!subjectContext) return null
    }

    const featureSets = [
      required,
      ...(input.legacyFeatureSets ?? []).map((featureSet) => normalizeRequiredFeatures(featureSet)).filter((set) => set.length > 0),
    ]
    let cachedCandidates: Array<{ id: string; ancestorIds: string[] }> | null = null
    const loadCandidates = async () => {
      if (!cachedCandidates) cachedCandidates = await this.loadTenantOrganizationCandidates(tenantId)
      return cachedCandidates
    }
    const scopes: OrganizationScope[] = []
    for (const featureSet of featureSets) {
      const parts: OrganizationScope[] = []
      if (roleContext) {
        parts.push(resolveFeatureScope(roleContext.snapshot.grants, featureSet, this.resolutionOptions(roleContext)).intersection)
      } else if (isApiKey) {
        const keyAccess = await super.resolveFeatureOrganizationAccess(principal, featureSet, { tenantId })
        if (!keyAccess.unrestricted) {
          parts.push(keyAccess.filterOrganizationIds(await loadCandidates()))
        }
      }
      if (subjectContext) {
        parts.push((await this.resolveCachedFeatureScope(subjectContext, featureSet)).intersection)
      } else if (boundOwnerId) {
        const ownerAccess = await super.resolveFeatureOrganizationAccess(boundOwnerId, featureSet, { tenantId: boundOwnerTenantId })
        if (!ownerAccess.unrestricted) {
          parts.push(ownerAccess.filterOrganizationIds(await loadCandidates()))
        }
      }
      if (keyOrganizationId) parts.push([keyOrganizationId])
      scopes.push(intersectOrganizationScopes(parts))
    }
    const allowed = unionOrganizationScopes(scopes)
    const headerOrganizationId = normalizeId(input.headerOrganizationId)
    if (headerOrganizationId) {
      const outsideScope = allowed !== null && !allowed.includes(headerOrganizationId)
      return {
        organizationId: headerOrganizationId,
        allowedOrganizationIds: allowed,
        adjusted: false,
        ...(outsideScope ? { outsideScope: true } : {}),
      }
    }
    if (allowed === null) return null
    const cookieOrganizationId = normalizeId(input.cookieOrganizationId)
    const homeOrgId = normalizeId(input.auth.orgId)
    const preferredId = cookieOrganizationId === null && !isReadHttpMethod(input.method)
      ? homeOrgId
      : cookieOrganizationId === ACCESS_SCOPE_ALL ? null : cookieOrganizationId
    const organizationOrder = subjectContext?.snapshot.organizationOrder ?? roleContext?.snapshot.organizationOrder ?? []
    const selection = pickAdjustedSelection({
      preferredId,
      allowedIds: allowed,
      homeOrgId,
      orderedOrgIds: organizationOrder,
    })
    return {
      organizationId: selection.effectiveId,
      allowedOrganizationIds: allowed,
      adjusted: selection.adjusted,
    }
  }

  async explainFeatureAccess(input: ExplainFeatureAccessInput): Promise<FeatureAccessExplanation> {
    const required = [input.feature]
    const allowed = await this.userHasAllFeatures(input.userId, required, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    const context = await this.loadGrantContext(input.userId, input.tenantId)
    if (!context) {
      const acl = await super.loadAcl(input.userId, { tenantId: input.tenantId, organizationId: null })
      const access = await super.resolveFeatureOrganizationAccess(input.userId, required, { tenantId: input.tenantId })
      return {
        source: 'oss',
        allowed,
        featureGranted: authorizeFeatures(required, { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin }),
        isSuperAdmin: acl.isSuperAdmin,
        replacingApplied: false,
        organizationIds: access.unrestricted ? null : access.filterOrganizationIds(input.organizations),
        grants: [],
        restrictions: null,
      }
    }
    const options = this.resolutionOptions(context)
    const explanation = explainOrganizationsForFeature(context.snapshot.grants, input.feature, options)
    const organizationId = input.organizationId
    return {
      source: 'grants',
      allowed,
      featureGranted: explanation.covering.length > 0 && authorizeFeatures(required, { grantedFeatures: required }),
      isSuperAdmin: explanation.covering.some((grant) => grant.isSuperAdmin),
      replacingApplied: explanation.replacingApplied,
      organizationIds: explanation.organizations,
      grants: explanation.covering.map((grant) => ({
        grant,
        applies: explanation.surviving.includes(grant),
        coversOrganization: organizationId ? grantCoversOrganization(grant, organizationId, options) : null,
      })),
      restrictions: explainRestrictionsForFeature(context.snapshot.grants, input.feature),
    }
  }

  private resolutionOptions(context: GrantContext): ResolutionOptions {
    const descendants = context.snapshot.descendants
    return { expandDescendants: (organizationIds) => expandWithDescendantIndex(descendants, organizationIds) }
  }

  private authorizeWithGrants(
    context: GrantContext,
    required: readonly string[],
    organizationId: string | null,
    tenantWide = false,
  ): boolean {
    const options = this.resolutionOptions(context)
    const scopeAllowed = tenantWide
      ? required.every((feature) => resolveOrganizationsForFeature(context.snapshot.grants, feature, options) === null)
      : isOrganizationAllowedForFeatures(context.snapshot.grants, required, organizationId, options)
    return authorizeFeatures([...required], { grantedFeatures: [...required], scopeAllowed })
  }

  private expandWildcardCandidates(grants: readonly ResolvedGrant[], wildcard: string): string[] {
    const expanded = new Set<string>(collectConcreteGrantFeatures(grants, wildcard))
    for (const concrete of getConcreteFeatureIds()) {
      if (patternsCoverFeature(concrete, [wildcard])) expanded.add(concrete)
    }
    return Array.from(expanded)
  }

  private projectAcl(context: GrantContext, organizationId: string | null, tenantWide = false): AclResult {
    const grants = context.snapshot.grants
    const options = this.resolutionOptions(context)
    const candidates = listGrantFeatureCandidates(grants)
    const features: string[] = []
    const featureSet = new Set<string>()
    const addFeature = (feature: string) => {
      if (!featureSet.has(feature)) {
        featureSet.add(feature)
        features.push(feature)
      }
    }

    const organizationScopes: OrganizationScope[] = []
    for (const candidate of candidates) {
      if (isWildcardFeature(candidate)) {
        const carved = isWildcardCarvedInScope(grants, candidate, organizationId, tenantWide, options)
        if (!carved) {
          if (isFeatureAllowedInScope(grants, candidate, organizationId, tenantWide, options)) {
            addFeature(candidate)
          }
          organizationScopes.push(resolveBaseOrganizationsForFeature(grants, candidate, options))
          continue
        }
        const expanded = this.expandWildcardCandidates(grants, candidate)
        for (const concrete of expanded) {
          if (isFeatureAllowedInScope(grants, concrete, organizationId, tenantWide, options)) {
            addFeature(concrete)
          }
          organizationScopes.push(resolveOrganizationsForFeature(grants, concrete, options))
        }
        if (expanded.length === 0) {
          organizationScopes.push(resolveOrganizationsForFeature(grants, candidate, options))
        }
        continue
      }
      if (isFeatureAllowedInScope(grants, candidate, organizationId, tenantWide, options)) {
        addFeature(candidate)
      }
      organizationScopes.push(resolveOrganizationsForFeature(grants, candidate, options))
    }

    const organizations: OrganizationScope = organizationScopes.length === 0
      ? []
      : unionOrganizationScopes(organizationScopes)
    return { isSuperAdmin: false, features, organizations }
  }

  private async featureOrganizationAccessFromContext(
    context: GrantContext,
    required: readonly string[],
    useCache: boolean,
  ): Promise<FeatureOrganizationAccess> {
    if (!authorizeFeatures([...required], { grantedFeatures: [...required] })) {
      return { unrestricted: false, filterOrganizationIds: () => [] }
    }
    const resolution = useCache
      ? await this.resolveCachedFeatureScope(context, required)
      : resolveFeatureScope(context.snapshot.grants, required, this.resolutionOptions(context))
    const intersection = resolution.intersection
    if (intersection === null) {
      return { unrestricted: true, filterOrganizationIds: normalizeCandidates }
    }
    const allowed = new Set(intersection)
    return {
      unrestricted: false,
      filterOrganizationIds: (candidates) => normalizeCandidates(candidates).filter((id) => allowed.has(id)),
    }
  }

  private async loadApiKeyAcl(principalId: string, scope: AclScope, transactionEm?: EntityManager): Promise<AclResult> {
    const keyCtx = await this.resolveApiKeyContext(principalId, scope.tenantId, transactionEm)
    if (keyCtx.status === 'invalid') return noAccessAcl()
    const roleCtx = await this.loadApiKeyRoleGrantContext(
      keyCtx,
      transactionEm,
      scope.includeDeletedOrganization === true,
    )
    const evaluatedOrgId = scope.tenantWide ? null : (scope.organizationId ?? keyCtx.keyOrganizationId)
    let keyAcl: AclResult
    if (roleCtx) {
      const projected = this.projectAcl(roleCtx, evaluatedOrgId, scope.tenantWide === true)
      keyAcl = clampAclToKeyOrganization(projected, keyCtx.keyOrganizationId, scope.organizationId, scope.tenantWide === true)
    } else {
      keyAcl = transactionEm
        ? await super.loadAclWithEntityManager(transactionEm, principalId, scope)
        : await super.loadAcl(principalId, scope)
    }
    if (!keyCtx.bound || !keyCtx.ownerId) return keyAcl
    const ownerScope: AclScope = {
      ...scope,
      tenantId: keyCtx.tenantId,
      organizationId: evaluatedOrgId,
    }
    const ownerAcl = transactionEm
      ? await this.loadAclWithEntityManager(transactionEm, keyCtx.ownerId, ownerScope)
      : await this.loadAcl(keyCtx.ownerId, ownerScope)
    const intersected = intersectDelegatedAcl(keyAcl, ownerAcl)
    const clamped = clampAclToKeyOrganization(intersected, keyCtx.keyOrganizationId, scope.organizationId, scope.tenantWide === true)
    if (evaluatedOrgId && clamped.organizations && !clamped.organizations.includes(evaluatedOrgId)) {
      return { ...clamped, isSuperAdmin: false, features: [] }
    }
    return clamped
  }

  private async loadApiKeyAclsForOrganizations(
    em: EntityManager,
    principalId: string,
    scope: {
      tenantId: string | null
      organizationIds: readonly (string | null)[]
      includeDeletedOrganization?: boolean
    },
  ): Promise<Map<string | null, AclResult>> {
    const targets = scope.organizationIds
    const keyCtx = await this.resolveApiKeyContext(principalId, scope.tenantId, em)
    if (keyCtx.status === 'invalid') {
      return new Map(targets.map((target) => [target, noAccessAcl()]))
    }
    const roleCtx = await this.loadApiKeyRoleGrantContext(
      keyCtx,
      em,
      scope.includeDeletedOrganization === true,
    )
    const ownerTargets = keyCtx.bound && keyCtx.ownerId
      ? Array.from(new Set(targets.map((target) => (target === null ? null : (target || keyCtx.keyOrganizationId)))))
      : []
    const ownerAcls = keyCtx.bound && keyCtx.ownerId
      ? await this.loadAclsForOrganizationsWithEntityManager(em, keyCtx.ownerId, {
        tenantId: keyCtx.tenantId,
        organizationIds: ownerTargets,
        includeDeletedOrganization: scope.includeDeletedOrganization,
      })
      : null
    let baseKeyAcls: Map<string | null, AclResult> | null = null
    if (!roleCtx) {
      baseKeyAcls = await super.loadAclsForOrganizationsWithEntityManager(em, principalId, scope)
    }
    const result = new Map<string | null, AclResult>()
    for (const target of targets) {
      const isTenantWide = target === null
      const evaluatedOrgId = isTenantWide ? null : (target || keyCtx.keyOrganizationId)
      const rawKeyAcl = roleCtx
        ? clampAclToKeyOrganization(
          this.projectAcl(roleCtx, evaluatedOrgId, isTenantWide),
          keyCtx.keyOrganizationId,
          target,
          isTenantWide,
        )
        : (baseKeyAcls?.get(target) ?? noAccessAcl())
      if (!ownerAcls) {
        result.set(target, rawKeyAcl)
        continue
      }
      const ownerTarget = isTenantWide ? null : (target || keyCtx.keyOrganizationId)
      const ownerAcl = ownerAcls.get(ownerTarget) ?? noAccessAcl()
      const intersected = intersectDelegatedAcl(rawKeyAcl, ownerAcl)
      const clamped = clampAclToKeyOrganization(intersected, keyCtx.keyOrganizationId, target, isTenantWide)
      if (evaluatedOrgId && clamped.organizations && !clamped.organizations.includes(evaluatedOrgId)) {
        result.set(target, { ...clamped, isSuperAdmin: false, features: [] })
      } else {
        result.set(target, clamped)
      }
    }
    return result
  }

  private async loadApiKeyOrganizationAcls(
    principalId: string,
    tenantId: string,
    organizationIds: readonly string[] | null,
  ): Promise<Map<string | null, AclResult>> {
    const keyCtx = await this.resolveApiKeyContext(principalId, tenantId)
    if (keyCtx.status === 'invalid') return new Map()
    const roleCtx = await this.loadApiKeyRoleGrantContext(keyCtx)
    const ownerCtx = keyCtx.bound && keyCtx.ownerId
      ? await this.loadGrantContext(keyCtx.ownerId, keyCtx.tenantId)
      : null
    if (!roleCtx && !ownerCtx) {
      return super.loadOrganizationAcls(principalId, tenantId, organizationIds)
    }
    const candidates = await this.loadTenantOrganizationCandidates(tenantId, organizationIds)
    const targets: Array<string | null> = organizationIds === null
      ? [null, ...candidates.map((candidate) => candidate.id)]
      : candidates.map((candidate) => candidate.id)
    const allAcls = await this.loadApiKeyAclsForOrganizations(this.accessScopeEm.fork(), principalId, {
      tenantId,
      organizationIds: targets,
    })
    const results = new Map<string | null, AclResult>()
    for (const target of targets) {
      if (keyCtx.keyOrganizationId && target !== keyCtx.keyOrganizationId) continue
      const acl = allAcls.get(target)
      if (!acl) continue
      if (!acl.isSuperAdmin && acl.features.length === 0) continue
      if (target === null && acl.organizations !== null && !acl.organizations.includes(ACCESS_SCOPE_ALL)) continue
      if (target !== null && acl.organizations !== null && !acl.organizations.includes(target)) continue
      results.set(target, acl)
    }
    return results
  }

  private async apiKeyHasAllFeatures(
    principalId: string,
    required: string[],
    scope: AclScope,
    transactionEm?: EntityManager,
  ): Promise<boolean> {
    const keyCtx = await this.resolveApiKeyContext(principalId, scope.tenantId, transactionEm)
    if (keyCtx.status === 'invalid') return false
    const evaluatedOrgId = scope.tenantWide ? null : (scope.organizationId ?? keyCtx.keyOrganizationId)
    if (keyCtx.keyOrganizationId) {
      if (scope.tenantWide) return false
      if (scope.organizationId && scope.organizationId !== keyCtx.keyOrganizationId) return false
    }
    const roleCtx = await this.loadApiKeyRoleGrantContext(
      keyCtx,
      transactionEm,
      scope.includeDeletedOrganization === true,
    )
    // Only the EntityManager variant of the OSS check passes `includeDeletedOrganization` on to the key owner.
    const ossCheckEm = transactionEm ?? (scope.includeDeletedOrganization ? this.accessScopeEm.fork() : undefined)
    const keyAllowed = roleCtx
      ? this.authorizeWithGrants(roleCtx, required, evaluatedOrgId, scope.tenantWide === true)
      : ossCheckEm
        ? await super.userHasAllFeaturesWithEntityManager(ossCheckEm, principalId, required, scope)
        : await super.userHasAllFeatures(principalId, required, scope)
    if (!keyAllowed) return false
    if (!keyCtx.bound || !keyCtx.ownerId) return true
    const ownerScope: AclScope = {
      ...scope,
      tenantId: keyCtx.tenantId,
      organizationId: evaluatedOrgId,
    }
    const ownerAllowed = transactionEm
      ? await this.userHasAllFeaturesWithEntityManager(transactionEm, keyCtx.ownerId, required, ownerScope)
      : await this.userHasAllFeatures(keyCtx.ownerId, required, ownerScope)
    if (!ownerAllowed) return false
    if (evaluatedOrgId !== null || scope.tenantWide) return true
    // Without a selected company both sides pass on their own; the key is usable only where they overlap.
    const access = await this.apiKeyOrganizationAccess(principalId, keyCtx, roleCtx, required, transactionEm, scope.includeDeletedOrganization === true)
    if (access.unrestricted) return true
    const candidates = await this.loadTenantOrganizationCandidates(
      keyCtx.tenantId,
      null,
      transactionEm,
      scope.includeDeletedOrganization === true,
    )
    return access.filterOrganizationIds(candidates).length > 0
  }

  private async resolveApiKeyFeatureOrganizationAccess(
    principalId: string,
    required: readonly string[],
    input: { tenantId: string | null },
    transactionEm?: EntityManager,
  ): Promise<FeatureOrganizationAccess> {
    const deny: FeatureOrganizationAccess = { unrestricted: false, filterOrganizationIds: () => [] }
    const keyCtx = await this.resolveApiKeyContext(principalId, input.tenantId, transactionEm)
    if (keyCtx.status === 'invalid') return deny
    const roleCtx = await this.loadApiKeyRoleGrantContext(keyCtx, transactionEm)
    return this.apiKeyOrganizationAccess(principalId, keyCtx, roleCtx, required, transactionEm)
  }

  private async apiKeyOrganizationAccess(
    principalId: string,
    keyCtx: Extract<ResolvedApiKeyContext, { status: 'valid' }>,
    roleCtx: GrantContext | null,
    required: readonly string[],
    transactionEm?: EntityManager,
    includeDeletedOrganization = false,
  ): Promise<FeatureOrganizationAccess> {
    const input = { tenantId: keyCtx.tenantId }
    // The OSS resolver of a delegated key also intersects its owner, without deleted companies. When those
    // count, the key side is resolved from its own role ACLs instead.
    const keyRoleCtx = roleCtx ?? (includeDeletedOrganization && keyCtx.bound
      ? await this.loadApiKeyRoleGrantContext(keyCtx, transactionEm, true, true)
      : null)
    let keyAccess: FeatureOrganizationAccess
    if (keyRoleCtx) {
      keyAccess = await this.featureOrganizationAccessFromContext(keyRoleCtx, required, false)
    } else {
      keyAccess = transactionEm
        ? await super.resolveFeatureOrganizationAccessWithEntityManager(transactionEm, principalId, required, input)
        : await super.resolveFeatureOrganizationAccess(principalId, required, input)
    }
    keyAccess = clampFeatureOrganizationAccessToOrg(keyAccess, keyCtx.keyOrganizationId)
    if (!keyCtx.bound || !keyCtx.ownerId) return keyAccess
    const ownerCtx = includeDeletedOrganization
      ? await this.loadGrantContext(keyCtx.ownerId, keyCtx.tenantId, transactionEm, { includeDeletedOrganization })
      : null
    const ownerAccess = ownerCtx
      ? await this.featureOrganizationAccessFromContext(ownerCtx, required, false)
      : transactionEm
        ? await this.resolveFeatureOrganizationAccessWithEntityManager(transactionEm, keyCtx.ownerId, required, input)
        : await this.resolveFeatureOrganizationAccess(keyCtx.ownerId, required, input)
    return intersectFeatureOrganizationAccess(keyAccess, ownerAccess)
  }

  private async filterUsersByAccessScope(
    em: EntityManager,
    userIds: string[],
    scope: { tenantId: string; organizationId: string | null },
    requiredFeatures: readonly string[],
  ): Promise<string[]> {
    const uniqueIds = Array.from(new Set(userIds)).filter((id) => !id.startsWith(API_KEY_PREFIX) && canResolveSubjectAcl(id))
    if (uniqueIds.length === 0) return []
    const users = await findWithDecryption(
      em,
      User,
      { id: { $in: uniqueIds }, tenantId: scope.tenantId, deletedAt: null } as FilterQuery<User>,
      { fields: ['id'] },
      scope,
    )
    const liveIds = new Set((Array.isArray(users) ? users : []).map((user) => String(user.id)))
    const candidateIds = userIds.filter((id) => liveIds.has(id))
    if (candidateIds.length === 0) return []

    const uniqueCandidateIds = Array.from(new Set(candidateIds))
    const grantContexts = await this.loadGrantContextsForUsers(em, uniqueCandidateIds, scope.tenantId)
    const withoutGrants = uniqueCandidateIds.filter((uid) => !grantContexts.has(uid))

    const fallbackAllowed = new Set<string>(
      withoutGrants.length === 0
        ? []
        : requiredFeatures.length === 0 && scope.organizationId !== null
          ? await super.filterUsersByOrganizationAccess(withoutGrants, {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
          })
          : await super.filterUsersByOrganizationFeatures(withoutGrants, scope, requiredFeatures),
    )

    return candidateIds.filter((uid) => {
      const context = grantContexts.get(uid)
      if (!context) return fallbackAllowed.has(uid)
      if (requiredFeatures.length > 0) {
        return this.authorizeWithGrants(context, requiredFeatures, scope.organizationId, false)
      }
      if (scope.organizationId === null) {
        return this.projectAcl(context, null, false).features.length > 0
      }
      const acl = this.projectAcl(context, scope.organizationId, false)
      return acl.features.length > 0
        && (acl.organizations === null || acl.organizations.includes(scope.organizationId))
    })
  }

  private async tenantHasAnyLiveGrants(em: EntityManager, tenantId: string): Promise<boolean> {
    const existing = await em.findOne(AccessScopeGrant, { tenantId, deletedAt: null }, { fields: ['id'] })
    return Boolean(existing)
  }

  private async resolveCachedFeatureScope(
    context: GrantContext,
    features: readonly string[],
  ): Promise<FeatureScopeResolution> {
    const cacheKey = `${FEATURE_SCOPE_CACHE_PREFIX}:${context.userId}:${context.tenantId}:${hashFingerprint(featureFingerprint(features))}`
    if (this.accessScopeCache) {
      const cached = await runInAccessScopeCacheTenant(context.tenantId, () => this.accessScopeCache!.get(cacheKey))
      if (isFeatureScopeResolution(cached)) return cached
    }
    const resolution = resolveFeatureScope(context.snapshot.grants, features, this.resolutionOptions(context))
    if (this.accessScopeCache) {
      this.cachedTenantIds.add(context.tenantId)
      await runInAccessScopeCacheTenant(context.tenantId, () => this.accessScopeCache!.set(cacheKey, resolution, {
        ttl: this.accessScopeTtlMs,
        tags: this.buildAccessScopeTags(context.userId, context.tenantId),
      }))
    }
    return resolution
  }

  private buildAccessScopeTags(userId: string, tenantId: string): string[] {
    return buildAccessScopeDecisionTags(userId, tenantId)
  }

  private resolveApiKeyContext(
    principalId: string,
    scopeTenantId: string | null,
    transactionEm?: EntityManager,
  ): Promise<ResolvedApiKeyContext> {
    return runOnPrimary(() =>
      runWithSealedReadsKept(
        () => this.resolveApiKeyContextOnPrimary(principalId, scopeTenantId, transactionEm),
        { driverOutage: true },
      ),
    )
  }

  private async resolveApiKeyContextOnPrimary(
    principalId: string,
    scopeTenantId: string | null,
    transactionEm?: EntityManager,
  ): Promise<ResolvedApiKeyContext> {
    if (!canResolveSubjectAcl(principalId)) return { status: 'invalid' }
    const keyId = normalizeId(principalId.slice(API_KEY_PREFIX.length))
    if (!keyId) return { status: 'invalid' }
    const em = transactionEm ?? this.accessScopeEm.fork()
    const key = await em.findOne(ApiKey, { id: keyId, deletedAt: null })
    if (!key) return { status: 'invalid' }
    if (key.expiresAt && key.expiresAt.getTime() < Date.now()) return { status: 'invalid' }
    const keyTenantId = normalizeId(key.tenantId)
    const tenantId = normalizeId(scopeTenantId) ?? keyTenantId
    if (!tenantId) return { status: 'invalid' }
    if (keyTenantId && keyTenantId !== tenantId) return { status: 'invalid' }

    const delegated = resolveDelegatedKeyOwner(key)
    if (delegated.bound) {
      if (!delegated.ownerId || !keyTenantId || keyTenantId !== tenantId) {
        return { status: 'invalid' }
      }
      const owner = await findOneWithDecryption(
        em,
        User,
        { id: delegated.ownerId, tenantId, deletedAt: null } as FilterQuery<User>,
        {},
        { tenantId, organizationId: null },
      )
      if (!owner) return { status: 'invalid' }
    }

    const roleIds = await resolveApiKeyRoleIds(em, key, tenantId)
    const keyOrganizationId = normalizeId(key.organizationId)
    return {
      status: 'valid',
      key,
      tenantId,
      bound: delegated.bound,
      ownerId: delegated.ownerId,
      keyOrganizationId,
      roleIds,
    }
  }

  private loadApiKeyRoleGrantContext(
    keyCtx: Extract<ResolvedApiKeyContext, { status: 'valid' }>,
    transactionEm?: EntityManager,
    includeDeletedOrganization = false,
    allowWithoutGrants = false,
  ): Promise<GrantContext | null> {
    return runOnPrimary(() =>
      runWithSealedReadsKept(
        () => this.loadApiKeyRoleGrantContextOnPrimary(keyCtx, transactionEm, includeDeletedOrganization, allowWithoutGrants),
        { driverOutage: true },
      ),
    )
  }

  private async loadApiKeyRoleGrantContextOnPrimary(
    keyCtx: Extract<ResolvedApiKeyContext, { status: 'valid' }>,
    transactionEm?: EntityManager,
    includeDeletedOrganization = false,
    allowWithoutGrants = false,
  ): Promise<GrantContext | null> {
    if (!keyCtx.roleIds.length) return null
    const em = transactionEm ?? this.accessScopeEm.fork()
    const boundOwnerId = keyCtx.bound && keyCtx.ownerId ? keyCtx.ownerId : null
    const grantWhere: FilterQuery<AccessScopeGrant> = boundOwnerId
      ? {
        tenantId: keyCtx.tenantId,
        deletedAt: null,
        $or: [
          { subjectKind: 'role', subjectId: { $in: keyCtx.roleIds } },
          { subjectKind: 'role_assignment', subjectId: boundOwnerId, roleId: { $in: keyCtx.roleIds } },
          { subjectKind: 'user', subjectId: boundOwnerId, replacesGeneral: true },
        ],
      }
      : {
        tenantId: keyCtx.tenantId,
        deletedAt: null,
        subjectKind: 'role',
        subjectId: { $in: keyCtx.roleIds },
      }
    const rawGrantRows = await em.find(AccessScopeGrant, grantWhere)
    if (!rawGrantRows.length && !allowWithoutGrants) return null

    const roleAclRows = await em.find(
      RoleAcl,
      { tenantId: keyCtx.tenantId, deletedAt: null, role: { $in: keyCtx.roleIds, deletedAt: null } } as FilterQuery<RoleAcl>,
    )
    const normalizedRoleAcls = roleAclRows
      .map((acl) => ({
        roleId: readAclRoleId(acl),
        isSuperAdmin: acl.isSuperAdmin === true,
        features: isStringList(acl.featuresJson) ? [...acl.featuresJson] : [],
        organizations: readRoleOrganizations(acl.organizationsJson),
      }))
      .filter((acl): acl is { roleId: string; isSuperAdmin: boolean; features: string[]; organizations: string[] | null } => !!acl.roleId)
    const roleFeaturePool = Array.from(new Set(
      normalizedRoleAcls.flatMap((acl) => (acl.isSuperAdmin ? ['*'] : acl.features)),
    ))
    const grantRows = rawGrantRows.flatMap((row) => {
      const base = {
        id: row.id,
        subjectKind: row.subjectKind,
        subjectId: row.subjectId,
        roleId: row.roleId ?? null,
        featurePatterns: isStringList(row.featurePatterns) ? [...row.featurePatterns] : null,
        organizationIds: isStringList(row.organizationIds) ? [...row.organizationIds] : null,
        includeDescendants: row.includeDescendants === true,
        replacesGeneral: row.replacesGeneral === true,
        restrictions: row.restrictions && typeof row.restrictions === 'object' ? { ...row.restrictions } : {},
      }
      if (row.subjectKind !== 'user') return [base]
      if (!boundOwnerId || !base.replacesGeneral || !base.featurePatterns?.length || roleFeaturePool.length === 0) {
        return []
      }
      const matchedFromRoles = roleFeaturePool.filter((feature) => patternsCoverFeature(feature, base.featurePatterns!))
      const matchedFromGrant = base.featurePatterns.filter((pattern) => patternsCoverFeature(pattern, roleFeaturePool))
      const scopedPatterns = Array.from(new Set([...matchedFromRoles, ...matchedFromGrant]))
      if (scopedPatterns.length === 0) return []
      return [{ ...base, featurePatterns: scopedPatterns }]
    })
    if (!grantRows.length && !allowWithoutGrants) return null

    const assemblyInput = {
      isHomeTenant: true,
      userId: boundOwnerId ?? '',
      userAcl: null,
      assignments: keyCtx.roleIds.map((roleId) => ({ roleId })),
      roleAcls: normalizedRoleAcls,
      grantRows,
    }
    if (!allowWithoutGrants && !hasApplicableGrantRows(assemblyInput)) return null
    const grants = assembleResolvedGrants(assemblyInput)
    if (!allowWithoutGrants && !keyCtx.keyOrganizationId && hasUnrestrictedSuperAdminGrant(grants)) return null

    const organizationList = await this.loadTenantOrganizationCandidates(
      keyCtx.tenantId,
      null,
      em,
      includeDeletedOrganization,
    )
    return {
      userId: `${API_KEY_PREFIX}${keyCtx.key.id}`,
      tenantId: keyCtx.tenantId,
      snapshot: {
        grants,
        descendants: buildDescendantIndex(organizationList),
        organizationOrder: organizationList.map((organization) => organization.id),
      },
    }
  }

  private async loadTenantOrganizationCandidates(
    tenantId: string,
    organizationIds: readonly string[] | null = null,
    transactionEm?: EntityManager,
    includeDeletedOrganization = false,
  ): Promise<Array<{ id: string; ancestorIds: string[] }>> {
    const organizations = await findWithDecryption(
      transactionEm ?? this.accessScopeEm.fork(),
      Organization,
      {
        tenant: tenantId,
        ...(includeDeletedOrganization ? {} : { deletedAt: null }),
        ...(organizationIds ? { id: { $in: [...organizationIds] } } : {}),
      } as FilterQuery<Organization>,
      { fields: ['id', 'ancestorIds'], orderBy: { id: 'asc' } },
      { tenantId, organizationId: null },
    )
    return (Array.isArray(organizations) ? organizations : []).map((organization) => ({
      id: String(organization.id),
      ancestorIds: isStringList(organization.ancestorIds) ? organization.ancestorIds : [],
    }))
  }

  /**
   * Grant snapshots are read on the primary (a replica lagging behind a revoked grant must never be
   * cached as current), with sealed reads kept like the core ACL loader. With `transactionEm` or
   * `includeDeletedOrganization` the snapshot is read directly and neither read from nor written to cache.
   */
  private loadGrantContext(
    userId: string,
    scopeTenantId: string | null,
    transactionEm?: EntityManager,
    options?: { includeDeletedOrganization?: boolean },
  ): Promise<GrantContext | null> {
    return runOnPrimary(() =>
      runWithSealedReadsKept(
        () => this.loadGrantContextOnPrimary(userId, scopeTenantId, transactionEm, options),
        { driverOutage: true },
      ),
    )
  }

  private async loadGrantContextOnPrimary(
    userId: string,
    scopeTenantId: string | null,
    transactionEm?: EntityManager,
    options?: { includeDeletedOrganization?: boolean },
  ): Promise<GrantContext | null> {
    if (!canResolveSubjectAcl(userId)) return null
    const tenantId = normalizeId(scopeTenantId) ?? await this.resolveUserTenantId(userId, transactionEm)
    if (!tenantId) return null
    const includeDeletedOrganization = options?.includeDeletedOrganization === true
    const cacheKey = `${SNAPSHOT_CACHE_PREFIX}:${userId}:${tenantId}`
    const useCache = !transactionEm && !includeDeletedOrganization
    let snapshot: AccessScopeSnapshot | null = null
    if (useCache && this.accessScopeCache) {
      const cached = await runInAccessScopeCacheTenant(tenantId, () => this.accessScopeCache!.get(cacheKey))
      if (isAccessScopeSnapshot(cached)) snapshot = cached
    }
    if (!snapshot) {
      snapshot = await this.querySnapshot(userId, tenantId, transactionEm, includeDeletedOrganization)
      if (useCache && this.accessScopeCache) {
        this.cachedTenantIds.add(tenantId)
        await runInAccessScopeCacheTenant(tenantId, () => this.accessScopeCache!.set(cacheKey, snapshot, {
          ttl: this.accessScopeTtlMs,
          tags: this.buildAccessScopeTags(userId, tenantId),
        }))
      }
    }
    if (!snapshot.grants) return null
    return { userId, tenantId, snapshot: { ...snapshot, grants: snapshot.grants } }
  }

  /**
   * Batched, uncached counterpart of `loadGrantContext` for live users of `tenantId`. The number of queries
   * does not depend on the number of users. Users without an applicable grant are absent from the result.
   */
  private loadGrantContextsForUsers(
    em: EntityManager,
    userIds: readonly string[],
    tenantId: string,
  ): Promise<Map<string, GrantContext>> {
    return runOnPrimary(() =>
      runWithSealedReadsKept(
        () => this.loadGrantContextsForUsersOnPrimary(em, userIds, tenantId),
        { driverOutage: true },
      ),
    )
  }

  private async loadGrantContextsForUsersOnPrimary(
    em: EntityManager,
    userIds: readonly string[],
    tenantId: string,
  ): Promise<Map<string, GrantContext>> {
    const contexts = new Map<string, GrantContext>()
    if (userIds.length === 0) return contexts
    const users = [...userIds]
    const userAclRows = await em.find(
      UserAcl,
      { user: { $in: users }, tenantId, deletedAt: null } as FilterQuery<UserAcl>,
      { orderBy: { createdAt: 'desc', id: 'desc' } },
    )
    const userAcls = new Map<string, UserAcl>()
    for (const acl of userAclRows) {
      const userId = readRelationId(acl.user)
      if (userId && !userAcls.has(userId)) userAcls.set(userId, acl)
    }
    const roleUserIds = users.filter((userId) => !userAcls.has(userId))
    const links = roleUserIds.length
      ? await findWithDecryption(
        em,
        UserRole,
        { user: { $in: roleUserIds }, deletedAt: null, role: { tenantId, deletedAt: null } } as FilterQuery<UserRole>,
        { populate: ['role'] },
        { tenantId, organizationId: null },
      )
      : []
    const rolesByUser = new Map<string, Set<string>>()
    for (const link of Array.isArray(links) ? links : []) {
      const userId = readRelationId(link.user)
      const roleId = readRoleId(link)
      if (!userId || !roleId) continue
      const roles = rolesByUser.get(userId) ?? new Set<string>()
      roles.add(roleId)
      rolesByUser.set(userId, roles)
    }
    const roleIds = Array.from(new Set(Array.from(rolesByUser.values()).flatMap((roles) => Array.from(roles))))

    const subjectFilters: FilterQuery<AccessScopeGrant>[] = [{ subjectKind: 'user', subjectId: { $in: users } }]
    if (roleIds.length) {
      subjectFilters.push({ subjectKind: 'role_assignment', subjectId: { $in: roleUserIds }, roleId: { $in: roleIds } })
      subjectFilters.push({ subjectKind: 'role', subjectId: { $in: roleIds } })
    }
    const grantRows = await em.find(AccessScopeGrant, { tenantId, deletedAt: null, $or: subjectFilters })
    if (!grantRows.length) return contexts
    const roleAclRows = roleIds.length
      ? await em.find(RoleAcl, { tenantId, deletedAt: null, role: { $in: roleIds, deletedAt: null } } as FilterQuery<RoleAcl>)
      : []
    const grantsBySubject = new Map<string, AccessScopeGrant[]>()
    for (const row of grantRows) {
      const rows = grantsBySubject.get(row.subjectId) ?? []
      rows.push(row)
      grantsBySubject.set(row.subjectId, rows)
    }
    const roleAclsByRole = new Map<string, RoleAcl[]>()
    for (const acl of roleAclRows) {
      const roleId = readAclRoleId(acl)
      if (!roleId) continue
      const rows = roleAclsByRole.get(roleId) ?? []
      rows.push(acl)
      roleAclsByRole.set(roleId, rows)
    }

    const assemblies: GrantAssemblyInput[] = []
    for (const userId of users) {
      const userRoleIds = Array.from(rolesByUser.get(userId) ?? [])
      const assemblyInput = buildUserAssemblyInput({
        isHomeTenant: true,
        userId,
        userAcl: userAcls.get(userId) ?? null,
        roleIds: userRoleIds,
        roleAclRows: userRoleIds.flatMap((roleId) => roleAclsByRole.get(roleId) ?? []),
        grantRows: [userId, ...userRoleIds].flatMap((subjectId) => grantsBySubject.get(subjectId) ?? []),
      })
      if (hasApplicableGrantRows(assemblyInput)) assemblies.push(assemblyInput)
    }
    if (assemblies.length === 0) return contexts
    const globalAcls = await super.loadAclsForUsersWithEntityManager(
      em,
      assemblies.map((assembly) => assembly.userId),
      { tenantId, organizationId: null },
    )
    const organizationList = await this.loadTenantOrganizationCandidates(tenantId, null, em)
    const descendants = buildDescendantIndex(organizationList)
    const organizationOrder = organizationList.map((organization) => organization.id)
    for (const assembly of assemblies) {
      const globalAcl = globalAcls.get(assembly.userId)
      if (globalAcl?.isSuperAdmin && globalAcl.organizations === null) continue
      const grants = assembleResolvedGrants(assembly)
      if (hasUnrestrictedSuperAdminGrant(grants)) continue
      contexts.set(assembly.userId, {
        userId: assembly.userId,
        tenantId,
        snapshot: { grants, descendants, organizationOrder },
      })
    }
    return contexts
  }

  private async resolveUserTenantId(userId: string, transactionEm?: EntityManager): Promise<string | null> {
    const user = await findOneWithDecryption(
      transactionEm ?? this.accessScopeEm.fork(),
      User,
      { id: userId },
      {},
      { tenantId: null, organizationId: null },
    )
    return normalizeId(user?.tenantId)
  }

  private async querySnapshot(
    userId: string,
    tenantId: string,
    transactionEm?: EntityManager,
    includeDeletedOrganization = false,
  ): Promise<AccessScopeSnapshot> {
    const inert: AccessScopeSnapshot = { grants: null, descendants: {}, organizationOrder: [] }
    const em = transactionEm ?? this.accessScopeEm.fork()
    const user = await findOneWithDecryption(em, User, { id: userId }, {}, { tenantId: null, organizationId: null })
    if (!user) return inert

    const userAcl = await em.findOne(
      UserAcl,
      { user: userId, tenantId, deletedAt: null } as FilterQuery<UserAcl>,
      { orderBy: { createdAt: 'desc', id: 'desc' } },
    )
    const links = userAcl
      ? []
      : await findWithDecryption(
        em,
        UserRole,
        { user: userId, deletedAt: null, role: { tenantId, deletedAt: null } } as FilterQuery<UserRole>,
        { populate: ['role'] },
        { tenantId, organizationId: null },
      )
    const roleIds = Array.from(new Set(
      (Array.isArray(links) ? links : [])
        .map((link) => readRoleId(link))
        .filter((roleId): roleId is string => !!roleId),
    ))

    const subjectFilters: FilterQuery<AccessScopeGrant>[] = [{ subjectKind: 'user', subjectId: userId }]
    if (roleIds.length) {
      subjectFilters.push({ subjectKind: 'role_assignment', subjectId: userId, roleId: { $in: roleIds } })
      subjectFilters.push({ subjectKind: 'role', subjectId: { $in: roleIds } })
    }
    const grantRows = await em.find(AccessScopeGrant, { tenantId, deletedAt: null, $or: subjectFilters })
    if (!grantRows.length) return inert

    const roleAclRows = roleIds.length
      ? await em.find(RoleAcl, { tenantId, deletedAt: null, role: { $in: roleIds, deletedAt: null } } as FilterQuery<RoleAcl>)
      : []
    const assemblyInput = buildUserAssemblyInput({
      isHomeTenant: user.tenantId === tenantId,
      userId,
      userAcl,
      roleIds,
      roleAclRows,
      grantRows,
    })
    if (!hasApplicableGrantRows(assemblyInput)) return inert
    const globalScope = { tenantId, organizationId: null }
    const globalAcl = transactionEm
      ? await super.loadAclWithEntityManager(transactionEm, userId, globalScope)
      : await super.loadAcl(userId, globalScope)
    if (globalAcl.isSuperAdmin && globalAcl.organizations === null) return inert

    const grants = assembleResolvedGrants(assemblyInput)
    if (hasUnrestrictedSuperAdminGrant(grants)) return inert
    const organizationList = await this.loadTenantOrganizationCandidates(
      tenantId,
      null,
      em,
      includeDeletedOrganization,
    )
    return {
      grants,
      descendants: buildDescendantIndex(organizationList),
      organizationOrder: organizationList.map((organization) => organization.id),
    }
  }
}
