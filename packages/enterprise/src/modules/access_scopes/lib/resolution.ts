import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'
import { ACCESS_SCOPE_ALL } from '../data/validators'

export function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

export type ResolvedGrantOrigin = 'oss_role_acl' | 'oss_user_acl' | 'role_assignment' | 'role' | 'user'

export type ResolvedGrant = {
  origin: ResolvedGrantOrigin
  subjectId?: string
  grantId?: string
  features: string[]
  featurePatterns: string[] | null
  organizationIds: string[] | null
  includeDescendants: boolean
  replacesGeneral: boolean
  restrictions: Record<string, string[]>
  isSuperAdmin: boolean
}

export type ResolutionOptions = {
  expandDescendants: (organizationIds: string[]) => string[]
}

export type OrganizationScope = string[] | null

export type FeatureScopeResolution = {
  perFeature: Record<string, OrganizationScope>
  intersection: OrganizationScope
}

export type FeatureOrganizationExplanation = {
  unrestrictedSuperAdmin: boolean
  covering: ResolvedGrant[]
  surviving: ResolvedGrant[]
  replacingApplied: boolean
  organizations: OrganizationScope
}

export type RestrictionScope = Record<string, string[]>

export type FeatureRestrictionResolution = {
  perFeature: Record<string, RestrictionScope>
  intersection: RestrictionScope
}

export type AdjustedSelectionInput = {
  preferredId: string | null
  allowedIds: OrganizationScope
  homeOrgId: string | null
  orderedOrgIds: string[]
}

export type AdjustedSelection = {
  effectiveId: string | null
  adjusted: boolean
}

export type GrantFingerprintInput = {
  organizationIds: string[] | null
  featurePatterns: string[] | null
  includeDescendants: boolean
  replacesGeneral: boolean
  restrictions: Record<string, string[]>
}

function uniqueInOrder(values: readonly string[]): string[] {
  return Array.from(new Set(values))
}

function canonicalList(values: readonly string[] | null): string[] | null {
  if (values === null) return null
  return uniqueInOrder(values).sort(compareCodeUnits)
}

function grantOpensAllOrganizations(grant: ResolvedGrant): boolean {
  return grant.organizationIds === null || grant.organizationIds.includes(ACCESS_SCOPE_ALL)
}

export function isUnrestrictedSuperAdminGrant(grant: ResolvedGrant): boolean {
  return grant.isSuperAdmin && grantOpensAllOrganizations(grant)
}

export function hasUnrestrictedSuperAdminGrant(grants: readonly ResolvedGrant[]): boolean {
  return grants.some(isUnrestrictedSuperAdminGrant)
}

export function isWildcardFeature(feature: string): boolean {
  return feature === '*' || feature.endsWith('.*')
}

export function patternsCoverFeature(feature: string, patterns: readonly string[]): boolean {
  return hasAllFeatures([feature], [...patterns])
}

export function intersectFeatureLists(left: readonly string[], right: readonly string[]): string[] {
  const rightList = [...right]
  const leftList = [...left]
  return uniqueInOrder([
    ...leftList.filter((feature) => hasAllFeatures([feature], rightList)),
    ...rightList.filter((feature) => hasAllFeatures([feature], leftList)),
  ])
}

export function collectNarrowerGrantPatterns(grants: readonly ResolvedGrant[], wildcard: string): string[] {
  if (!isWildcardFeature(wildcard)) return []
  const narrower = new Set<string>()
  const consider = (pattern: string) => {
    if (pattern !== wildcard && patternsCoverFeature(pattern, [wildcard])) narrower.add(pattern)
  }
  for (const grant of grants) {
    for (const feature of grant.features) consider(feature)
    for (const pattern of grant.featurePatterns ?? []) consider(pattern)
  }
  return Array.from(narrower)
}

export function collectConcreteGrantFeatures(grants: readonly ResolvedGrant[], wildcard: string): string[] {
  const concrete = new Set<string>()
  const consider = (pattern: string) => {
    if (!isWildcardFeature(pattern) && patternsCoverFeature(pattern, [wildcard])) concrete.add(pattern)
  }
  for (const grant of grants) {
    for (const feature of grant.features) consider(feature)
    for (const pattern of grant.featurePatterns ?? []) consider(pattern)
  }
  return Array.from(concrete)
}

export function grantCoversFeature(grant: ResolvedGrant, feature: string): boolean {
  if (!hasAllFeatures([feature], grant.features)) return false
  if (grant.featurePatterns === null) return true
  return hasAllFeatures([feature], grant.featurePatterns)
}

function splitCoveringGrants(grants: readonly ResolvedGrant[], feature: string): {
  covering: ResolvedGrant[]
  surviving: ResolvedGrant[]
} {
  const covering = grants.filter((grant) => grantCoversFeature(grant, feature))
  const replacing = covering.filter((grant) => grant.replacesGeneral)
  return { covering, surviving: replacing.length > 0 ? replacing : covering }
}

function selectSurvivingGrants(grants: readonly ResolvedGrant[], feature: string): ResolvedGrant[] {
  return splitCoveringGrants(grants, feature).surviving
}

function grantOrganizations(grant: ResolvedGrant, options: ResolutionOptions): string[] {
  const organizationIds = grant.organizationIds ?? []
  if (!grant.includeDescendants || organizationIds.length === 0) return organizationIds
  return options.expandDescendants(organizationIds)
}

export function grantCoversOrganization(
  grant: ResolvedGrant,
  organizationId: string,
  options: ResolutionOptions,
): boolean {
  return grantOpensAllOrganizations(grant) || grantOrganizations(grant, options).includes(organizationId)
}

function explainOrganizationsForFeatureSingle(
  grants: readonly ResolvedGrant[],
  feature: string,
  options: ResolutionOptions,
): FeatureOrganizationExplanation {
  const { covering, surviving } = splitCoveringGrants(grants, feature)
  const replacingApplied = surviving.some((grant) => grant.replacesGeneral)
  const organizations: OrganizationScope = surviving.length === 0
    ? []
    : surviving.some(grantOpensAllOrganizations)
      ? null
      : uniqueInOrder(surviving.flatMap((grant) => grantOrganizations(grant, options)))
  return { unrestrictedSuperAdmin: false, covering, surviving, replacingApplied, organizations }
}

export function explainOrganizationsForFeature(
  grants: readonly ResolvedGrant[],
  feature: string,
  options: ResolutionOptions,
): FeatureOrganizationExplanation {
  if (hasUnrestrictedSuperAdminGrant(grants)) {
    return { unrestrictedSuperAdmin: true, covering: [], surviving: [], replacingApplied: false, organizations: null }
  }
  const base = explainOrganizationsForFeatureSingle(grants, feature, options)
  if (!isWildcardFeature(feature) || base.covering.length === 0) return base
  const narrower = collectNarrowerGrantPatterns(grants, feature)
  if (narrower.length === 0) return base
  const narrowerExplanations = narrower.map((pattern) => explainOrganizationsForFeatureSingle(grants, pattern, options))
  return {
    ...base,
    replacingApplied: base.replacingApplied || narrowerExplanations.some((entry) => entry.replacingApplied),
    organizations: intersectOrganizationScopes([base.organizations, ...narrowerExplanations.map((entry) => entry.organizations)]),
  }
}

export function isFeatureAllowedInScope(
  grants: readonly ResolvedGrant[],
  feature: string,
  organizationId: string | null,
  tenantWide: boolean,
  options: ResolutionOptions,
): boolean {
  if (tenantWide) return resolveOrganizationsForFeature(grants, feature, options) === null
  return isOrganizationAllowedForFeatures(grants, [feature], organizationId, options)
}

export function isWildcardCarvedInScope(
  grants: readonly ResolvedGrant[],
  wildcard: string,
  organizationId: string | null,
  tenantWide: boolean,
  options: ResolutionOptions,
): boolean {
  if (!isWildcardFeature(wildcard)) return false
  const narrower = collectNarrowerGrantPatterns(grants, wildcard)
  return narrower.some((pattern) => !isFeatureAllowedInScope(grants, pattern, organizationId, tenantWide, options))
}

export function resolveOrganizationsForFeature(
  grants: readonly ResolvedGrant[],
  feature: string,
  options: ResolutionOptions,
): OrganizationScope {
  return explainOrganizationsForFeature(grants, feature, options).organizations
}

export function resolveBaseOrganizationsForFeature(
  grants: readonly ResolvedGrant[],
  feature: string,
  options: ResolutionOptions,
): OrganizationScope {
  if (hasUnrestrictedSuperAdminGrant(grants)) return null
  return explainOrganizationsForFeatureSingle(grants, feature, options).organizations
}

function expandableOrganizationsForFeatureSingle(
  grants: readonly ResolvedGrant[],
  feature: string,
  options: ResolutionOptions,
): OrganizationScope {
  const { surviving } = splitCoveringGrants(grants, feature)
  if (surviving.length === 0) return []
  if (surviving.some(grantOpensAllOrganizations)) return null
  return uniqueInOrder(
    surviving
      .filter((grant) => grant.includeDescendants)
      .flatMap((grant) => grantOrganizations(grant, options)),
  )
}

/**
 * Organizations for which the grantor's reach on `feature` dynamically expands to future
 * descendants (`null` = unrestricted). Grants with `includeDescendants: false` do not contribute,
 * so a company-limited admin cannot grant `includeDescendants: true` on a company they only hold
 * as an exact ID.
 */
export function resolveExpandableOrganizationsForFeature(
  grants: readonly ResolvedGrant[],
  feature: string,
  options: ResolutionOptions,
): OrganizationScope {
  if (hasUnrestrictedSuperAdminGrant(grants)) return null
  const base = explainOrganizationsForFeatureSingle(grants, feature, options)
  const baseExpandable = expandableOrganizationsForFeatureSingle(grants, feature, options)
  if (!isWildcardFeature(feature) || base.covering.length === 0) return baseExpandable
  const narrower = collectNarrowerGrantPatterns(grants, feature)
  if (narrower.length === 0) return baseExpandable
  const narrowerExpandable = narrower.map((pattern) => expandableOrganizationsForFeatureSingle(grants, pattern, options))
  return intersectOrganizationScopes([baseExpandable, ...narrowerExpandable])
}

export function intersectOrganizationScopes(scopes: readonly OrganizationScope[]): OrganizationScope {
  return scopes.reduce<OrganizationScope>((accumulated, scope) => {
    if (scope === null) return accumulated
    if (accumulated === null) return [...scope]
    const scopeSet = new Set(scope)
    return accumulated.filter((organizationId) => scopeSet.has(organizationId))
  }, null)
}

export function resolveFeatureScope(
  grants: readonly ResolvedGrant[],
  requiredFeatures: readonly string[],
  options: ResolutionOptions,
): FeatureScopeResolution {
  const features = uniqueInOrder(requiredFeatures)
  const perFeature: Record<string, OrganizationScope> = {}
  for (const feature of features) {
    perFeature[feature] = resolveOrganizationsForFeature(grants, feature, options)
  }
  const intersection = intersectOrganizationScopes(features.map((feature) => perFeature[feature]))
  return { perFeature, intersection }
}

export function isOrganizationAllowedForFeatures(
  grants: readonly ResolvedGrant[],
  requiredFeatures: readonly string[],
  organizationId: string | null,
  options: ResolutionOptions,
): boolean {
  const scopes = Object.values(resolveFeatureScope(grants, requiredFeatures, options).perFeature)
  if (organizationId === null) return scopes.every((scope) => scope === null || scope.length > 0)
  return scopes.every((scope) => scope === null || scope.includes(organizationId))
}

export type RestrictionContribution = {
  grant: ResolvedGrant
  values: string[]
}

export type DimensionRestrictionExplanation = {
  dimension: string
  unrestricted: boolean
  values: string[]
  contributors: RestrictionContribution[]
}

export type FeatureRestrictionExplanation = {
  unrestrictedSuperAdmin: boolean
  dimensions: DimensionRestrictionExplanation[]
}

function explainRestrictionsForFeatureSingle(
  grants: readonly ResolvedGrant[],
  feature: string,
): FeatureRestrictionExplanation {
  const surviving = selectSurvivingGrants(grants, feature)
  const dimensions = uniqueInOrder(surviving.flatMap((grant) => Object.keys(grant.restrictions)))
  return {
    unrestrictedSuperAdmin: false,
    dimensions: dimensions.map((dimension) => {
      const contributors = surviving
        .filter((grant) => Array.isArray(grant.restrictions[dimension]))
        .map((grant) => ({ grant, values: [...grant.restrictions[dimension]] }))
      const values = uniqueInOrder(contributors.flatMap((contribution) => contribution.values))
      const unrestricted = values.includes(ACCESS_SCOPE_ALL)
      return { dimension, unrestricted, values: unrestricted ? [] : values, contributors }
    }),
  }
}

export function explainRestrictionsForFeature(
  grants: readonly ResolvedGrant[],
  feature: string,
): FeatureRestrictionExplanation {
  if (hasUnrestrictedSuperAdminGrant(grants)) return { unrestrictedSuperAdmin: true, dimensions: [] }
  const base = explainRestrictionsForFeatureSingle(grants, feature)
  if (!isWildcardFeature(feature)) return base
  const narrower = collectNarrowerGrantPatterns(grants, feature)
  if (narrower.length === 0) return base
  const narrowerExplanations = narrower.map((pattern) => explainRestrictionsForFeatureSingle(grants, pattern))
  const allExplanations = [base, ...narrowerExplanations]
  const intersected = intersectRestrictionScopes(allExplanations.map(restrictionScopeFromExplanation))
  const allDimensions = uniqueInOrder([
    ...base.dimensions.map((entry) => entry.dimension),
    ...Object.keys(intersected),
  ])
  return {
    unrestrictedSuperAdmin: false,
    dimensions: allDimensions.map((dimension) => {
      const contributors = allExplanations.flatMap(
        (entry) => entry.dimensions.find((item) => item.dimension === dimension)?.contributors ?? [],
      )
      if (!(dimension in intersected)) {
        return { dimension, unrestricted: true, values: [], contributors }
      }
      return { dimension, unrestricted: false, values: [...intersected[dimension]], contributors }
    }),
  }
}

export function restrictionScopeFromExplanation(explanation: FeatureRestrictionExplanation): RestrictionScope {
  const resolved: RestrictionScope = {}
  for (const entry of explanation.dimensions) {
    if (entry.unrestricted) continue
    resolved[entry.dimension] = [...entry.values]
  }
  return resolved
}

export function resolveRestrictionsForFeature(
  grants: readonly ResolvedGrant[],
  feature: string,
): RestrictionScope {
  return restrictionScopeFromExplanation(explainRestrictionsForFeature(grants, feature))
}

export function resolveBaseRestrictionsForFeature(
  grants: readonly ResolvedGrant[],
  feature: string,
): RestrictionScope {
  if (hasUnrestrictedSuperAdminGrant(grants)) return {}
  return restrictionScopeFromExplanation(explainRestrictionsForFeatureSingle(grants, feature))
}

export function intersectRestrictionScopes(scopes: readonly RestrictionScope[]): RestrictionScope {
  const result: RestrictionScope = {}
  for (const scope of scopes) {
    for (const [dimension, values] of Object.entries(scope)) {
      const existing = result[dimension]
      if (existing === undefined) {
        result[dimension] = [...values]
        continue
      }
      const valueSet = new Set(values)
      result[dimension] = existing.filter((value) => valueSet.has(value))
    }
  }
  return result
}

export function resolveFeatureRestrictions(
  grants: readonly ResolvedGrant[],
  requiredFeatures: readonly string[],
): FeatureRestrictionResolution {
  const features = uniqueInOrder(requiredFeatures)
  const perFeature: Record<string, RestrictionScope> = {}
  for (const feature of features) {
    perFeature[feature] = resolveRestrictionsForFeature(grants, feature)
  }
  const intersection = intersectRestrictionScopes(features.map((feature) => perFeature[feature]))
  return { perFeature, intersection }
}

export function clampFeatureScopeToOwner(
  keyResolution: FeatureScopeResolution,
  ownerResolution: FeatureScopeResolution,
): FeatureScopeResolution {
  const perFeature: Record<string, OrganizationScope> = {}
  for (const [feature, keyScope] of Object.entries(keyResolution.perFeature)) {
    const ownerScope = feature in ownerResolution.perFeature ? ownerResolution.perFeature[feature] : []
    perFeature[feature] = intersectOrganizationScopes([keyScope, ownerScope])
  }
  return { perFeature, intersection: intersectOrganizationScopes(Object.values(perFeature)) }
}

export function pickAdjustedSelection(input: AdjustedSelectionInput): AdjustedSelection {
  const { preferredId, allowedIds, homeOrgId, orderedOrgIds } = input
  if (preferredId === ACCESS_SCOPE_ALL) return { effectiveId: preferredId, adjusted: false }
  if (allowedIds === null) return { effectiveId: preferredId, adjusted: false }
  if (preferredId === null) return { effectiveId: null, adjusted: false }
  const allowedSet = new Set(allowedIds)
  if (allowedSet.has(preferredId)) return { effectiveId: preferredId, adjusted: false }
  if (allowedSet.size === 0) return { effectiveId: null, adjusted: true }
  const fallback =
    (homeOrgId !== null && allowedSet.has(homeOrgId) ? homeOrgId : null) ??
    orderedOrgIds.find((organizationId) => allowedSet.has(organizationId)) ??
    allowedIds[0]
  return { effectiveId: fallback, adjusted: true }
}

export function grantFingerprint(input: GrantFingerprintInput): string {
  const restrictions = Object.keys(input.restrictions)
    .sort(compareCodeUnits)
    .map((dimension) => [dimension, canonicalList(input.restrictions[dimension])])
  return JSON.stringify({
    organizationIds: canonicalList(input.organizationIds),
    featurePatterns: canonicalList(input.featurePatterns),
    includeDescendants: input.includeDescendants,
    replacesGeneral: input.replacesGeneral,
    restrictions,
  })
}

export function featureFingerprint(features: readonly string[]): string {
  return JSON.stringify(canonicalList(features))
}

export function collectGrantOrganizationIds(grants: readonly ResolvedGrant[]): string[] {
  const organizationIds = new Set<string>()
  for (const grant of grants) {
    for (const organizationId of grant.organizationIds ?? []) {
      if (organizationId !== ACCESS_SCOPE_ALL) organizationIds.add(organizationId)
    }
  }
  return Array.from(organizationIds)
}

export function normalizeRequiredFeatures(features: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(features)) return []
  const normalized: string[] = []
  for (const feature of features) {
    if (typeof feature !== 'string') continue
    const trimmed = feature.trim()
    if (trimmed.length > 0 && !normalized.includes(trimmed)) normalized.push(trimmed)
  }
  return normalized
}

/** Restrictions when no feature is known. A replacing grant that names a dimension wins over general grants. */
export function resolveRestrictionsAcrossGrants(grants: readonly ResolvedGrant[]): RestrictionScope {
  if (hasUnrestrictedSuperAdminGrant(grants)) return {}
  const dimensions = uniqueInOrder(grants.flatMap((grant) => Object.keys(grant.restrictions)))
  const resolved: RestrictionScope = {}
  for (const dimension of dimensions) {
    const declaring = grants.filter((grant) => Array.isArray(grant.restrictions[dimension]))
    const replacing = declaring.filter((grant) => grant.replacesGeneral)
    const values = (replacing.length > 0 ? replacing : declaring).flatMap((grant) => grant.restrictions[dimension])
    if (values.includes(ACCESS_SCOPE_ALL)) continue
    resolved[dimension] = uniqueInOrder(values)
  }
  return resolved
}
