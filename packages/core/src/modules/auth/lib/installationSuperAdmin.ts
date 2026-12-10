import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'

const logger = createLogger('auth').child({ component: 'installation-super-admin' })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function hasUnrestrictedOrganizationScope(organizationsJson: unknown): boolean {
  if (organizationsJson === null || organizationsJson === undefined) return true
  if (!Array.isArray(organizationsJson)) return false
  if (organizationsJson.length === 0) return false
  return organizationsJson.includes('__all__')
}

export function isNonInteractiveOrDelegatedPrincipal(auth: AuthContext | null | undefined): boolean {
  if (!auth?.sub) return true
  if (auth.isApiKey === true || Boolean(auth.keyId) || auth.sub.startsWith('api_key:')) {
    return true
  }
  const raw = auth as Record<string, unknown>
  if (raw.type === 'customer' || auth.sub.startsWith('customer:')) {
    return true
  }
  if (
    Boolean(raw.isImpersonating)
    || Boolean(raw.impersonatedBy)
    || Boolean(raw.impersonatorId)
    || Boolean(raw.actingAsUserId)
    || (typeof auth.actorUserId === 'string' && auth.actorUserId.length > 0 && auth.actorUserId !== auth.sub)
  ) {
    return true
  }
  return false
}

export function resolveActorTenantId(auth: AuthContext | null | undefined): string | null {
  if (!auth) return null
  const candidate = auth.actorTenantId ?? auth.tenantId ?? null
  if (typeof candidate !== 'string') return null
  const trimmed = candidate.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Authoritative live-DB check for an interactive installation superadmin.
 *
 * Bypasses RBAC caches and ignores role names, wildcard features, API keys,
 * portal principals, impersonated sessions, and selected tenant/organization
 * overrides. Fails closed on any missing/inactive user, inactive owning tenant,
 * explicit per-user ACL downgrade, or org-restricted role grant.
 */
export async function isLiveInstallationSuperAdmin(
  em: EntityManager,
  auth: AuthContext | null | undefined,
): Promise<boolean> {
  if (!auth || isNonInteractiveOrDelegatedPrincipal(auth)) {
    return false
  }
  if (!UUID_RE.test(auth.sub)) {
    return false
  }
  const ownerTenantId = resolveActorTenantId(auth)
  if (!ownerTenantId || !UUID_RE.test(ownerTenantId)) {
    return false
  }

  try {
    const fork = typeof em.fork === 'function' ? em.fork() : em
    const user = await runWithSealedReadsKept(() => fork.findOne(User, {
      id: auth.sub,
      deletedAt: null,
    } as FilterQuery<User>), { driverOutage: true })
    if (!user) return false
    if (user.isConfirmed === false) return false
    if (user.kind && user.kind !== 'human') return false
    if ((user as { isSuspended?: boolean }).isSuspended === true) return false
    const userTenantId = typeof user.tenantId === 'string' ? user.tenantId.trim() : null
    if (!userTenantId || userTenantId !== ownerTenantId) return false

    const tenantActive = await isStaffTenantActive(fork, ownerTenantId)
    if (!tenantActive) return false

    // Per-user ACL takes exclusive precedence over role ACLs when present.
    const userAcl = await fork.findOne(
      UserAcl,
      {
        user: user.id as unknown as User,
        tenantId: ownerTenantId,
        deletedAt: null,
      } as FilterQuery<UserAcl>,
      { orderBy: { createdAt: 'desc', id: 'desc' } },
    )
    if (userAcl) {
      return userAcl.isSuperAdmin === true && hasUnrestrictedOrganizationScope(userAcl.organizationsJson)
    }

    const userRoles = await fork.find(
      UserRole,
      {
        user: user.id as unknown as User,
        deletedAt: null,
        role: { tenantId: ownerTenantId, deletedAt: null },
      } as FilterQuery<UserRole>,
      { populate: ['role'] },
    )
    const roleIds = Array.from(
      new Set(
        (Array.isArray(userRoles) ? userRoles : [])
          .map((link) => (link.role?.id ? String(link.role.id) : null))
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    )
    if (roleIds.length === 0) return false

    const roleAcls = await fork.find(RoleAcl, {
      role: { $in: roleIds as unknown as Role[] },
      tenantId: ownerTenantId,
      isSuperAdmin: true,
      deletedAt: null,
    } as FilterQuery<RoleAcl>)
    return (Array.isArray(roleAcls) ? roleAcls : []).some(
      (acl) => acl.isSuperAdmin === true && hasUnrestrictedOrganizationScope(acl.organizationsJson),
    )
  } catch (error) {
    logger.error('Failed to verify live installation superadmin status', { err: error })
    reportTelemetryError(error, { module: 'auth', code: 'auth.installation_super_admin_check_failed' })
    return false
  }
}
