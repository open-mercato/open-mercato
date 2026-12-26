import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { mapRenamedFeatureList } from '@open-mercato/shared/lib/modules/renamed-modules'
import { isAclFeatureRemoved } from '@open-mercato/shared/security/featurePolicy'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import {
  CustomerRole,
  CustomerRoleAcl,
  CustomerUserRole,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { organizationCustomerRoleSlug } from './customerRoleSlugs'

export type PortalRbacScope = {
  tenantId: string
  organizationId: string
}

export type PortalCallerAcl = {
  isPortalAdmin: boolean
  features: string[]
}

export type PortalRoleAssignmentDenialCode =
  | 'portal_admin_role_forbidden'
  | 'role_permissions_exceed_caller'

export type PortalUserMutationDenialCode =
  | PortalRoleAssignmentDenialCode
  | 'cannot_modify_own_roles'
  | 'cannot_modify_protected_user_roles'
  | 'cannot_modify_portal_admin_roles'
  | 'cannot_modify_higher_privileged_user_roles'
  | 'cannot_delete_protected_user'
  | 'cannot_delete_portal_admin'
  | 'cannot_delete_higher_privileged_user'

const PORTAL_USER_MUTATION_DENIAL_COPY: Record<
  PortalUserMutationDenialCode,
  { key: string; fallback: string }
> = {
  portal_admin_role_forbidden: {
    key: 'customer_accounts.portal.users.errors.cannotAssignPortalAdmin',
    fallback: 'Cannot assign a Portal Admin role',
  },
  role_permissions_exceed_caller: {
    key: 'customer_accounts.portal.users.errors.cannotAssignHigherPermissions',
    fallback: 'Cannot assign a role with permissions you do not hold',
  },
  cannot_modify_own_roles: {
    key: 'customer_accounts.portal.users.errors.cannotModifyOwnRoles',
    fallback: 'Cannot modify your own roles',
  },
  cannot_modify_protected_user_roles: {
    key: 'customer_accounts.portal.users.errors.cannotModifyProtectedUserRoles',
    fallback: 'Cannot modify roles of a user with protected roles',
  },
  cannot_modify_portal_admin_roles: {
    key: 'customer_accounts.portal.users.errors.cannotModifyPortalAdminRoles',
    fallback: 'Cannot modify roles of a Portal Admin',
  },
  cannot_modify_higher_privileged_user_roles: {
    key: 'customer_accounts.portal.users.errors.cannotModifyHigherPrivilegedUserRoles',
    fallback: 'Cannot modify roles of a user with permissions you do not hold',
  },
  cannot_delete_protected_user: {
    key: 'customer_accounts.portal.users.errors.cannotDeleteProtectedUser',
    fallback: 'Cannot delete a user with protected roles',
  },
  cannot_delete_portal_admin: {
    key: 'customer_accounts.portal.users.errors.cannotDeletePortalAdmin',
    fallback: 'Cannot delete a Portal Admin',
  },
  cannot_delete_higher_privileged_user: {
    key: 'customer_accounts.portal.users.errors.cannotDeleteHigherPrivilegedUser',
    fallback: 'Cannot delete a user with permissions you do not hold',
  },
}

export function resolvePortalUserMutationDenialMessage(
  code: PortalUserMutationDenialCode,
  translate: (key: string, fallback?: string) => string,
): string {
  const entry = PORTAL_USER_MUTATION_DENIAL_COPY[code]
  return translate(entry.key, entry.fallback)
}

export async function findActiveTargetUserRoles(
  em: EntityManager,
  targetUserId: string,
  scope: PortalRbacScope,
): Promise<CustomerUserRole[]> {
  const where: FilterQuery<CustomerUserRole> = {
    user: targetUserId,
    role: {
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    deletedAt: null,
  }
  return findWithDecryption(
    em,
    CustomerUserRole,
    where,
    { populate: ['role'] },
    scope,
  )
}

export function isPortalAdminRoleSlug(
  role: { slug?: string | null; organizationId?: string | null },
): boolean {
  const slug = role.slug ?? ''
  if (slug === 'portal_admin') return true
  if (role.organizationId && slug === organizationCustomerRoleSlug('portal_admin', role.organizationId)) {
    return true
  }
  return false
}

function normalizePortalFeaturesForCeiling(features: readonly string[] | undefined): string[] {
  const raw = Array.isArray(features)
    ? features
        .filter((feature): feature is string => typeof feature === 'string' && feature.trim().length > 0)
        .map((feature) => feature.trim())
    : []
  return mapRenamedFeatureList(raw).filter((feature) => !isAclFeatureRemoved(feature))
}

export function mergePortalAcls(
  primary: PortalCallerAcl,
  secondary: PortalCallerAcl,
): PortalCallerAcl {
  const mergedFeatures = new Set<string>()
  for (const feature of primary.features ?? []) mergedFeatures.add(feature)
  for (const feature of secondary.features ?? []) mergedFeatures.add(feature)
  return {
    isPortalAdmin: Boolean(primary.isPortalAdmin || secondary.isPortalAdmin),
    features: Array.from(mergedFeatures),
  }
}

export async function loadPortalRolesEffectiveAcl(
  em: EntityManager,
  roles: ReadonlyArray<Pick<CustomerRole, 'id' | 'slug' | 'organizationId'>>,
  scope: PortalRbacScope,
): Promise<PortalCallerAcl> {
  if (roles.length === 0) {
    return { isPortalAdmin: false, features: [] }
  }
  let isPortalAdmin = roles.some((role) => isPortalAdminRoleSlug(role))
  const roleAclWhere: FilterQuery<CustomerRoleAcl> = {
    tenantId: scope.tenantId,
    role: { $in: roles.map((role) => role.id) },
  }
  const roleAcls = await findWithDecryption(
    em,
    CustomerRoleAcl,
    roleAclWhere,
    undefined,
    scope,
  )
  const features = new Set<string>()
  for (const roleAcl of roleAcls) {
    if (roleAcl.isPortalAdmin) isPortalAdmin = true
    if (Array.isArray(roleAcl.featuresJson)) {
      for (const feature of roleAcl.featuresJson) {
        if (typeof feature === 'string' && feature.trim().length > 0) {
          features.add(feature)
        }
      }
    }
  }
  return { isPortalAdmin, features: Array.from(features) }
}

/**
 * Verify a non-Portal-Admin caller is allowed to assign every requested role:
 * - Rejects `portal_admin` (including org-scoped `portal_admin:<orgId>`) by slug even if no ACL row exists.
 * - Rejects any role whose CustomerRoleAcl grants `isPortalAdmin`.
 * - Enforces a wildcard-aware feature ceiling against `callerAcl.features`.
 *
 * Returns a stable denial code when forbidden, or `null` when allowed.
 */
export async function checkPortalRoleAssignmentCeiling(
  em: EntityManager,
  callerAcl: PortalCallerAcl,
  requestedRoles: ReadonlyArray<InstanceType<typeof CustomerRole>>,
  scope: PortalRbacScope,
): Promise<PortalRoleAssignmentDenialCode | null> {
  if (callerAcl.isPortalAdmin || requestedRoles.length === 0) {
    return null
  }

  for (const role of requestedRoles) {
    if (isPortalAdminRoleSlug(role)) {
      return 'portal_admin_role_forbidden'
    }
  }

  // Match CustomerRbacService.loadAcl() predicate (no deletedAt filter on CustomerRoleAcl).
  const roleAclWhere: FilterQuery<CustomerRoleAcl> = {
    tenantId: scope.tenantId,
    role: { $in: requestedRoles.map((role) => role.id) },
  }
  const requestedRoleAcls = await findWithDecryption(
    em,
    CustomerRoleAcl,
    roleAclWhere,
    undefined,
    scope,
  )

  for (const roleAcl of requestedRoleAcls) {
    if (roleAcl.isPortalAdmin) {
      return 'portal_admin_role_forbidden'
    }
    const roleFeatures = Array.isArray(roleAcl.featuresJson)
      ? roleAcl.featuresJson.filter((feature): feature is string => typeof feature === 'string' && feature.trim().length > 0)
      : []
    if (
      roleFeatures.length > 0 &&
      !hasPortalCallerPrivilegeCeilingOverTarget(callerAcl, { isPortalAdmin: false, features: roleFeatures })
    ) {
      return 'role_permissions_exceed_caller'
    }
  }

  return null
}

/**
 * Verify a non-Portal-Admin caller holds every permission currently granted to the
 * target portal user (wildcard-aware), so a delegated manager cannot delete or
 * strip roles from a colleague with higher or disjoint permissions (#13952).
 */
export function hasPortalCallerPrivilegeCeilingOverTarget(
  callerAcl: PortalCallerAcl,
  targetAcl: PortalCallerAcl,
): boolean {
  if (callerAcl.isPortalAdmin) {
    return true
  }
  if (targetAcl.isPortalAdmin) {
    return false
  }
  const targetFeatures = normalizePortalFeaturesForCeiling(targetAcl.features)
  if (targetFeatures.length === 0) {
    return true
  }
  const callerFeatures = normalizePortalFeaturesForCeiling(callerAcl.features)
  if (targetFeatures.includes('*')) {
    return callerFeatures.includes('*')
  }
  return hasAllFeatures(callerFeatures, targetFeatures)
}
