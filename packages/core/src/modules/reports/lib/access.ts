import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { UserRole } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { FolderAclContext, ReportFolderShareRecord } from './folder-acl'

type Resolver = { resolve: <T = unknown>(name: string) => T }

/** Server-resolved identity of the principal a report read or write runs as. */
export type ReportsAccess = {
  userId: string
  tenantId: string
  organizationId: string
  /** Live ACL grants (`*` for super-admins) — never JWT claims. */
  userFeatures: ReadonlySet<string>
  /** Role UUIDs the user holds in this tenant — matched against role shares. */
  roleIds: ReadonlySet<string>
}

/** Load the live feature set of a user in the given scope. */
export async function loadUserFeatures(
  rbac: Pick<RbacService, 'loadAcl'>,
  userId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<Set<string>> {
  const acl = await rbac.loadAcl(userId, { tenantId: scope.tenantId, organizationId: scope.organizationId })
  return new Set<string>(acl.isSuperAdmin ? ['*'] : acl.features)
}

/**
 * Role UUIDs the user holds within the tenant. Folder shares store role
 * **ids**; the JWT `roles` claim carries role **names**, so it must never be
 * used to match role shares.
 */
export async function resolveUserRoleIds(
  em: EntityManager,
  userId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<Set<string>> {
  const userRoles = await findWithDecryption(
    em,
    UserRole,
    { user: userId, deletedAt: null } as Record<string, unknown>,
    { populate: ['role'] } as Record<string, unknown>,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const ids = new Set<string>()
  for (const userRole of userRoles) {
    const role = userRole.role as { id?: string; tenantId?: string; deletedAt?: Date | null } | string | undefined
    if (!role) continue
    if (typeof role === 'string') {
      ids.add(role)
      continue
    }
    if (role.deletedAt) continue
    if (role.tenantId && role.tenantId !== scope.tenantId) continue
    if (role.id) ids.add(role.id)
  }
  return ids
}

/** Resolve the full access context for a user id (used by workers and commands). */
export async function resolveAccessForUser(
  container: Resolver,
  em: EntityManager,
  userId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<ReportsAccess> {
  const rbac = container.resolve<RbacService>('rbacService')
  const [userFeatures, roleIds] = await Promise.all([
    loadUserFeatures(rbac, userId, scope),
    resolveUserRoleIds(em, userId, scope),
  ])
  return { userId, tenantId: scope.tenantId, organizationId: scope.organizationId, userFeatures, roleIds }
}

export type ReportsRequestAccess =
  | {
      ok: true
      auth: NonNullable<AuthContext>
      access: ReportsAccess
      container: Awaited<ReturnType<typeof createRequestContainer>>
      em: EntityManager
    }
  | { ok: false; response: Response }

function organizationForbiddenResponse(): Response {
  return Response.json(
    { error: 'This organization is not visible to you', code: 'organization_forbidden' },
    { status: 403 },
  )
}

/**
 * Pick the single organization a reports request reads, from the same
 * organization scope every other module uses (ACL `organizations` visibility
 * and the organization switcher), so reads and CRUD writes agree:
 * - the switcher selection when the scope honoured it;
 * - otherwise the caller's active (home) organization, but only when the ACL
 *   lets the caller see it: an org-restricted user never falls back to a home
 *   organization outside the allowed set (403);
 * - an explicitly empty scope (sees no organization) is 403;
 * - no resolvable organization stays 400 `organization_scope_required`.
 */
export function resolveReportsOrganizationId(
  auth: Parameters<typeof resolveActiveOrganizationId>[0] & { tenantId?: string | null },
  scope: Pick<OrganizationScope, 'selectedId' | 'filterIds' | 'allowedIds' | 'tenantId'> | null,
): { ok: true; organizationId: string } | { ok: false; response: Response } {
  const sameTenant = !scope?.tenantId || !auth?.tenantId || scope.tenantId === auth.tenantId
  const usableScope = scope && sameTenant ? scope : null
  if (usableScope) {
    const emptyFilter = Array.isArray(usableScope.filterIds) && usableScope.filterIds.length === 0
    const emptyAllowed = Array.isArray(usableScope.allowedIds) && usableScope.allowedIds.length === 0
    if (emptyFilter || emptyAllowed) return { ok: false, response: organizationForbiddenResponse() }
  }
  const organizationId = usableScope?.selectedId ?? resolveActiveOrganizationId(auth)
  if (!organizationId) return { ok: false, response: organizationScopeRequiredResponse() }
  if (usableScope && Array.isArray(usableScope.allowedIds) && !usableScope.allowedIds.includes(organizationId)) {
    return { ok: false, response: organizationForbiddenResponse() }
  }
  return { ok: true, organizationId }
}

/**
 * Authenticate a reports API request and resolve its scope. Fails closed:
 * no tenant → 401, no resolvable organization → 400
 * (`organization_scope_required`) instead of widening reads to the tenant,
 * an organization outside the caller's ACL visibility → 403.
 */
export async function resolveReportsRequestAccess(req: Request): Promise<ReportsRequestAccess> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId || !auth.sub) {
    return {
      ok: false,
      response: Response.json({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } }, { status: 401 }),
    }
  }
  const container = await createRequestContainer()
  let scope: OrganizationScope | null = null
  try {
    scope = await resolveOrganizationScopeForRequest({ container: container as never, auth, request: req })
  } catch {
    scope = null
  }
  const resolvedOrg = resolveReportsOrganizationId(auth, scope)
  if (!resolvedOrg.ok) return { ok: false, response: resolvedOrg.response }
  const organizationId = resolvedOrg.organizationId
  const em = container.resolve('em') as EntityManager
  const access = await resolveAccessForUser(container, em, auth.sub, { tenantId: auth.tenantId, organizationId })
  return { ok: true, auth, access, container, em }
}

/** Build the folder ACL context for the given shares. */
export function buildFolderAclContext(
  access: Pick<ReportsAccess, 'userId' | 'roleIds' | 'userFeatures'>,
  shares: ReadonlyArray<ReportFolderShareRecord>,
): FolderAclContext {
  return { userId: access.userId, roleIds: access.roleIds, userFeatures: access.userFeatures, shares }
}
