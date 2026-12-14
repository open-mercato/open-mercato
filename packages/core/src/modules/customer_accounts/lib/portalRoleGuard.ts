import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import {
  CustomerRole,
  CustomerRoleAcl,
  CustomerUserRole,
} from '@open-mercato/core/modules/customer_accounts/data/entities'

export type PortalRbacScope = {
  tenantId: string
  organizationId: string
}

export type PortalCallerAcl = {
  isPortalAdmin: boolean
  features: string[]
}

export async function findActiveTargetUserRoles(
  em: EntityManager,
  targetUserId: string,
  scope: PortalRbacScope,
): Promise<CustomerUserRole[]> {
  return findWithDecryption(
    em,
    CustomerUserRole,
    {
      user: targetUserId as any,
      role: {
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      deletedAt: null,
    } as any,
    { populate: ['role'] },
    scope,
  )
}

/**
 * Verify a non-Portal-Admin caller is allowed to assign every requested role:
 * - Rejects `portal_admin` by slug even if no ACL row exists.
 * - Rejects any role whose CustomerRoleAcl grants `isPortalAdmin`.
 * - Enforces a wildcard-aware feature ceiling against `callerAcl.features`.
 *
 * Returns an error string when forbidden, or `null` when allowed.
 */
export async function checkPortalRoleAssignmentCeiling(
  em: EntityManager,
  callerAcl: PortalCallerAcl,
  requestedRoles: ReadonlyArray<InstanceType<typeof CustomerRole>>,
  scope: PortalRbacScope,
): Promise<string | null> {
  if (callerAcl.isPortalAdmin || requestedRoles.length === 0) {
    return null
  }

  for (const role of requestedRoles) {
    if (role.slug === 'portal_admin') {
      return 'Cannot assign a Portal Admin role'
    }
  }

  // Match CustomerRbacService.loadAcl() predicate (no deletedAt filter on CustomerRoleAcl).
  const requestedRoleAcls = await findWithDecryption(
    em,
    CustomerRoleAcl,
    {
      tenantId: scope.tenantId,
      role: { $in: requestedRoles.map((role) => role.id) as any },
    } as any,
    undefined,
    scope,
  )

  for (const roleAcl of requestedRoleAcls) {
    if (roleAcl.isPortalAdmin) {
      return 'Cannot assign a Portal Admin role'
    }
    const roleFeatures = Array.isArray(roleAcl.featuresJson)
      ? roleAcl.featuresJson.filter((feature): feature is string => typeof feature === 'string' && feature.trim().length > 0)
      : []
    if (
      roleFeatures.length > 0 &&
      !authorizeFeatures(roleFeatures, {
        grantedFeatures: callerAcl.features,
        unrestricted: false,
      })
    ) {
      return 'Cannot assign a role with permissions you do not hold'
    }
  }

  return null
}
