import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  assertActorCanAccessUserTarget,
  assertActorCanModifySuperAdminRoleTarget,
  assertActorCanModifySuperAdminUserTarget,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { AccessScopeGrant, type AccessScopeGrantSubjectKind, type AccessScopeRestrictions } from '../data/entities'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import {
  findCrossCompanyRestrictionWidening,
  findGrantEscalation,
  listProposalFeatures,
  type FeatureReach,
  type GrantEscalation,
  type GrantorReach,
} from '../lib/antiEscalation'
import {
  assembleResolvedGrants,
  buildDescendantIndex,
  expandWithDescendantIndex,
  type AssemblyGrantRow,
  type GrantAssemblyInput,
} from '../lib/grantAssembly'
import {
  collectNarrowerGrantPatterns,
  compareCodeUnits,
  resolveBaseOrganizationsForFeature,
  resolveBaseRestrictionsForFeature,
  type RestrictionScope,
} from '../lib/resolution'

export type GrantSubject = {
  kind: AccessScopeGrantSubjectKind
  id: string
  tenantId: string
  userId: string | null
  roleIds: string[]
  roleFeatures: string[]
  roleOrganizations?: string[] | null
  orphaned?: boolean
}

export type GrantShape = {
  featurePatterns: string[] | null
  organizationIds: string[] | null
  includeDescendants: boolean
  restrictions: AccessScopeRestrictions
}

export type GrantTransitionRow = AssemblyGrantRow

export type GrantTransition = {
  before: GrantTransitionRow | null
  next: GrantTransitionRow | null
}

export type TenantOrganization = { id: string; ancestorIds: string[] }

type AccessScopeRbac = Pick<RbacService, 'loadAcl' | 'resolveFeatureOrganizationAccess' | 'invalidateUserCache' | 'invalidateTenantCache'> & {
  userHasAllFeatures?: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
  resolveFeatureRestrictionScope?: (
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<RestrictionScope>
  resolveFeatureExpandableOrganizationScope?: (
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ organizations: string[] | null }>
  invalidateAccessScopeCache?: (input: { userId?: string | null; tenantId?: string | null }) => Promise<void>
}

type Resolver = SoftResolver

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

async function subjectNotFound(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw notFound(translate('access_scopes.errors.subjectNotFound', 'The selected user or role was not found.'))
}

function normalizeRoleOrganizations(acls: readonly RoleAcl[]): string[] | null {
  if (!acls.length) return []
  const ids = new Set<string>()
  for (const acl of acls) {
    const raw = acl.organizationsJson
    if (raw === null || raw === undefined) return null
    if (!Array.isArray(raw)) return null
    for (const entry of raw) {
      if (typeof entry !== 'string') continue
      if (entry === '*' || entry === ACCESS_SCOPE_ALL) return null
      ids.add(entry)
    }
  }
  return Array.from(ids)
}

async function loadRoleSummary(
  em: EntityManager,
  tenantId: string,
  roleIds: readonly string[],
): Promise<{ roleFeatures: string[]; roleOrganizations: string[] | null }> {
  if (!roleIds.length) return { roleFeatures: [], roleOrganizations: [] }
  const acls = await findWithDecryption(
    em,
    RoleAcl,
    { tenantId, deletedAt: null, role: { $in: [...roleIds] } } as FilterQuery<RoleAcl>,
    {},
    { tenantId, organizationId: null },
  )
  return {
    roleFeatures: Array.from(new Set(acls.flatMap((acl) => readStringList(acl.featuresJson)))),
    roleOrganizations: normalizeRoleOrganizations(acls),
  }
}

export async function loadGrantSubject(
  em: EntityManager,
  tenantId: string,
  kind: AccessScopeGrantSubjectKind,
  subjectId: string,
  roleId: string | null = null,
  options?: { allowOrphaned?: boolean },
): Promise<GrantSubject> {
  if (kind === 'user') {
    const user = await findOneWithDecryption(
      em,
      User,
      { id: subjectId, tenantId, deletedAt: null } as FilterQuery<User>,
      {},
      { tenantId, organizationId: null },
    )
    if (!user) return subjectNotFound()
    return { kind, id: subjectId, tenantId, userId: subjectId, roleIds: [], roleFeatures: [], roleOrganizations: null }
  }
  if (kind === 'role') {
    const role = await findOneWithDecryption(
      em,
      Role,
      { id: subjectId, tenantId, deletedAt: null } as FilterQuery<Role>,
      {},
      { tenantId, organizationId: null },
    )
    if (!role) return subjectNotFound()
    const summary = await loadRoleSummary(em, tenantId, [subjectId])
    return { kind, id: subjectId, tenantId, userId: null, roleIds: [subjectId], ...summary }
  }
  if (!roleId) return subjectNotFound()
  const link = await findOneWithDecryption(
    em,
    UserRole,
    { user: subjectId, role: { id: roleId, tenantId, deletedAt: null }, deletedAt: null } as FilterQuery<UserRole>,
    {},
    { tenantId, organizationId: null },
  )
  if (!link) {
    if (!options?.allowOrphaned) return subjectNotFound()
    const summary = await loadRoleSummary(em, tenantId, [roleId])
    return { kind, id: subjectId, tenantId, userId: subjectId, roleIds: [roleId], ...summary, orphaned: true }
  }
  const summary = await loadRoleSummary(em, tenantId, [roleId])
  return { kind, id: subjectId, tenantId, userId: subjectId, roleIds: [roleId], ...summary }
}

export async function assertSubjectNotProtected(input: {
  em: EntityManager
  rbacService: RbacService
  actorUserId: string | null
  subject: GrantSubject
}): Promise<void> {
  const context = { em: input.em, rbacService: input.rbacService, actorUserId: input.actorUserId, tenantId: input.subject.tenantId }
  for (const roleId of input.subject.roleIds) {
    await assertActorCanModifySuperAdminRoleTarget({ ...context, targetRoleId: roleId })
  }
  if (input.subject.userId) {
    await assertActorCanModifySuperAdminUserTarget({ ...context, targetUserId: input.subject.userId })
  }
}

export async function loadTenantOrganizations(em: EntityManager, tenantId: string): Promise<TenantOrganization[]> {
  const organizations = await findWithDecryption(
    em,
    Organization,
    { tenant: tenantId, deletedAt: null } as FilterQuery<Organization>,
    { fields: ['id', 'ancestorIds'], orderBy: { id: 'asc' } },
    { tenantId, organizationId: null },
  )
  return organizations.map((organization) => ({
    id: String(organization.id),
    ancestorIds: readStringList(organization.ancestorIds),
  }))
}

export async function buildGrantorReach(input: {
  rbacService: AccessScopeRbac
  actorUserId: string
  tenantId: string
  features: readonly string[]
  organizations: readonly TenantOrganization[]
}): Promise<GrantorReach> {
  const acl = await input.rbacService.loadAcl(input.actorUserId, { tenantId: input.tenantId, organizationId: null })
  if (acl.isSuperAdmin) return { isSuperAdmin: true, forFeature: () => ({ held: true, organizations: null, restrictions: {} }) }
  const grantableFeatures = readStringList(acl.features).filter((feature) => feature !== '*')
  const byFeature = new Map<string, FeatureReach>()
  for (const feature of input.features) {
    const held = feature !== '*' && authorizeFeatures([feature], { grantedFeatures: grantableFeatures })
    if (!held) {
      byFeature.set(feature, { held: false, organizations: [], restrictions: {} })
      continue
    }
    const access = await input.rbacService.resolveFeatureOrganizationAccess(input.actorUserId, [feature], { tenantId: input.tenantId })
    const organizations = access.unrestricted ? null : access.filterOrganizationIds(input.organizations)
    const expandableOrganizations = organizations === null
      ? null
      : typeof input.rbacService.resolveFeatureExpandableOrganizationScope === 'function'
        ? (await input.rbacService.resolveFeatureExpandableOrganizationScope(input.actorUserId, [feature], { tenantId: input.tenantId })).organizations
        : organizations
    const restrictions = typeof input.rbacService.resolveFeatureRestrictionScope === 'function'
      ? await input.rbacService.resolveFeatureRestrictionScope(input.actorUserId, [feature], { tenantId: input.tenantId })
      : {}
    byFeature.set(feature, {
      held: true,
      organizations,
      expandableOrganizations,
      restrictions,
    })
  }
  return {
    isSuperAdmin: false,
    forFeature: (feature) => byFeature.get(feature) ?? { held: false, organizations: [], restrictions: {} },
  }
}

async function throwEscalation(escalation: GrantEscalation): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(403, {
    error: translate('access_scopes.errors.escalation', 'You cannot grant access beyond your own access scope.'),
    code: 'ACCESS_SCOPE_ESCALATION',
    reason: escalation.reason,
    feature: escalation.feature,
  })
}

async function assertKnownOrganizations(shape: GrantShape, organizations: readonly TenantOrganization[]): Promise<void> {
  const known = new Set(organizations.map((organization) => organization.id))
  const unknown = (shape.organizationIds ?? []).find((id) => id !== ACCESS_SCOPE_ALL && !known.has(id))
  if (unknown === undefined) return
  const { translate } = await resolveTranslations()
  throw badRequest(translate('access_scopes.errors.unknownOrganization', 'One of the selected organizations does not exist.'))
}

function readEntityRelationId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value
  if (value && typeof value === 'object') {
    const id = (value as { id?: unknown }).id
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  return null
}

function normalizeNullableOrgList(value: unknown): string[] | null {
  if (value === null || value === undefined) return null
  if (!Array.isArray(value)) return null
  const list = readStringList(value)
  if (list.includes('*') || list.includes(ACCESS_SCOPE_ALL)) return null
  return list
}

function toAssemblyGrantRow(row: AccessScopeGrant): AssemblyGrantRow {
  return {
    id: row.id,
    subjectKind: row.subjectKind,
    subjectId: row.subjectId,
    roleId: row.roleId ?? null,
    featurePatterns: row.featurePatterns ? [...row.featurePatterns] : null,
    organizationIds: row.organizationIds ? [...row.organizationIds] : null,
    includeDescendants: row.includeDescendants === true,
    replacesGeneral: row.replacesGeneral === true,
    restrictions: row.restrictions && typeof row.restrictions === 'object' ? { ...row.restrictions } : {},
  }
}

async function loadUserAssemblyBase(
  em: EntityManager,
  tenantId: string,
  userId: string,
): Promise<GrantAssemblyInput | null> {
  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, deletedAt: null } as FilterQuery<User>,
    {},
    { tenantId: null, organizationId: null },
  )
  if (!user) return null

  const userAclRow = await findOneWithDecryption(
    em,
    UserAcl,
    { user: userId, tenantId, deletedAt: null } as FilterQuery<UserAcl>,
    { orderBy: { createdAt: 'desc', id: 'desc' } },
    { tenantId, organizationId: null },
  )
  const links = userAclRow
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
      .map((link) => readEntityRelationId((link as { role?: unknown }).role))
      .filter((id): id is string => id !== null),
  ))
  const subjectFilters: FilterQuery<AccessScopeGrant>[] = [{ subjectKind: 'user', subjectId: userId }]
  if (roleIds.length > 0) {
    subjectFilters.push({ subjectKind: 'role_assignment', subjectId: userId, roleId: { $in: roleIds } })
    subjectFilters.push({ subjectKind: 'role', subjectId: { $in: roleIds } })
  }
  const [roleAclRows, grantEntities] = await Promise.all([
    roleIds.length > 0
      ? findWithDecryption(
        em,
        RoleAcl,
        { tenantId, deletedAt: null, role: { $in: roleIds, deletedAt: null } } as FilterQuery<RoleAcl>,
        {},
        { tenantId, organizationId: null },
      )
      : Promise.resolve<RoleAcl[]>([]),
    findWithDecryption(
      em,
      AccessScopeGrant,
      { tenantId, deletedAt: null, $or: subjectFilters } as FilterQuery<AccessScopeGrant>,
      {},
      { tenantId, organizationId: null },
    ),
  ])

  return {
    isHomeTenant: user.tenantId === tenantId,
    userId,
    userAcl: userAclRow
      ? {
        isSuperAdmin: userAclRow.isSuperAdmin === true,
        features: readStringList(userAclRow.featuresJson),
        organizations: normalizeNullableOrgList(userAclRow.organizationsJson),
      }
      : null,
    assignments: roleIds.map((roleId) => ({ roleId })),
    roleAcls: roleAclRows
      .map((acl) => {
        const roleId = readEntityRelationId((acl as { role?: unknown }).role)
        if (!roleId) return null
        return {
          roleId,
          isSuperAdmin: acl.isSuperAdmin === true,
          features: readStringList(acl.featuresJson),
          organizations: normalizeNullableOrgList(acl.organizationsJson),
        }
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
    grantRows: grantEntities.map(toAssemblyGrantRow),
  }
}

function applyGrantTransition(
  existing: readonly AssemblyGrantRow[],
  transition: GrantTransition,
): { beforeRows: AssemblyGrantRow[]; afterRows: AssemblyGrantRow[] } {
  const beforeId = transition.before?.id && transition.before.id.length > 0 ? transition.before.id : null
  const nextId = transition.next?.id && transition.next.id.length > 0 ? transition.next.id : null
  const matchId = beforeId ?? nextId
  const withoutTarget = matchId ? existing.filter((row) => row.id !== matchId) : [...existing]
  return {
    beforeRows: transition.before ? [...withoutTarget, transition.before] : [...withoutTarget],
    afterRows: transition.next ? [...withoutTarget, transition.next] : [...withoutTarget],
  }
}

async function assertActorCanAccessGrantSubject(input: {
  em: EntityManager
  rbacService: AccessScopeRbac
  actorUserId: string
  subject: GrantSubject
  organizations: readonly TenantOrganization[]
}): Promise<void> {
  const actorAcl = await input.rbacService.loadAcl(input.actorUserId, { tenantId: input.subject.tenantId, organizationId: null })
  if (actorAcl.isSuperAdmin) return
  const manageAccess = await input.rbacService.resolveFeatureOrganizationAccess(
    input.actorUserId,
    ['access_scopes.grants.manage', 'auth.users.edit'],
    { tenantId: input.subject.tenantId },
  )
  const allowedIds = manageAccess.unrestricted ? null : manageAccess.filterOrganizationIds(input.organizations)
  if (input.subject.kind === 'role') {
    if (allowedIds !== null) {
      await throwEscalation({
        reason: 'organization',
        feature: 'access_scopes.grants.manage',
        organizationId: ACCESS_SCOPE_ALL,
      })
    }
    return
  }
  if (input.subject.userId) {
    await assertActorCanAccessUserTarget({
      em: input.em,
      rbacService: input.rbacService as RbacService,
      actorUserId: input.actorUserId,
      tenantId: input.subject.tenantId,
      targetUserId: input.subject.userId,
      actorIsSuperAdmin: false,
      organizationScope: { allowedIds },
    })
  }
}

async function viewDenied(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(403, {
    error: translate('access_scopes.errors.subjectAccessDenied', 'You cannot view the access scope of this user or role.'),
  })
}

/**
 * Read counterpart of `assertActorCanAccessGrantSubject`: a role applies in every company, so it needs
 * tenant-wide `access_scopes.grants.view`; a user must be live and belong to a company the actor can view.
 */
export async function assertActorCanViewGrantSubject(input: {
  em: EntityManager
  rbacService: AccessScopeRbac
  actorUserId: string | null | undefined
  tenantId: string
  target: { userId: string } | { roleId: string }
}): Promise<void> {
  if (!input.actorUserId) throw await viewDenied()
  if ('userId' in input.target) {
    const user = await findOneWithDecryption(
      input.em,
      User,
      { id: input.target.userId, tenantId: input.tenantId, deletedAt: null } as FilterQuery<User>,
      {},
      { tenantId: input.tenantId, organizationId: null },
    )
    if (!user) return subjectNotFound()
  }
  const actorAcl = await input.rbacService.loadAcl(input.actorUserId, { tenantId: input.tenantId, organizationId: null })
  if (actorAcl.isSuperAdmin) return
  const access = await input.rbacService.resolveFeatureOrganizationAccess(
    input.actorUserId,
    ['access_scopes.grants.view'],
    { tenantId: input.tenantId },
  )
  if (access.unrestricted) return
  if ('roleId' in input.target) throw await viewDenied()
  await assertActorCanAccessUserTarget({
    em: input.em,
    rbacService: input.rbacService as RbacService,
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    targetUserId: input.target.userId,
    actorIsSuperAdmin: false,
    organizationScope: { allowedIds: access.filterOrganizationIds(await loadTenantOrganizations(input.em, input.tenantId)) },
  })
}

export async function assertGrantWithinReach(input: {
  em: EntityManager
  rbacService: AccessScopeRbac
  actorUserId: string | null
  subject: GrantSubject
  shapes: readonly GrantShape[]
  transition?: GrantTransition
}): Promise<void> {
  if (!input.actorUserId) {
    return throwEscalation({ reason: 'feature', feature: '*' })
  }
  const organizations = await loadTenantOrganizations(input.em, input.subject.tenantId)
  await assertActorCanAccessGrantSubject({
    em: input.em,
    rbacService: input.rbacService,
    actorUserId: input.actorUserId,
    subject: input.subject,
    organizations,
  })
  const descendants = buildDescendantIndex(organizations)
  const proposals = input.shapes.map((shape) => ({
    subjectKind: input.subject.kind,
    subjectFeatures: input.subject.roleFeatures,
    subjectOrganizations: input.subject.roleOrganizations ?? null,
    featurePatterns: shape.featurePatterns,
    organizationIds: shape.organizationIds,
    includeDescendants: shape.includeDescendants,
    restrictions: shape.restrictions,
  }))
  for (const shape of input.shapes) await assertKnownOrganizations(shape, organizations)
  const baseFeatures = Array.from(new Set(proposals.flatMap((proposal) => listProposalFeatures(proposal))))
  const reach = await buildGrantorReach({
    rbacService: input.rbacService,
    actorUserId: input.actorUserId,
    tenantId: input.subject.tenantId,
    features: baseFeatures,
    organizations,
  })
  const expandDescendants = (ids: string[]) => expandWithDescendantIndex(descendants, ids)
  const options = { expandDescendants }
  for (const proposal of proposals) {
    const escalation = findGrantEscalation(proposal, reach, options)
    if (escalation) await throwEscalation(escalation)
  }

  if (reach.isSuperAdmin) return
  if (input.subject.kind === 'role') {
    const companyLimitedFeature = baseFeatures.find((feature) => reach.forFeature(feature).organizations !== null)
    if (companyLimitedFeature !== undefined) {
      await throwEscalation({
        reason: 'organization',
        feature: companyLimitedFeature,
        organizationId: ACCESS_SCOPE_ALL,
      })
    }
    return
  }
  if (!input.subject.userId || !input.transition) return
  const hasCompanyLimitedFeature = baseFeatures.some((feature) => reach.forFeature(feature).organizations !== null)
  if (!hasCompanyLimitedFeature) return

  const assemblyBase = await loadUserAssemblyBase(input.em, input.subject.tenantId, input.subject.userId)
  if (!assemblyBase) return
  const { beforeRows, afterRows } = applyGrantTransition(assemblyBase.grantRows, input.transition)
  const beforeGrants = assembleResolvedGrants({ ...assemblyBase, grantRows: beforeRows })
  const afterGrants = assembleResolvedGrants({ ...assemblyBase, grantRows: afterRows })
  const combinedGrants = [...beforeGrants, ...afterGrants]
  const narrowerFeatures = Array.from(new Set(
    baseFeatures.flatMap((feature) => collectNarrowerGrantPatterns(combinedGrants, feature)),
  )).sort(compareCodeUnits)
  const checkFeatures = Array.from(new Set([...baseFeatures, ...narrowerFeatures]))
  const checkReach = checkFeatures.length === baseFeatures.length
    ? reach
    : await buildGrantorReach({
      rbacService: input.rbacService,
      actorUserId: input.actorUserId,
      tenantId: input.subject.tenantId,
      features: checkFeatures,
      organizations,
    })
  const resolutionOptions = { expandDescendants }
  const widening = findCrossCompanyRestrictionWidening({
    features: checkFeatures,
    reach: checkReach,
    beforeForFeature: (feature) => ({
      organizations: resolveBaseOrganizationsForFeature(beforeGrants, feature, resolutionOptions),
      restrictions: resolveBaseRestrictionsForFeature(beforeGrants, feature),
    }),
    afterForFeature: (feature) => ({
      organizations: resolveBaseOrganizationsForFeature(afterGrants, feature, resolutionOptions),
      restrictions: resolveBaseRestrictionsForFeature(afterGrants, feature),
    }),
  })
  if (widening) await throwEscalation(widening)
}

export function resolveAccessScopeRbac(container: Resolver): AccessScopeRbac {
  return container.resolve('rbacService') as AccessScopeRbac
}

export async function invalidateGrantCaches(
  container: Resolver,
  input: { tenantId: string | null; userId: string | null },
): Promise<void> {
  const rbacService = tryResolve<AccessScopeRbac>(container, 'rbacService')
  if (!rbacService) return
  if (input.userId) {
    await rbacService.invalidateAccessScopeCache?.({ userId: input.userId, tenantId: input.tenantId })
    await rbacService.invalidateUserCache(input.userId, input.tenantId)
    return
  }
  if (input.tenantId) {
    await rbacService.invalidateAccessScopeCache?.({ tenantId: input.tenantId })
    await rbacService.invalidateTenantCache(input.tenantId)
  }
}
