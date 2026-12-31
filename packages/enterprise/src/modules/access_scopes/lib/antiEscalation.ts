import type { AccessScopeGrantSubjectKind, AccessScopeRestrictions } from '../data/entities'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import { listGrantFeatureCandidates } from './grantAssembly'
import { compareCodeUnits, type OrganizationScope, type RestrictionScope } from './resolution'

export type GrantProposal = {
  subjectKind: AccessScopeGrantSubjectKind
  subjectFeatures: readonly string[]
  subjectOrganizations?: readonly string[] | null
  featurePatterns: readonly string[] | null
  organizationIds: readonly string[] | null
  includeDescendants: boolean
  restrictions: AccessScopeRestrictions
}

export type FeatureReach = {
  held: boolean
  organizations: OrganizationScope
  /**
   * Organizations where the grantor's own reach expands to future descendants (`null` = unrestricted).
   * Omitting this field defaults to `organizations` for callers that do not distinguish exact vs expanding reach.
   */
  expandableOrganizations?: OrganizationScope
  restrictions: RestrictionScope
}

export type GrantorReach = {
  isSuperAdmin: boolean
  forFeature: (feature: string) => FeatureReach
}

export type GrantEscalation =
  | { reason: 'feature'; feature: string }
  | { reason: 'organization'; feature: string; organizationId: string | null }
  | { reason: 'restriction'; feature: string; dimension: string; value: string | null }

export type EscalationOptions = {
  expandDescendants: (organizationIds: string[]) => string[]
}

export function listProposalFeatures(proposal: GrantProposal): string[] {
  if (proposal.subjectKind === 'user') {
    return Array.from(new Set(proposal.featurePatterns ?? [])).sort(compareCodeUnits)
  }
  const matched = listGrantFeatureCandidates([{
    origin: proposal.subjectKind,
    features: [...proposal.subjectFeatures],
    featurePatterns: proposal.featurePatterns ? [...proposal.featurePatterns] : null,
    organizationIds: null,
    includeDescendants: false,
    replacesGeneral: false,
    restrictions: {},
    isSuperAdmin: false,
  }])
  const declaredPatterns = proposal.featurePatterns ?? []
  return Array.from(new Set([...matched, ...declaredPatterns])).sort(compareCodeUnits)
}

function requestedOrganizations(proposal: GrantProposal, options: EscalationOptions): string[] {
  const organizationIds = [...(proposal.organizationIds ?? [])]
  return proposal.includeDescendants ? options.expandDescendants(organizationIds) : organizationIds
}

function findNonExpandableOrganization(
  organizationIds: readonly string[],
  reach: FeatureReach,
): string | undefined {
  const expandable = reach.expandableOrganizations === undefined ? reach.organizations : reach.expandableOrganizations
  if (expandable === null) return undefined
  const allowedExpandable = new Set(expandable)
  return organizationIds.find((organizationId) => !allowedExpandable.has(organizationId))
}

function findOrganizationEscalation(
  proposal: GrantProposal,
  feature: string,
  reach: FeatureReach,
  options: EscalationOptions,
): GrantEscalation | null {
  if (reach.organizations === null) return null
  if (proposal.organizationIds === null) {
    if (proposal.subjectKind === 'user') {
      return { reason: 'organization', feature, organizationId: null }
    }
    const inherited = proposal.subjectOrganizations
    if (inherited === undefined || inherited === null || inherited.includes(ACCESS_SCOPE_ALL)) {
      return { reason: 'organization', feature, organizationId: null }
    }
    const allowed = new Set(reach.organizations)
    const outside = options.expandDescendants([...inherited]).find((organizationId) => !allowed.has(organizationId))
    if (outside !== undefined) return { reason: 'organization', feature, organizationId: outside }
    const nonExpandable = findNonExpandableOrganization(inherited, reach)
    return nonExpandable === undefined ? null : { reason: 'organization', feature, organizationId: nonExpandable }
  }
  if (proposal.organizationIds.includes(ACCESS_SCOPE_ALL)) {
    return { reason: 'organization', feature, organizationId: ACCESS_SCOPE_ALL }
  }
  const allowed = new Set(reach.organizations)
  const outside = requestedOrganizations(proposal, options).find((organizationId) => !allowed.has(organizationId))
  if (outside !== undefined) return { reason: 'organization', feature, organizationId: outside }
  if (proposal.includeDescendants) {
    const nonExpandable = findNonExpandableOrganization(proposal.organizationIds, reach)
    if (nonExpandable !== undefined) return { reason: 'organization', feature, organizationId: nonExpandable }
  }
  return null
}

function findRestrictionEscalation(
  proposal: GrantProposal,
  feature: string,
  reach: FeatureReach,
): GrantEscalation | null {
  const dimensions = Object.keys(reach.restrictions).sort(compareCodeUnits)
  for (const dimension of dimensions) {
    const requested = proposal.restrictions[dimension]
    if (!requested || requested.includes(ACCESS_SCOPE_ALL)) {
      return { reason: 'restriction', feature, dimension, value: requested ? ACCESS_SCOPE_ALL : null }
    }
    const allowed = new Set(reach.restrictions[dimension])
    const outside = requested.find((value) => !allowed.has(value))
    if (outside !== undefined) return { reason: 'restriction', feature, dimension, value: outside }
  }
  return null
}

export type SubjectEffectiveScope = {
  organizations: OrganizationScope
  restrictions: RestrictionScope
}

/**
 * Rejects a grant change by a company-limited grantor when it widens the subject's effective
 * restriction values for a feature while the subject still reaches companies outside the grantor's
 * company reach (restrictions are unioned per feature, not per company).
 */
export function findCrossCompanyRestrictionWidening(input: {
  features: readonly string[]
  reach: GrantorReach
  beforeForFeature: (feature: string) => SubjectEffectiveScope
  afterForFeature: (feature: string) => SubjectEffectiveScope
}): GrantEscalation | null {
  if (input.reach.isSuperAdmin) return null
  for (const feature of input.features) {
    const featureReach = input.reach.forFeature(feature)
    if (featureReach.organizations === null) continue
    const after = input.afterForFeature(feature)
    const allowedOrganizations = new Set(featureReach.organizations)
    const reachesOutside = after.organizations === null
      || after.organizations.some((organizationId) => !allowedOrganizations.has(organizationId))
    if (!reachesOutside) continue
    const before = input.beforeForFeature(feature)
    for (const dimension of Object.keys(before.restrictions).sort(compareCodeUnits)) {
      const beforeAllowed = new Set(before.restrictions[dimension])
      const afterValues = after.restrictions[dimension]
      if (afterValues === undefined) {
        return { reason: 'restriction', feature, dimension, value: ACCESS_SCOPE_ALL }
      }
      const widened = afterValues.find((value) => !beforeAllowed.has(value))
      if (widened !== undefined) {
        return { reason: 'restriction', feature, dimension, value: widened }
      }
    }
  }
  return null
}

export function findGrantEscalation(
  proposal: GrantProposal,
  reach: GrantorReach,
  options: EscalationOptions,
): GrantEscalation | null {
  if (reach.isSuperAdmin) return null
  const features = listProposalFeatures(proposal)
  if (features.length === 0) {
    return { reason: 'feature', feature: '*' }
  }
  for (const feature of features) {
    const featureReach = reach.forFeature(feature)
    if (!featureReach.held) return { reason: 'feature', feature }
    const organizationEscalation = findOrganizationEscalation(proposal, feature, featureReach, options)
    if (organizationEscalation) return organizationEscalation
    const restrictionEscalation = findRestrictionEscalation(proposal, feature, featureReach)
    if (restrictionEscalation) return restrictionEscalation
  }
  return null
}
