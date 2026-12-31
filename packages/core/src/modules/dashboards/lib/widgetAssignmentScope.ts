import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

export type AuthScopeInput = {
  tenantId?: string | null
  orgId?: string | null
}

export type ResolvedAssignmentScope = {
  tenantId: string | null
  organizationId: string | null
}

export type WidgetAssignmentTarget = {
  tenantId?: string | null
  organizationId?: string | null
}

export type WidgetAssignmentTargetAccess = 'allowed' | 'forbidden' | 'not-found'

export type WidgetAssignmentAcl = {
  isSuperAdmin?: boolean
  features?: string[]
  organizations?: string[] | null
}

export type WidgetAssignmentRbacService = {
  loadAcl?: (
    userId: string,
    scope: ResolvedAssignmentScope,
  ) => Promise<WidgetAssignmentAcl>
  userHasAllFeatures?: (
    userId: string,
    required: string[],
    scope: ResolvedAssignmentScope,
  ) => Promise<boolean>
  resolveFeatureOrganizationAccess?: (
    userId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ unrestricted: boolean }>
}

export function resolveWidgetAssignmentTargetAccess(params: {
  isSuperAdmin: boolean
  scopeTenantId: string | null
  target: WidgetAssignmentTarget | null | undefined
  allowedOrganizationIds?: string[] | null
}): WidgetAssignmentTargetAccess {
  const { isSuperAdmin, scopeTenantId, target, allowedOrganizationIds } = params
  if (!isSuperAdmin && !scopeTenantId) return 'forbidden'
  if (!target) return 'not-found'
  if (scopeTenantId && (target.tenantId ?? null) !== scopeTenantId) return 'not-found'
  if (!isSuperAdmin && allowedOrganizationIds) {
    const targetOrganizationId = target.organizationId ?? null
    if (!targetOrganizationId || !allowedOrganizationIds.includes(targetOrganizationId)) return 'forbidden'
  }
  return 'allowed'
}

export function resolveWidgetAssignmentRecordScope(target: WidgetAssignmentTarget): ResolvedAssignmentScope {
  return {
    tenantId: target.tenantId ?? null,
    organizationId: target.organizationId ?? null,
  }
}

export function resolveWidgetAssignmentReadScope(params: {
  auth: AuthScopeInput
  isSuperAdmin: boolean
  queryTenantId?: string | null
  queryOrganizationId?: string | null
  authorizedOrganizationId?: string | null
}): ResolvedAssignmentScope {
  const { auth, isSuperAdmin, queryTenantId, queryOrganizationId, authorizedOrganizationId } = params
  const effectiveOrganizationId = authorizedOrganizationId !== undefined
    ? (authorizedOrganizationId && authorizedOrganizationId.length ? authorizedOrganizationId : null)
    : (auth.orgId ?? null)
  if (isSuperAdmin) {
    return {
      tenantId: (queryTenantId && queryTenantId.length ? queryTenantId : auth.tenantId) ?? null,
      organizationId:
        (queryOrganizationId && queryOrganizationId.length ? queryOrganizationId : effectiveOrganizationId) ?? null,
    }
  }
  return {
    tenantId: auth.tenantId ?? null,
    organizationId: effectiveOrganizationId,
  }
}

export async function canAssignWidgetsInScope(params: {
  rbac: WidgetAssignmentRbacService
  userId: string
  feature: string
  scope: ResolvedAssignmentScope
  isSuperAdmin?: boolean
  acl?: WidgetAssignmentAcl | null
}): Promise<boolean> {
  const { rbac, userId, feature, scope } = params
  if (params.isSuperAdmin === true || params.acl?.isSuperAdmin === true) {
    return authorizeFeatures([feature], {
      grantedFeatures: ['*'],
      unrestricted: true,
    })
  }

  // Tenant-wide rows (organizationId === null) affect every organization in the tenant.
  // Only superadmins or callers with unrestricted tenant-wide access to the feature may
  // read or mutate them; org-restricted admins must fail closed.
  if (scope.organizationId === null) {
    if (!scope.tenantId) return false
    if (typeof rbac.resolveFeatureOrganizationAccess !== 'function') {
      return false
    }
    const access = await rbac.resolveFeatureOrganizationAccess(userId, [feature], {
      tenantId: scope.tenantId,
    })
    return access.unrestricted === true
  }

  if (typeof rbac.userHasAllFeatures === 'function') {
    return rbac.userHasAllFeatures(userId, [feature], scope)
  }

  const acl = params.acl ?? (typeof rbac.loadAcl === 'function' ? await rbac.loadAcl(userId, scope) : null)
  if (!acl) return false
  const isAclSuperAdmin = acl.isSuperAdmin === true
  const organizations = acl.organizations
  const scopeAllowed = isAclSuperAdmin
    || organizations == null
    || organizations.includes('__all__')
    || organizations.includes(scope.organizationId)
  return authorizeFeatures([feature], {
    grantedFeatures: isAclSuperAdmin ? ['*'] : (acl.features ?? []),
    unrestricted: isAclSuperAdmin,
    scopeAllowed,
  })
}
