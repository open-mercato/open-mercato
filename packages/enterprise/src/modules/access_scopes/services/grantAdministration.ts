import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { Role, RoleAcl, User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  assertActorCanModifySuperAdminRoleTarget,
  assertActorCanModifySuperAdminUserTarget,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { AccessScopeGrantSubjectKind, AccessScopeRestrictions } from '../data/entities'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import {
  findGrantEscalation,
  listProposalFeatures,
  type FeatureReach,
  type GrantEscalation,
  type GrantorReach,
} from '../lib/antiEscalation'
import { buildDescendantIndex, expandWithDescendantIndex } from '../lib/grantAssembly'
import type { RestrictionScope } from '../lib/resolution'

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
    const restrictions = typeof input.rbacService.resolveFeatureRestrictionScope === 'function'
      ? await input.rbacService.resolveFeatureRestrictionScope(input.actorUserId, [feature], { tenantId: input.tenantId })
      : {}
    byFeature.set(feature, {
      held: true,
      organizations: access.unrestricted ? null : access.filterOrganizationIds(input.organizations),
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

export async function assertGrantWithinReach(input: {
  em: EntityManager
  rbacService: AccessScopeRbac
  actorUserId: string | null
  subject: GrantSubject
  shapes: readonly GrantShape[]
}): Promise<void> {
  if (!input.actorUserId) {
    return throwEscalation({ reason: 'feature', feature: '*' })
  }
  const organizations = await loadTenantOrganizations(input.em, input.subject.tenantId)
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
  const features = Array.from(new Set(proposals.flatMap((proposal) => listProposalFeatures(proposal))))
  const reach = await buildGrantorReach({
    rbacService: input.rbacService,
    actorUserId: input.actorUserId,
    tenantId: input.subject.tenantId,
    features,
    organizations,
  })
  const options = { expandDescendants: (ids: string[]) => expandWithDescendantIndex(descendants, ids) }
  for (const proposal of proposals) {
    const escalation = findGrantEscalation(proposal, reach, options)
    if (escalation) await throwEscalation(escalation)
  }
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
