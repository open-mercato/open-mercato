import { createHash } from 'node:crypto'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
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
import { authorizeFeatures, resolveEffectiveFeatures } from '@open-mercato/shared/security/featurePolicy'
import { AccessScopeGrant } from '../data/entities'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import {
  explainOrganizationsForFeature,
  explainRestrictionsForFeature,
  featureFingerprint,
  grantCoversOrganization,
  hasUnrestrictedSuperAdminGrant,
  isOrganizationAllowedForFeatures,
  normalizeRequiredFeatures,
  pickAdjustedSelection,
  resolveFeatureRestrictions,
  resolveFeatureScope,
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
} from '../lib/grantAssembly'
import {
  buildAccessScopeDecisionTags,
  buildAccessScopeTenantCacheTag,
  buildAccessScopeUserCacheTag,
} from '../lib/cacheTags'
import type { RowAccessScope } from '../lib/rowAccess'

type AclScope = { tenantId: string | null; organizationId: string | null }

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

function readRoleId(link: UserRole): string | null {
  const role = link.role as unknown
  if (typeof role === 'string') return normalizeId(role)
  if (role && typeof role === 'object') return normalizeId((role as { id?: unknown }).id)
  return null
}

function readAclRoleId(acl: RoleAcl): string | null {
  const role = (acl as unknown as { role?: unknown }).role
  if (typeof role === 'string') return normalizeId(role)
  if (role && typeof role === 'object') return normalizeId((role as { id?: unknown }).id)
  return null
}

function hashFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

export class EnterpriseRbacService extends RbacService {
  private readonly accessScopeEm: EntityManager
  private readonly accessScopeCache: CacheStrategy | null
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

  async invalidateAccessScopeCache(input: { userId?: string | null; tenantId?: string | null }): Promise<void> {
    if (!this.accessScopeCache) return
    const tags = [
      ...(input.userId ? [buildAccessScopeUserCacheTag(input.userId)] : []),
      ...(input.tenantId ? [buildAccessScopeTenantCacheTag(input.tenantId)] : []),
    ]
    if (tags.length) await this.accessScopeCache.deleteByTags(tags)
  }

  override async loadAcl(userId: string, scope: AclScope): Promise<AclResult> {
    if (userId.startsWith(API_KEY_PREFIX)) return super.loadAcl(userId, scope)
    const context = await this.loadGrantContext(userId, scope.tenantId)
    if (!context) return super.loadAcl(userId, scope)
    return this.projectAcl(context, scope.organizationId)
  }

  override async loadAclWithEntityManager(em: EntityManager, userId: string, scope: AclScope): Promise<AclResult> {
    if (userId.startsWith(API_KEY_PREFIX)) return super.loadAclWithEntityManager(em, userId, scope)
    const context = await this.loadGrantContext(userId, scope.tenantId, em)
    if (!context) return super.loadAclWithEntityManager(em, userId, scope)
    return this.projectAcl(context, scope.organizationId)
  }

  override async userHasAllFeatures(userId: string, required: string[], scope: AclScope): Promise<boolean> {
    if (!required.length) return true
    if (userId.startsWith(API_KEY_PREFIX)) {
      if (!await super.userHasAllFeatures(userId, required, scope)) return false
      const ownerId = await this.resolveApiKeyOwnerId(userId)
      return ownerId ? this.userHasAllFeatures(ownerId, required, scope) : true
    }
    const context = await this.loadGrantContext(userId, scope.tenantId)
    if (!context) return super.userHasAllFeatures(userId, required, scope)
    return this.authorizeWithGrants(context, required, scope.organizationId)
  }

  override async userHasAllFeaturesWithEntityManager(
    em: EntityManager,
    userId: string,
    required: string[],
    scope: AclScope,
  ): Promise<boolean> {
    if (!required.length) return true
    if (userId.startsWith(API_KEY_PREFIX)) {
      if (!await super.userHasAllFeaturesWithEntityManager(em, userId, required, scope)) return false
      const ownerId = await this.resolveApiKeyOwnerId(userId)
      return ownerId ? this.userHasAllFeaturesWithEntityManager(em, ownerId, required, scope) : true
    }
    const context = await this.loadGrantContext(userId, scope.tenantId, em)
    if (!context) return super.userHasAllFeaturesWithEntityManager(em, userId, required, scope)
    return this.authorizeWithGrants(context, required, scope.organizationId)
  }

  override async getEffectiveFeatures(userId: string, scope: AclScope): Promise<string[]> {
    const effective = await super.getEffectiveFeatures(userId, scope)
    if (userId.startsWith(API_KEY_PREFIX)) return effective
    const context = await this.loadGrantContext(userId, scope.tenantId)
    if (!context) return effective
    return effective.filter((feature) => this.authorizeWithGrants(context, [feature], scope.organizationId))
  }

  override async resolveFeatureOrganizationAccess(
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<FeatureOrganizationAccess> {
    if (!required.length || !input.tenantId || userId.startsWith(API_KEY_PREFIX)) {
      return super.resolveFeatureOrganizationAccess(userId, required, input)
    }
    const context = await this.loadGrantContext(userId, input.tenantId)
    if (!context) return super.resolveFeatureOrganizationAccess(userId, required, input)
    if (!authorizeFeatures([...required], { grantedFeatures: [...required] })) {
      return { unrestricted: false, filterOrganizationIds: () => [] }
    }
    const resolution = await this.resolveCachedFeatureScope(context, required)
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

  async resolveFeatureRestrictionScope(
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<RestrictionScope> {
    const features = normalizeRequiredFeatures(required)
    const tenantId = normalizeId(input.tenantId)
    if (!features.length || !tenantId) return {}
    const subjectId = await this.resolveGrantSubjectId(userId)
    if (!subjectId) return {}
    const context = await this.loadGrantContext(subjectId, tenantId)
    if (!context) return {}
    return resolveFeatureRestrictions(context.snapshot.grants, features).intersection
  }

  async resolveRowAccessScope(
    principalId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ): Promise<RowAccessScopeResolution> {
    const tenantId = normalizeId(input.tenantId)
    const subjectId = await this.resolveGrantSubjectId(principalId)
    if (!tenantId || !subjectId) return { subjectId, scope: null }
    const context = await this.loadGrantContext(subjectId, tenantId)
    if (!context) return { subjectId, scope: null }
    const features = normalizeRequiredFeatures(required)
    if (!features.length) {
      return { subjectId, scope: { organizations: null, restrictions: resolveRestrictionsAcrossGrants(context.snapshot.grants) } }
    }
    const organizations = (await this.resolveCachedFeatureScope(context, features)).intersection
    const restrictions = resolveFeatureRestrictions(context.snapshot.grants, features).intersection
    return { subjectId, scope: { organizations, restrictions } }
  }

  async resolveRelationshipBroadScope(
    principalId: string,
    feature: string | null,
    input: { tenantId: string | null },
  ): Promise<RelationshipBroadScope> {
    const tenantId = normalizeId(input.tenantId)
    const subjectId = await this.resolveGrantSubjectId(principalId)
    const principal = normalizeId(principalId)
    if (!tenantId || !subjectId || !principal) return { subjectId, organizations: [] }
    const broadFeature = normalizeId(feature)
    if (!broadFeature) {
      if (principal.startsWith(API_KEY_PREFIX)) return { subjectId, organizations: [] }
      const acl = await this.loadAcl(principal, { tenantId, organizationId: null })
      return { subjectId, organizations: acl.isSuperAdmin && acl.organizations === null ? null : [] }
    }
    if (!principal.startsWith(API_KEY_PREFIX)) {
      const context = await this.loadGrantContext(subjectId, tenantId)
      if (context) {
        return { subjectId, organizations: (await this.resolveCachedFeatureScope(context, [broadFeature])).intersection }
      }
    }
    const access = await this.resolveFeatureOrganizationAccess(principal, [broadFeature], { tenantId })
    if (access.unrestricted) return { subjectId, organizations: null }
    const candidates = await this.loadTenantOrganizationCandidates(tenantId)
    return { subjectId, organizations: access.filterOrganizationIds(candidates) }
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
    const subjectId = await this.resolveGrantSubjectId(principalId)
    const principal = normalizeId(principalId)
    if (!tenantId || !subjectId || !principal) return { subjectId, organizations: [] }
    const required = normalizeRequiredFeatures(features)
    if (!required.length) {
      const acl = await this.loadAcl(principal, { tenantId, organizationId: null })
      return { subjectId, organizations: acl.organizations === null ? null : [...acl.organizations] }
    }
    if (!principal.startsWith(API_KEY_PREFIX)) {
      const context = await this.loadGrantContext(subjectId, tenantId)
      if (context) {
        return { subjectId, organizations: (await this.resolveCachedFeatureScope(context, required)).intersection }
      }
    }
    const access = await this.resolveFeatureOrganizationAccess(principal, required, { tenantId })
    if (access.unrestricted) return { subjectId, organizations: null }
    const candidates = await this.loadTenantOrganizationCandidates(tenantId)
    return { subjectId, organizations: access.filterOrganizationIds(candidates) }
  }

  async resolveEffectiveOrganization(input: ResolveEffectiveOrganizationInput): Promise<EffectiveOrganizationResolution | null> {
    const tenantId = normalizeId(input.tenantId) ?? normalizeId(input.auth.tenantId)
    const required = normalizeRequiredFeatures(input.requiredFeatures)
    if (!tenantId || !required.length) return null
    const subjectId = await this.resolveGrantSubjectId(input.auth.sub)
    if (!subjectId) return null
    const context = await this.loadGrantContext(subjectId, tenantId)
    if (!context) return null

    const featureSets = [
      required,
      ...(input.legacyFeatureSets ?? []).map((featureSet) => normalizeRequiredFeatures(featureSet)).filter((set) => set.length > 0),
    ]
    const scopes: OrganizationScope[] = []
    for (const featureSet of featureSets) {
      scopes.push((await this.resolveCachedFeatureScope(context, featureSet)).intersection)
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
    const selection = pickAdjustedSelection({
      preferredId,
      allowedIds: allowed,
      homeOrgId,
      orderedOrgIds: context.snapshot.organizationOrder,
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

  private authorizeWithGrants(context: GrantContext, required: readonly string[], organizationId: string | null): boolean {
    const scopeAllowed = isOrganizationAllowedForFeatures(
      context.snapshot.grants,
      required,
      organizationId,
      this.resolutionOptions(context),
    )
    return authorizeFeatures([...required], { grantedFeatures: [...required], scopeAllowed })
  }

  private projectAcl(context: GrantContext, organizationId: string | null): AclResult {
    const grants = context.snapshot.grants
    const options = this.resolutionOptions(context)
    const features = listGrantFeatureCandidates(grants)
      .filter((feature) => isOrganizationAllowedForFeatures(grants, [feature], organizationId, options))
    const organizations = unionOrganizationScopes(grants.map((grant) => {
      if (grant.organizationIds === null || grant.organizationIds.includes(ACCESS_SCOPE_ALL)) return null
      return grant.includeDescendants ? options.expandDescendants(grant.organizationIds) : [...grant.organizationIds]
    }))
    return { isSuperAdmin: false, features, organizations }
  }

  private async resolveCachedFeatureScope(
    context: GrantContext,
    features: readonly string[],
  ): Promise<FeatureScopeResolution> {
    const cacheKey = `${FEATURE_SCOPE_CACHE_PREFIX}:${context.userId}:${context.tenantId}:${hashFingerprint(featureFingerprint(features))}`
    if (this.accessScopeCache) {
      const cached = await this.accessScopeCache.get(cacheKey)
      if (isFeatureScopeResolution(cached)) return cached
    }
    const resolution = resolveFeatureScope(context.snapshot.grants, features, this.resolutionOptions(context))
    if (this.accessScopeCache) {
      await this.accessScopeCache.set(cacheKey, resolution, {
        ttl: this.accessScopeTtlMs,
        tags: this.buildAccessScopeTags(context.userId, context.tenantId),
      })
    }
    return resolution
  }

  private buildAccessScopeTags(userId: string, tenantId: string): string[] {
    return buildAccessScopeDecisionTags(userId, tenantId)
  }

  private async resolveApiKeyOwnerId(principalId: string): Promise<string | null> {
    const key = await this.accessScopeEm.fork().findOne(ApiKey, {
      id: principalId.slice(API_KEY_PREFIX.length),
      deletedAt: null,
    })
    return normalizeId(key?.sessionUserId)
  }

  private async resolveGrantSubjectId(principalId: string | null | undefined): Promise<string | null> {
    const id = normalizeId(principalId)
    if (!id) return null
    return id.startsWith(API_KEY_PREFIX) ? this.resolveApiKeyOwnerId(id) : id
  }

  private async loadTenantOrganizationCandidates(
    tenantId: string,
  ): Promise<Array<{ id: string; ancestorIds: string[] }>> {
    const organizations = await findWithDecryption(
      this.accessScopeEm.fork(),
      Organization,
      { tenant: tenantId, deletedAt: null } as FilterQuery<Organization>,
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
   * cached as current), with sealed reads kept like the core ACL loader. With `transactionEm` the
   * snapshot is read inside the caller's transaction and neither read from nor written to the cache.
   */
  private loadGrantContext(
    userId: string,
    scopeTenantId: string | null,
    transactionEm?: EntityManager,
  ): Promise<GrantContext | null> {
    return runOnPrimary(() =>
      runWithSealedReadsKept(() => this.loadGrantContextOnPrimary(userId, scopeTenantId, transactionEm), { driverOutage: true }),
    )
  }

  private async loadGrantContextOnPrimary(
    userId: string,
    scopeTenantId: string | null,
    transactionEm?: EntityManager,
  ): Promise<GrantContext | null> {
    const tenantId = normalizeId(scopeTenantId) ?? await this.resolveUserTenantId(userId, transactionEm)
    if (!tenantId) return null
    const cacheKey = `${SNAPSHOT_CACHE_PREFIX}:${userId}:${tenantId}`
    const useCache = !transactionEm
    let snapshot: AccessScopeSnapshot | null = null
    if (useCache && this.accessScopeCache) {
      const cached = await this.accessScopeCache.get(cacheKey)
      if (isAccessScopeSnapshot(cached)) snapshot = cached
    }
    if (!snapshot) {
      snapshot = await this.querySnapshot(userId, tenantId, transactionEm)
      if (useCache && this.accessScopeCache) {
        await this.accessScopeCache.set(cacheKey, snapshot, {
          ttl: this.accessScopeTtlMs,
          tags: this.buildAccessScopeTags(userId, tenantId),
        })
      }
    }
    if (!snapshot.grants) return null
    return { userId, tenantId, snapshot: { ...snapshot, grants: snapshot.grants } }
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

  private async querySnapshot(userId: string, tenantId: string, transactionEm?: EntityManager): Promise<AccessScopeSnapshot> {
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
    const assignments = roleIds.map((roleId) => ({ roleId }))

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
    const assemblyInput = {
      isHomeTenant: user.tenantId === tenantId,
      userId,
      userAcl: userAcl
        ? {
          isSuperAdmin: userAcl.isSuperAdmin === true,
          features: isStringList(userAcl.featuresJson) ? [...userAcl.featuresJson] : [],
          organizations: readRoleOrganizations(userAcl.organizationsJson),
        }
        : null,
      assignments,
      roleAcls: roleAclRows
        .map((acl) => ({
          roleId: readAclRoleId(acl),
          isSuperAdmin: acl.isSuperAdmin === true,
          features: isStringList(acl.featuresJson) ? [...acl.featuresJson] : [],
          organizations: readRoleOrganizations(acl.organizationsJson),
        }))
        .filter((acl): acl is { roleId: string; isSuperAdmin: boolean; features: string[]; organizations: string[] | null } => !!acl.roleId),
      grantRows: grantRows.map((row) => ({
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
    if (!hasApplicableGrantRows(assemblyInput)) return inert
    const globalScope = { tenantId, organizationId: null }
    const globalAcl = transactionEm
      ? await super.loadAclWithEntityManager(transactionEm, userId, globalScope)
      : await super.loadAcl(userId, globalScope)
    if (globalAcl.isSuperAdmin && globalAcl.organizations === null) return inert

    const grants = assembleResolvedGrants(assemblyInput)
    if (hasUnrestrictedSuperAdminGrant(grants)) return inert
    const organizations = await findWithDecryption(
      em,
      Organization,
      { tenant: tenantId, deletedAt: null } as FilterQuery<Organization>,
      { fields: ['id', 'ancestorIds'], orderBy: { id: 'asc' } },
      { tenantId, organizationId: null },
    )
    const organizationList = (Array.isArray(organizations) ? organizations : []).map((organization) => ({
      id: String(organization.id),
      ancestorIds: isStringList(organization.ancestorIds) ? organization.ancestorIds : [],
    }))
    return {
      grants,
      descendants: buildDescendantIndex(organizationList),
      organizationOrder: organizationList.map((organization) => organization.id),
    }
  }
}
