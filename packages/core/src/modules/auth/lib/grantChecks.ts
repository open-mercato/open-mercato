import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { badRequest, CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { hasFeature } from '@open-mercato/shared/security/features'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateParams } from '@open-mercato/shared/lib/i18n/context'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { isReservedExecutionPrincipalRoleName } from '@open-mercato/core/modules/auth/lib/reservedRoles'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

type ActorAcl = {
  isSuperAdmin: boolean
  features: string[]
  organizations: string[] | null
}

type GrantCheckContext = {
  em: EntityManager
  rbacService: RbacService
  actorUserId: string | null | undefined
  tenantId: string | null | undefined
  organizationId?: string | null | undefined
  requireBoundRbac?: boolean
}

type AclLoadInput = GrantCheckContext & {
  tenantWide?: boolean
  includeDeletedOrganization?: boolean
}

type AclLoader = {
  load: (input: AclLoadInput) => Promise<ActorAcl>
  loadTargets: (context: GrantCheckContext, targets: readonly (string | null)[]) => Promise<Map<string | null, ActorAcl>>
}

type RoleGrantCheckInput = GrantCheckContext & {
  roles: Role[]
}

type RoleTokenGrantCheckInput = GrantCheckContext & {
  roleTokens: unknown
}

type UserDestinationRolesInput = {
  em: EntityManager
  targetUserId?: string | null
  destinationTenantId: string | null | undefined
  roleTokens: unknown
}

type UserDestinationScopeCheckInput = GrantCheckContext & {
  actorIsSuperAdmin?: boolean
  allowedOrganizationIds?: string[] | null
  destinationTenantId: string | null | undefined
  destinationOrganizationId: string | null | undefined
  roles: Role[]
}

type AclGrantee = 'role' | 'user'

type FeatureGrantCheckInput = GrantCheckContext & {
  features: unknown
  isSuperAdmin?: boolean
  organizations?: string[] | null
  /**
   * Who receives the ACL. It only decides what an empty organization list means:
   * a role with no organizations still contributes its features wherever the
   * holder's other roles reach, while a per-user ACL replaces the roles and an
   * empty list leaves its features effective nowhere. Defaults to `role`.
   */
  grantee?: AclGrantee
}

type SuperAdminUserTargetInput = GrantCheckContext & {
  targetUserId: string
  actorIsSuperAdmin?: boolean
}

export type ManageUserTargetInput = {
  em: EntityManager
  rbacService: RbacService
  actorUserId: string | null | undefined
  requireBoundRbac?: boolean
  targetUserId?: string
  targetUser?: Pick<User, 'id' | 'tenantId' | 'organizationId'> | null
  targetWhere?: FilterQuery<User>
}

type UserTargetAccessInput = SuperAdminUserTargetInput & {
  organizationScope: Pick<OrganizationScope, 'allowedIds'>
}

type SuperAdminRoleTargetInput = GrantCheckContext & {
  targetRoleId: string
  actorIsSuperAdmin?: boolean
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function assertActorCanGrantRoleTokens(input: RoleTokenGrantCheckInput): Promise<Role[]> {
  const tokens = normalizeStringList(input.roleTokens)
  if (!tokens.length) return []

  const tenantId = normalizeNullableString(input.tenantId)
  const roles = await resolveRolesForGrant(input.em, tokens, tenantId)
  await assertActorCanGrantRoles({ ...input, tenantId, roles })
  return roles
}

export async function resolveUserDestinationRoles(input: UserDestinationRolesInput): Promise<Role[]> {
  const destinationTenantId = normalizeNullableString(input.destinationTenantId)
  if (Array.isArray(input.roleTokens)) {
    return resolveRolesForGrant(input.em, normalizeStringList(input.roleTokens), destinationTenantId)
  }
  if (!input.targetUserId) return []

  const links = await findWithDecryption(
    input.em,
    UserRole,
    { user: input.targetUserId as unknown as User, deletedAt: null } as FilterQuery<UserRole>,
    { populate: ['role'] },
    { tenantId: null, organizationId: null },
  )
  const roles: Role[] = []
  for (const link of links) {
    const linkedRole = (link as { role?: Role | string | null }).role
    if (linkedRole && typeof linkedRole === 'object') {
      if (!linkedRole.deletedAt) roles.push(linkedRole)
      continue
    }
    if (typeof linkedRole === 'string') {
      const resolvedRole = await resolveRoleForGrant(input.em, linkedRole, null)
      if (resolvedRole) {
        roles.push(resolvedRole)
        continue
      }
    }
    throw badRequest(await translateAuthError(
      'auth.users.errors.invalidRoleAssignment',
      'User has an invalid role assignment',
    ))
  }
  return roles
}

export async function assertActorCanAssignUserDestination(
  input: UserDestinationScopeCheckInput,
): Promise<void> {
  const destinationTenantId = normalizeNullableString(input.destinationTenantId)
  const destinationOrganizationId = normalizeNullableString(input.destinationOrganizationId)
  if (!destinationTenantId || !destinationOrganizationId) {
    return throwUserDestinationOrganizationNotFound(400)
  }

  for (const role of input.roles) {
    if (normalizeNullableString(role.tenantId) !== destinationTenantId) {
      throw forbidden(await translateAuthError(
        'auth.users.errors.roleOutsideDestinationTenant',
        'Cannot retain or assign a role outside the destination tenant.',
      ))
    }
  }

  if (await resolveActorIsSuperAdmin(input)) return

  const actorTenantId = normalizeNullableString(input.tenantId)
  if (!actorTenantId || actorTenantId !== destinationTenantId) {
    return throwUserDestinationOrganizationNotFound(404)
  }

  const actorAcl = await loadActorAcl(input)
  const allowedOrganizationIds = input.allowedOrganizationIds === undefined
    ? actorAcl.organizations
    : input.allowedOrganizationIds
  if (
    allowedOrganizationIds !== null
    && !allowedOrganizationIds.includes('__all__')
    && !allowedOrganizationIds.includes(destinationOrganizationId)
  ) {
    throw forbidden(await translateAuthError(
      'auth.users.errors.destinationOrganizationOutsideScope',
      'Cannot assign user to a destination organization outside actor scope.',
    ))
  }

  await assertActorCanGrantRoles({
    ...input,
    tenantId: destinationTenantId,
    roles: input.roles,
  })
}

export async function throwUserDestinationOrganizationNotFound(status: 400 | 404): Promise<never> {
  throw new CrudHttpError(status, {
    error: await translateAuthError(
      'auth.users.errors.organizationNotFound',
      'Organization not found',
    ),
  })
}

function aclCacheKey(
  tenantId: string | null,
  organizationId: string | null,
  tenantWide: boolean,
  includeDeletedOrganization: boolean,
): string {
  return JSON.stringify([tenantId, organizationId, tenantWide, includeDeletedOrganization])
}

function normalizeActorAcl(acl: { isSuperAdmin?: unknown; features?: unknown; organizations?: unknown } | null | undefined): ActorAcl {
  return {
    isSuperAdmin: !!acl?.isSuperAdmin,
    features: normalizeStringList(acl?.features),
    organizations: normalizeOrganizationList(acl?.organizations),
  }
}

function createAclLoader(): AclLoader {
  const aclByScope = new Map<string, Promise<ActorAcl>>()
  const load = (input: AclLoadInput): Promise<ActorAcl> => {
    const key = aclCacheKey(
      normalizeNullableString(input.tenantId),
      input.tenantWide ? null : normalizeNullableString(input.organizationId),
      input.tenantWide === true,
      input.includeDeletedOrganization === true,
    )
    const cached = aclByScope.get(key)
    if (cached) return cached
    const acl = loadActorAcl(input)
    aclByScope.set(key, acl)
    return acl
  }

  const loadTargets = async (
    context: GrantCheckContext,
    targets: readonly (string | null)[],
  ): Promise<Map<string | null, ActorAcl>> => {
    const uniqueTargets = Array.from(new Set(targets))
    const tenantId = normalizeNullableString(context.tenantId)
    const missingTargets: Array<string | null> = []
    for (const target of uniqueTargets) {
      const key = aclCacheKey(tenantId, target, target === null, target !== null)
      if (!aclByScope.has(key)) missingTargets.push(target)
    }

    if (missingTargets.length > 0) {
      const loadBatch = context.rbacService.loadAclsForOrganizationsWithEntityManager
      if (typeof loadBatch === 'function') {
        const actorUserId = normalizeNullableString(context.actorUserId)
        if (!actorUserId) {
          throw forbidden(await translateAuthError(
            'auth.acl.errors.actorRequired',
            'Not authorized to grant ACL privileges.',
          ))
        }
        const loaded = await loadBatch.call(context.rbacService, context.em, actorUserId, {
          tenantId,
          organizationIds: missingTargets,
          includeDeletedOrganization: true,
        })
        for (const target of missingTargets) {
          const key = aclCacheKey(tenantId, target, target === null, target !== null)
          aclByScope.set(key, Promise.resolve(normalizeActorAcl(loaded.get(target))))
        }
      } else {
        for (const target of missingTargets) {
          await load(target === null
            ? { ...context, tenantId, organizationId: null, tenantWide: true }
            : { ...context, tenantId, organizationId: target, includeDeletedOrganization: true })
        }
      }
    }

    const result = new Map<string | null, ActorAcl>()
    for (const target of uniqueTargets) {
      const key = aclCacheKey(tenantId, target, target === null, target !== null)
      result.set(target, await aclByScope.get(key)!)
    }
    return result
  }

  return { load, loadTargets }
}

export function createCurrentGrantChecks(context: GrantCheckContext) {
  const loadAcl = createAclLoader()

  return {
    assertRoles: (roles: Role[]) => assertGrantRoles({ ...context, roles }, loadAcl),
    assertAcl: (input: Pick<FeatureGrantCheckInput, 'tenantId' | 'features' | 'isSuperAdmin' | 'organizations' | 'grantee'>) =>
      assertGrantAcl({ ...context, ...input }, loadAcl),
  }
}

export async function assertActorCanGrantRoles(input: RoleGrantCheckInput): Promise<void> {
  return assertGrantRoles(input, createAclLoader())
}

async function assertGrantRoles(
  input: RoleGrantCheckInput,
  loadAcl: AclLoader,
): Promise<void> {
  if (!input.roles.length) return

  for (const role of input.roles) {
    if (isReservedExecutionPrincipalRoleName(role.name)) {
      throw forbidden(await translateAuthError(
        'auth.acl.errors.executionPrincipalRoleGrantDenied',
        'Execution principal roles cannot be granted directly.',
      ))
    }
  }

  const tenantId = normalizeNullableString(input.tenantId)
  const actorAcl = await loadAcl.load({ ...input, tenantId })
  if (actorAcl.isSuperAdmin) return

  if (!tenantId) {
    throw forbidden(await translateAuthError(
      'auth.acl.errors.roleGrantTenantRequired',
      'Tenant context is required to grant roles.',
    ))
  }

  const requestedByRole: RequestedAclGrant[] = []
  for (const role of input.roles) {
    const roleTenantId = normalizeNullableString(role.tenantId)
    if (roleTenantId !== tenantId) {
      throw forbidden(await translateAuthError(
        'auth.acl.errors.roleOutsideTargetTenant',
        'Cannot grant a role outside the target tenant.',
      ))
    }

    const acl = await findOneWithDecryption(
      input.em,
      RoleAcl,
      { role, tenantId, deletedAt: null } as FilterQuery<RoleAcl>,
      {},
      { tenantId, organizationId: null },
    )
    if (!acl) continue

    requestedByRole.push({
      isSuperAdmin: !!acl.isSuperAdmin,
      features: normalizeStringList(acl.featuresJson),
      organizations: normalizeOrganizationList(acl.organizationsJson),
    })
  }

  const roleContext = { ...input, tenantId }
  if (requestedByRole.length > 1) {
    const prewarmTargets = requestedByRole.flatMap((requested) => {
      if (!requested.features.length || requested.organizations === undefined) return []
      return requested.organizations?.length && !isUnrestrictedOrganizationList(requested.organizations)
        ? requested.organizations
        : [null]
    })
    if (prewarmTargets.length > 0 && !isUnrestrictedOrganizationList(actorAcl.organizations)) {
      await loadAcl.loadTargets(roleContext, prewarmTargets)
    }
  }

  for (const requested of requestedByRole) {
    await assertActorCanGrantAclSnapshot(actorAcl, requested)
    await assertActorHoldsFeaturesWhereGranted(roleContext, loadAcl, actorAcl, requested, 'role')
  }
}

export async function assertActorCanGrantAcl(input: FeatureGrantCheckInput): Promise<void> {
  return assertGrantAcl(input, createAclLoader())
}

async function assertGrantAcl(
  input: FeatureGrantCheckInput,
  loadAcl: AclLoader,
): Promise<void> {
  const actorAcl = await loadAcl.load(input)
  if (actorAcl.isSuperAdmin) return

  const tenantId = normalizeNullableString(input.tenantId)
  if (!tenantId) {
    throw forbidden(await translateAuthError(
      'auth.acl.errors.aclGrantTenantRequired',
      'Tenant context is required to grant ACL features.',
    ))
  }

  const requested: RequestedAclGrant = {
    isSuperAdmin: !!input.isSuperAdmin,
    features: normalizeStringList(input.features),
    organizations: input.organizations === undefined ? undefined : normalizeOrganizationList(input.organizations),
  }
  await assertActorCanGrantAclSnapshot(actorAcl, requested)
  await assertActorHoldsFeaturesWhereGranted(input, loadAcl, actorAcl, requested, input.grantee ?? 'role')
}

export function normalizeGrantFeatureList(features: unknown): string[] {
  return normalizeStringList(features)
}

export async function assertActorCanModifySuperAdminUserTarget(input: SuperAdminUserTargetInput): Promise<void> {
  const actorIsSuperAdmin = await resolveActorIsSuperAdmin(input)
  if (actorIsSuperAdmin) return
  const targetIsSuperAdmin = await isUserEffectivelySuperAdmin(input.em, input.targetUserId)
  if (targetIsSuperAdmin) {
    throw forbidden(await translateAuthError(
      'auth.users.errors.superAdminTargetProtected',
      'Only super administrators can modify super administrator accounts.',
    ))
  }
}

export async function assertActorCanManageUserTarget(input: ManageUserTargetInput): Promise<void> {
  const actorUserId = normalizeNullableString(input.actorUserId)
  if (!actorUserId) {
    throw forbidden(await translateAuthError(
      'auth.acl.errors.actorRequired',
      'Not authorized to grant ACL privileges.',
    ))
  }

  let target: Pick<User, 'id' | 'tenantId' | 'organizationId'> | null
  if (input.targetUser !== undefined) {
    target = input.targetUser
  } else {
    const where: FilterQuery<User> | null = input.targetWhere
      ?? (input.targetUserId ? ({ id: input.targetUserId, deletedAt: null } as FilterQuery<User>) : null)
    if (!where) {
      throw new CrudHttpError(404, {
        error: await translateAuthError('auth.users.errors.notFound', 'User not found'),
      })
    }
    target = await runWithSealedReadsKept(
      () => findOneWithDecryption(
        input.em,
        User,
        where,
        { refresh: true, disableIdentityMap: true },
        { tenantId: null, organizationId: null },
      ),
      { driverOutage: true },
    )
  }
  if (!target) {
    throw new CrudHttpError(404, {
      error: await translateAuthError('auth.users.errors.notFound', 'User not found'),
    })
  }
  const targetId = String(target.id)
  if (actorUserId === targetId) return

  const tenantId = normalizeNullableString((target as { tenantId?: string | null }).tenantId)
  const organizationId = normalizeNullableString((target as { organizationId?: string | null }).organizationId)
  const grantChecks = createCurrentGrantChecks({
    em: input.em,
    rbacService: input.rbacService,
    actorUserId,
    tenantId,
    organizationId,
    requireBoundRbac: input.requireBoundRbac,
  })
  const roles = await resolveUserDestinationRoles({
    em: input.em,
    targetUserId: targetId,
    destinationTenantId: tenantId,
    roleTokens: undefined,
  })
  await grantChecks.assertRoles(roles)
  const userAcls = await findWithDecryption(
    input.em,
    UserAcl,
    { user: targetId as unknown as User, deletedAt: null } as FilterQuery<UserAcl>,
    {},
    { tenantId: null, organizationId: null },
  )
  for (const acl of userAcls) {
    await grantChecks.assertAcl({
      tenantId: normalizeNullableString((acl as { tenantId?: string | null }).tenantId),
      features: Array.isArray(acl.featuresJson) ? [...acl.featuresJson] : null,
      isSuperAdmin: Boolean(acl.isSuperAdmin),
      organizations: Array.isArray(acl.organizationsJson) ? [...acl.organizationsJson] : null,
      grantee: 'user',
    })
  }
}

export async function assertActorCanModifySuperAdminRoleTarget(input: SuperAdminRoleTargetInput): Promise<void> {
  const actorIsSuperAdmin = await resolveActorIsSuperAdmin(input)
  if (actorIsSuperAdmin) return
  const targetIsSuperAdmin = await isRoleEffectivelySuperAdmin(input.em, input.targetRoleId)
  if (targetIsSuperAdmin) {
    throw forbidden(await translateAuthError(
      'auth.roles.errors.superAdminTargetProtected',
      'Only super administrators can modify super administrator roles.',
    ))
  }
}

/**
 * `input.tenantId` is the ACTOR's scope, not the target's: the check below is a
 * comparison between the two, so passing a tenant derived from the target turns
 * it into a tautology. Callers that resolve a record scope separately MUST still
 * hand this guard `auth.tenantId`.
 */
export async function assertActorCanAccessUserTarget(input: UserTargetAccessInput): Promise<void> {
  const isSuperAdmin = await resolveActorIsSuperAdmin(input)
  if (isSuperAdmin) return

  const target = await findOneWithDecryption(
    input.em,
    User,
    { id: input.targetUserId } as FilterQuery<User>,
    {},
    { tenantId: null, organizationId: null },
  )
  // Not found (incl. soft-deleted, which MikroORM's soft-delete filter hides):
  // delegate to the caller. Every wired call site is itself tenant-scoped — the
  // ACL/consents reads filter by auth.tenantId and the user commands re-load by
  // id within tenant — so a missing target yields a safe empty/404 there. The
  // guard's job is to block a foreign *existing* target, below.
  if (!target) return

  const actorTenantId = normalizeNullableString(input.tenantId)
  const targetTenantId = normalizeNullableString((target as { tenantId?: string | null }).tenantId)
  if (!targetTenantId || targetTenantId !== actorTenantId) {
    throw new CrudHttpError(404, { error: await translateAuthError('auth.users.errors.notFound', 'User not found') })
  }

  if (input.organizationScope.allowedIds !== null) {
    const targetOrganizationId = normalizeNullableString((target as { organizationId?: string | null }).organizationId)
    if (!targetOrganizationId || !input.organizationScope.allowedIds.includes(targetOrganizationId)) {
      throw forbidden(await translateAuthError(
        'auth.users.errors.targetAccessDenied',
        'Not authorized to access this user.',
      ))
    }
  }
}

export async function assertActorCanAccessRoleTarget(input: SuperAdminRoleTargetInput): Promise<void> {
  const isSuperAdmin = await resolveActorIsSuperAdmin(input)
  if (isSuperAdmin) return

  const target = await findOneWithDecryption(
    input.em,
    Role,
    { id: input.targetRoleId } as FilterQuery<Role>,
    {},
    { tenantId: null, organizationId: null },
  )
  // Not found (incl. soft-deleted): delegate (see assertActorCanAccessUserTarget).
  if (!target) return

  const actorTenantId = normalizeNullableString(input.tenantId)
  const targetTenantId = normalizeNullableString((target as { tenantId?: string | null }).tenantId)
  if (!targetTenantId || targetTenantId !== actorTenantId) {
    throw new CrudHttpError(404, { error: await translateAuthError('auth.roles.errors.notFound', 'Role not found') })
  }
}

async function resolveActorIsSuperAdmin(input: GrantCheckContext & { actorIsSuperAdmin?: boolean }): Promise<boolean> {
  if (typeof input.actorIsSuperAdmin === 'boolean') return input.actorIsSuperAdmin
  const acl = await loadActorAcl(input)
  return acl.isSuperAdmin
}

/**
 * Answers "is this user effectively a super-admin" about a TARGET — the input to
 * `assertActorCanModifySuperAdminUserTarget`, not to any authorization decision
 * about the caller.
 *
 * It is bound to the target's OWN tenant (`users.tenant_id`) and to live grant
 * rows, because that is the reading the two authorities already share:
 * `RbacService.isGlobalSuperAdmin` and `lib/sessionIntegrity.ts`
 * (`userAclGrantsSuperAdmin` / `roleAclGrantsSuperAdmin`). A protection
 * predicate that answered differently would protect people who hold nothing —
 * a grant stamped a foreign tenant, or one that was revoked — while every
 * authorization path treats them as ordinary users. That over-protection does
 * not expire: nothing short of a super-admin could edit such an account again,
 * and revoking someone's super-admin would leave them permanently unmanageable
 * by their own tenant's admins.
 *
 * Two asymmetries with `isGlobalSuperAdmin` are deliberate:
 *
 * - Organization-restricted role grants are NOT excluded. That exclusion only
 *   keeps them out of the GLOBAL answer; `loadAcl`'s scoped projection still
 *   returns `isSuperAdmin: true` for such a role inside the organizations it
 *   names, so its holder is a privileged target. A protection predicate may be
 *   a superset of the authorization answer; it must never be a subset.
 * - The `User` load carries no `deletedAt` filter, matching the load in
 *   `assertActorCanAccessUserTarget` below. A soft-deleted super-admin stays
 *   protected; it is the ACL rows that must be live.
 *
 * "No user row" and "no tenant of their own" both answer false, as
 * `isGlobalSuperAdmin` does. Neither is exploitable, because every call site
 * pairs this guard with `assertActorCanAccessUserTarget`: that one delegates a
 * missing target to the caller's own tenant-scoped load, and 404s a target
 * whose `tenantId` is absent, so no mutation reaches either case.
 */
export async function isUserEffectivelySuperAdmin(em: EntityManager, userId: string): Promise<boolean> {
  return runWithSealedReadsKept(() => isUserEffectivelySuperAdminWithSealedReads(em, userId), { driverOutage: true })
}

async function isUserEffectivelySuperAdminWithSealedReads(em: EntityManager, userId: string): Promise<boolean> {
  const target = await findOneWithDecryption(
    em,
    User,
    { id: userId } as FilterQuery<User>,
    { disableIdentityMap: true },
    { tenantId: null, organizationId: null },
  )
  const tenantId = normalizeNullableString((target as { tenantId?: string | null } | null)?.tenantId)
  if (!tenantId) return false
  const directGrant = await em.findOne(
    UserAcl,
    { user: userId as unknown, tenantId, isSuperAdmin: true, deletedAt: null } as FilterQuery<UserAcl>,
  )
  if (directGrant && (directGrant as { isSuperAdmin?: boolean }).isSuperAdmin === true) return true
  const links = await findWithDecryption(
    em,
    UserRole,
    // Roles of the user's own tenant, the same restriction `isGlobalSuperAdmin`
    // applies. The encryption scope stays `{ null, null }`: this is about which
    // rows count, not about which key decrypts them.
    {
      user: userId as unknown,
      deletedAt: null,
      role: { tenantId, deletedAt: null },
    } as FilterQuery<UserRole>,
    { populate: ['role'] },
    { tenantId: null, organizationId: null },
  )
  const roleIds = (Array.isArray(links) ? links : [])
    .map((link) => {
      const role = (link as { role?: { id?: unknown } | string | null }).role
      if (!role) return null
      if (typeof role === 'string') return role
      return role.id ? String(role.id) : null
    })
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (!roleIds.length) return false
  const roleGrant = await em.findOne(
    RoleAcl,
    { role: { $in: roleIds } as unknown, tenantId, isSuperAdmin: true, deletedAt: null } as FilterQuery<RoleAcl>,
  )
  return !!roleGrant && (roleGrant as { isSuperAdmin?: boolean }).isSuperAdmin === true
}

/**
 * The role twin of `isUserEffectivelySuperAdmin`, and it carries the same
 * reading for the same reasons: the grant must be live, and it must be stamped
 * with the role's OWN tenant. A `role_acls` row stamped elsewhere confers
 * nothing (`RbacService.loadAcl` reads role ACLs `{ tenantId, deletedAt: null }`),
 * so protecting a role on the strength of one would refuse an edit that every
 * authorization path considers ordinary.
 *
 * A role that does not exist answers false, which its paired guard
 * `assertActorCanAccessRoleTarget` then delegates to the caller in the same way
 * the user side does.
 */
export async function isRoleEffectivelySuperAdmin(em: EntityManager, roleId: string): Promise<boolean> {
  const role = await findOneWithDecryption(
    em,
    Role,
    { id: roleId } as FilterQuery<Role>,
    {},
    { tenantId: null, organizationId: null },
  )
  const tenantId = normalizeNullableString((role as { tenantId?: string | null } | null)?.tenantId)
  if (!tenantId) return false
  const grant = await em.findOne(
    RoleAcl,
    { role: roleId as unknown, tenantId, isSuperAdmin: true, deletedAt: null } as FilterQuery<RoleAcl>,
  )
  return !!grant && (grant as { isSuperAdmin?: boolean }).isSuperAdmin === true
}

/**
 * The super-admin user ids a non-super-admin must not be shown while looking at
 * `tenantId` — an exclusion list, not an authorization answer.
 *
 * `tenantId` names the tenant whose users are being listed. Because a
 * super-admin grant is bound to the holder's own tenant (see
 * `isUserEffectivelySuperAdmin` above and `RbacService.isGlobalSuperAdmin`),
 * that is also the tenant a grant must be stamped with in order to count here,
 * so the filter is applied to BOTH ACL tables. It used to reach only
 * `user_acls`, which made the two halves disagree about what a tenant-scoped
 * answer meant.
 *
 * The narrowing on `role_acls` is only safe TOGETHER with that tenant binding:
 * while a foreign-stamped row still conferred super-admin, dropping it from this
 * list would have unhidden a real one.
 *
 * The caller owes the other half of the scoping. This returns ids; it is the
 * caller's own subject query that must already be restricted to `tenantId`.
 * Both wired call sites are — `auth/api/users/route.ts` filters the user query
 * by the same tenant, and documents' principals route scopes to `ctx.tenantId`
 * — so a role member living in another tenant is merely excluded from a list
 * they were never in. That is not licence to pass a tenant unrelated to the
 * subject set.
 *
 * Deliberately NOT narrowed further: organization-restricted role grants count
 * (their holders are super-admins inside those organizations), and the
 * `user_roles` expansion stays tenant-less. Over-inclusion there is bounded by
 * the caller's subject scoping, and for an exclusion list hiding one user too
 * many is the safe direction.
 */
export async function listSuperAdminUserIds(em: EntityManager, tenantId: string | null): Promise<Set<string>> {
  const ids = new Set<string>()
  // A revoked override must not keep answering — the same rule the ACL reads in
  // `RbacService` follow.
  const userAclFilter: Record<string, unknown> = { isSuperAdmin: true, deletedAt: null }
  if (tenantId) userAclFilter.tenantId = tenantId
  const userAcls = await em.find(UserAcl, userAclFilter as FilterQuery<UserAcl>)
  for (const acl of userAcls) {
    const userRef = (acl as { user?: { id?: unknown } | string | null }).user
    const userId = userRef && typeof userRef === 'object'
      ? userRef.id
      : userRef
    if (userId) ids.add(String(userId))
  }
  const roleAclFilter: Record<string, unknown> = { isSuperAdmin: true, deletedAt: null }
  if (tenantId) roleAclFilter.tenantId = tenantId
  const roleAcls = await em.find(RoleAcl, roleAclFilter as FilterQuery<RoleAcl>)
  const roleIds = roleAcls
    .map((acl) => {
      const roleRef = (acl as { role?: { id?: unknown } | string | null }).role
      if (!roleRef) return null
      if (typeof roleRef === 'string') return roleRef
      return roleRef.id ? String(roleRef.id) : null
    })
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (roleIds.length) {
    const links = await findWithDecryption(
      em,
      UserRole,
      {
        deletedAt: null,
        role: { id: { $in: roleIds }, deletedAt: null },
      } as FilterQuery<UserRole>,
      {},
      { tenantId: null, organizationId: null },
    )
    for (const link of Array.isArray(links) ? links : []) {
      const userRef = (link as { user?: { id?: unknown } | string | null }).user
      const userId = userRef && typeof userRef === 'object'
        ? userRef.id
        : userRef
      if (userId) ids.add(String(userId))
    }
  }
  return ids
}

async function loadActorAcl(input: AclLoadInput): Promise<ActorAcl> {
  const actorUserId = normalizeNullableString(input.actorUserId)
  if (!actorUserId) {
    throw forbidden(await translateAuthError(
      'auth.acl.errors.actorRequired',
      'Not authorized to grant ACL privileges.',
    ))
  }

  const scope = {
    tenantId: normalizeNullableString(input.tenantId),
    organizationId: input.tenantWide ? null : normalizeNullableString(input.organizationId),
    ...(input.tenantWide ? { tenantWide: true } : {}),
    ...(input.includeDeletedOrganization ? { includeDeletedOrganization: true } : {}),
  }
  const loadBound = input.rbacService.loadAclWithEntityManager
  if (input.requireBoundRbac && typeof loadBound !== 'function') {
    throw new Error('[internal] Transaction-bound RBAC resolution is unavailable')
  }
  const acl = typeof loadBound === 'function'
    ? await loadBound.call(input.rbacService, input.em, actorUserId, scope)
    : await input.rbacService.loadAcl(actorUserId, scope)

  return {
    isSuperAdmin: !!acl?.isSuperAdmin,
    features: normalizeStringList(acl?.features),
    organizations: normalizeOrganizationList(acl?.organizations),
  }
}

async function resolveRolesForGrant(
  em: EntityManager,
  roleTokens: string[],
  tenantId: string | null,
): Promise<Role[]> {
  const roles: Role[] = []
  const missingRoles: string[] = []

  for (const token of roleTokens) {
    const role = await resolveRoleForGrant(em, token, tenantId)
    if (!role) {
      missingRoles.push(token)
    } else {
      roles.push(role)
    }
  }

  if (missingRoles.length) {
    const labels = missingRoles.map((role) => `"${role}"`).join(', ')
    throw new CrudHttpError(400, {
      error: await translateAuthError('auth.roles.errors.rolesNotFound', 'Role(s) not found: {roles}', { roles: labels }),
    })
  }

  return roles
}

async function resolveRoleForGrant(
  em: EntityManager,
  token: string,
  tenantId: string | null,
): Promise<Role | null> {
  const where: Record<string, unknown> = UUID_RE.test(token)
    ? { id: token, deletedAt: null }
    : { name: token, deletedAt: null }
  if (tenantId) where.tenantId = tenantId
  return findOneWithDecryption(
    em,
    Role,
    where as FilterQuery<Role>,
    {},
    { tenantId, organizationId: null },
  )
}

type RequestedAclGrant = {
  isSuperAdmin: boolean
  features: string[]
  organizations?: string[] | null
}

/**
 * The actor's features differ per organization, so holding a feature in the
 * organization the request runs in says nothing about the organizations the
 * grant takes effect in. Every requested feature must be held in each of those.
 */
async function assertActorHoldsFeaturesWhereGranted(
  context: GrantCheckContext,
  loadAcl: AclLoader,
  actorAcl: ActorAcl,
  requested: RequestedAclGrant,
  grantee: AclGrantee,
): Promise<void> {
  const { features, organizations } = requested
  if (!features.length || organizations === undefined) return
  if (organizations?.length === 0 && grantee === 'user') return

  if (isUnrestrictedOrganizationList(actorAcl.organizations)) {
    const tenantWideAcl = await loadAcl.load({ ...context, organizationId: null, tenantWide: true })
    if (findFeatureNotHeld(tenantWideAcl, null, features) === null) return
  }

  const targets = organizations?.length && !isUnrestrictedOrganizationList(organizations) ? organizations : [null]
  const targetAcls = await loadAcl.loadTargets(context, targets)
  for (const organizationId of targets) {
    const targetAcl = targetAcls.get(organizationId) ?? { isSuperAdmin: false, features: [], organizations: [] }
    const feature = findFeatureNotHeld(targetAcl, organizationId, features)
    if (feature === null) continue
    if (isWildcardFeature(feature)) {
      throw forbidden(await translateAuthError(
        'auth.acl.errors.featureWildcardGrantDenied',
        'Cannot grant feature wildcard {feature}.',
        { feature },
      ))
    }
    throw forbidden(await translateAuthError(
      'auth.acl.errors.featureGrantDenied',
      'Cannot grant feature {feature}.',
      { feature },
    ))
  }
}

function findFeatureNotHeld(acl: ActorAcl, organizationId: string | null, features: string[]): string | null {
  if (acl.isSuperAdmin) return null
  const reachesTarget = isUnrestrictedOrganizationList(acl.organizations)
    || (organizationId !== null && !!acl.organizations?.includes(organizationId))
  if (!reachesTarget) return features[0] ?? null
  const grantableFeatures = acl.features.filter((grant) => grant !== '*')
  return features.find((feature) => !hasFeature(grantableFeatures, feature)) ?? null
}

function isUnrestrictedOrganizationList(organizations: string[] | null): boolean {
  return organizations === null || organizations.includes('__all__')
}

async function assertActorCanGrantAclSnapshot(
  actorAcl: ActorAcl,
  requested: RequestedAclGrant,
): Promise<void> {
  if (requested.isSuperAdmin) {
    throw forbidden(await translateAuthError(
      'auth.acl.errors.superAdminGrantDenied',
      'Only super administrators can grant super admin access.',
    ))
  }

  const actorGrantableFeatures = actorAcl.features.filter((grant) => grant !== '*')
  for (const feature of requested.features) {
    if (feature === '*') {
      throw forbidden(await translateAuthError(
        'auth.acl.errors.globalWildcardGrantDenied',
        'Only super administrators can grant global wildcard access.',
      ))
    }
    if (isWildcardFeature(feature)) {
      if (!hasFeature(actorGrantableFeatures, feature)) {
        throw forbidden(await translateAuthError(
          'auth.acl.errors.featureWildcardGrantDenied',
          'Cannot grant feature wildcard {feature}.',
          { feature },
        ))
      }
      continue
    }
    if (!hasFeature(actorGrantableFeatures, feature)) {
      throw forbidden(await translateAuthError(
        'auth.acl.errors.featureGrantDenied',
        'Cannot grant feature {feature}.',
        { feature },
      ))
    }
  }

  if (requested.organizations !== undefined) {
    await assertActorCanGrantOrganizations(actorAcl.organizations, requested.organizations)
  }
}

async function assertActorCanGrantOrganizations(
  actorOrganizations: string[] | null,
  requestedOrganizations: string[] | null,
): Promise<void> {
  if (actorOrganizations === null || actorOrganizations.includes('__all__')) return

  if (requestedOrganizations === null || requestedOrganizations.includes('__all__')) {
    throw forbidden(await translateAuthError(
      'auth.acl.errors.unrestrictedOrganizationsGrantDenied',
      'Cannot grant unrestricted organization access.',
    ))
  }

  for (const organizationId of requestedOrganizations) {
    if (!actorOrganizations.includes(organizationId)) {
      throw forbidden(await translateAuthError(
        'auth.acl.errors.organizationOutsideScope',
        'Cannot grant organization access outside actor scope.',
      ))
    }
  }
}

function normalizeStringList(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const dedup = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    dedup.add(trimmed)
  }
  return Array.from(dedup)
}

function normalizeOrganizationList(values: unknown): string[] | null {
  if (values === null || values === undefined) return null
  return normalizeStringList(values)
}

function normalizeNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function isWildcardFeature(feature: string): boolean {
  return feature.endsWith('.*')
}

async function translateAuthError(key: string, fallback: string, params?: TranslateParams): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(key, fallback, params)
}
