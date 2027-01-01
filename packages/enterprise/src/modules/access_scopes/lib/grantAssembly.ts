import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import type { AccessScopeGrantSubjectKind, AccessScopeRestrictions } from '../data/entities'
import type { ResolvedGrant } from './resolution'

export type AssemblyAcl = {
  isSuperAdmin: boolean
  features: string[]
  organizations: string[] | null
}

export type AssemblyRoleAcl = AssemblyAcl & { roleId: string }

export type AssemblyAssignment = {
  roleId: string
}

export type AssemblyGrantRow = {
  id?: string
  subjectKind: AccessScopeGrantSubjectKind
  subjectId: string
  roleId?: string | null
  featurePatterns: string[] | null
  organizationIds: string[] | null
  includeDescendants: boolean
  replacesGeneral: boolean
  restrictions: AccessScopeRestrictions
}

export type GrantAssemblyInput = {
  isHomeTenant: boolean
  userId: string
  userAcl: AssemblyAcl | null
  assignments: AssemblyAssignment[]
  roleAcls: AssemblyRoleAcl[]
  grantRows: AssemblyGrantRow[]
}

function normalizeOssOrganizations(organizations: string[] | null): string[] | null {
  if (!Array.isArray(organizations)) return null
  if (organizations.includes(ACCESS_SCOPE_ALL)) return null
  return [...organizations]
}

function aclFeatures(acl: AssemblyAcl, superAdmin: boolean): string[] {
  return superAdmin ? ['*'] : [...acl.features]
}

function mergeRoleAcls(roleId: string, roleAcls: readonly AssemblyRoleAcl[]): AssemblyAcl | null {
  const matching = roleAcls.filter((acl) => acl.roleId === roleId)
  if (!matching.length) return null
  const organizations = matching.some((acl) => acl.organizations === null || acl.organizations.includes(ACCESS_SCOPE_ALL))
    ? null
    : Array.from(new Set(matching.flatMap((acl) => acl.organizations ?? [])))
  return {
    isSuperAdmin: matching.some((acl) => acl.isSuperAdmin),
    features: Array.from(new Set(matching.flatMap((acl) => acl.features))),
    organizations,
  }
}

function inheritedOrganizations(grants: readonly ResolvedGrant[]): string[] | null {
  if (grants.some((grant) => grant.organizationIds === null || grant.organizationIds.includes(ACCESS_SCOPE_ALL))) return null
  return Array.from(new Set(grants.flatMap((grant) => grant.organizationIds ?? [])))
}

/**
 * Company reach a user grant without its own companies inherits. Descendant expansion is decided by each
 * general grant, so exact and expanding companies stay separate scopes instead of sharing one flag.
 */
function inheritedCompanyScopes(general: readonly ResolvedGrant[]): Pick<ResolvedGrant, 'organizationIds' | 'includeDescendants'>[] {
  const all = inheritedOrganizations(general)
  if (all === null) return [{ organizationIds: null, includeDescendants: true }]
  const expanding = inheritedOrganizations(general.filter((grant) => grant.includeDescendants)) ?? []
  const exact = all.filter((organizationId) => !expanding.includes(organizationId))
  if (expanding.length === 0) return [{ organizationIds: exact, includeDescendants: false }]
  if (exact.length === 0) return [{ organizationIds: expanding, includeDescendants: true }]
  return [
    { organizationIds: expanding, includeDescendants: true },
    { organizationIds: exact, includeDescendants: false },
  ]
}

function roleDerivedGrant(
  origin: 'role_assignment' | 'role',
  row: AssemblyGrantRow,
  roleAcl: AssemblyAcl,
  superAdmin: boolean,
): ResolvedGrant {
  const inherits = row.organizationIds === null
  return {
    origin,
    subjectId: origin === 'role_assignment' ? row.roleId ?? row.subjectId : row.subjectId,
    ...(row.id ? { grantId: row.id } : {}),
    features: aclFeatures(roleAcl, superAdmin),
    featurePatterns: row.featurePatterns ? [...row.featurePatterns] : null,
    organizationIds: inherits ? normalizeOssOrganizations(roleAcl.organizations) : [...(row.organizationIds ?? [])],
    includeDescendants: inherits || row.includeDescendants,
    replacesGeneral: row.replacesGeneral,
    restrictions: { ...row.restrictions },
    isSuperAdmin: superAdmin,
  }
}

function ossRoleGrant(roleId: string, roleAcl: AssemblyAcl, superAdmin: boolean): ResolvedGrant {
  return {
    origin: 'oss_role_acl',
    subjectId: roleId,
    features: aclFeatures(roleAcl, superAdmin),
    featurePatterns: null,
    organizationIds: normalizeOssOrganizations(roleAcl.organizations),
    includeDescendants: true,
    replacesGeneral: false,
    restrictions: {},
    isSuperAdmin: superAdmin,
  }
}

function isAssignmentRow(row: AssemblyGrantRow, userId: string, roleId: string): boolean {
  return row.subjectKind === 'role_assignment' && row.subjectId === userId && row.roleId === roleId
}

export function assembleResolvedGrants(input: GrantAssemblyInput): ResolvedGrant[] {
  const general: ResolvedGrant[] = []
  if (input.userAcl) {
    const superAdmin = input.isHomeTenant && input.userAcl.isSuperAdmin
    general.push({
      origin: 'oss_user_acl',
      features: aclFeatures(input.userAcl, superAdmin),
      featurePatterns: null,
      organizationIds: normalizeOssOrganizations(input.userAcl.organizations),
      includeDescendants: true,
      replacesGeneral: false,
      restrictions: {},
      isSuperAdmin: superAdmin,
    })
  } else {
    const seenRoles = new Set<string>()
    for (const assignment of input.assignments) {
      if (seenRoles.has(assignment.roleId)) continue
      seenRoles.add(assignment.roleId)
      const roleAcl = mergeRoleAcls(assignment.roleId, input.roleAcls)
      if (!roleAcl) continue
      const superAdmin = input.isHomeTenant && roleAcl.isSuperAdmin
      const assignmentRows = input.grantRows.filter((row) => isAssignmentRow(row, input.userId, assignment.roleId))
      if (assignmentRows.length) {
        general.push(...assignmentRows.map((row) => roleDerivedGrant('role_assignment', row, roleAcl, superAdmin)))
        continue
      }
      const roleRows = input.grantRows.filter((row) => row.subjectKind === 'role' && row.subjectId === assignment.roleId)
      if (roleRows.length) {
        general.push(...roleRows.map((row) => roleDerivedGrant('role', row, roleAcl, superAdmin)))
        continue
      }
      general.push(ossRoleGrant(assignment.roleId, roleAcl, superAdmin))
    }
  }

  const userRows = input.grantRows.filter((row) => row.subjectKind === 'user')
  const inherited = inheritedCompanyScopes(general)
  const userGrants = userRows.flatMap((row): ResolvedGrant[] => {
    const scopes = row.organizationIds === null
      ? inherited
      : [{ organizationIds: [...row.organizationIds], includeDescendants: row.includeDescendants }]
    return scopes.map((scope) => ({
      origin: 'user',
      subjectId: row.subjectId,
      ...(row.id ? { grantId: row.id } : {}),
      features: [...(row.featurePatterns ?? [])],
      featurePatterns: null,
      organizationIds: scope.organizationIds,
      includeDescendants: scope.includeDescendants,
      replacesGeneral: row.replacesGeneral,
      restrictions: { ...row.restrictions },
      isSuperAdmin: false,
    }))
  })
  return [...general, ...userGrants]
}

export function hasApplicableGrantRows(input: GrantAssemblyInput): boolean {
  if (input.grantRows.some((row) => row.subjectKind === 'user')) return true
  if (input.userAcl) return false
  const roleIds = new Set(input.assignments.map((assignment) => assignment.roleId))
  return input.grantRows.some((row) => (
    (row.subjectKind === 'role_assignment' && row.subjectId === input.userId && roleIds.has(row.roleId ?? ''))
    || (row.subjectKind === 'role' && roleIds.has(row.subjectId))
  ))
}

export function listGrantFeatureCandidates(grants: readonly ResolvedGrant[]): string[] {
  const candidates = new Set<string>()
  for (const grant of grants) {
    if (grant.featurePatterns === null) {
      for (const feature of grant.features) candidates.add(feature)
      continue
    }
    const patterns = grant.featurePatterns
    for (const feature of grant.features) {
      if (hasAllFeatures([feature], patterns)) candidates.add(feature)
    }
    for (const pattern of patterns) {
      if (hasAllFeatures([pattern], grant.features)) candidates.add(pattern)
    }
  }
  return Array.from(candidates)
}

export function buildDescendantIndex(
  organizations: readonly { id: string; ancestorIds?: readonly string[] | null }[],
): Record<string, string[]> {
  const index: Record<string, string[]> = {}
  for (const organization of organizations) {
    for (const ancestorId of organization.ancestorIds ?? []) {
      if (!ancestorId || ancestorId === organization.id) continue
      const list = index[ancestorId] ?? (index[ancestorId] = [])
      if (!list.includes(organization.id)) list.push(organization.id)
    }
  }
  return index
}

export function expandWithDescendantIndex(index: Record<string, string[]>, organizationIds: readonly string[]): string[] {
  const expanded = new Set<string>()
  for (const organizationId of organizationIds) {
    expanded.add(organizationId)
    for (const descendantId of index[organizationId] ?? []) expanded.add(descendantId)
  }
  return Array.from(expanded)
}
