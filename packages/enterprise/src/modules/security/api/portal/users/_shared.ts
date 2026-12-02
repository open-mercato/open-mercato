import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { CustomerMfaPrincipalResolver } from '../../../services/CustomerMfaPrincipalResolver'
import type { SecurityUsersRequestContext } from '../../users/_shared'

export const PORTAL_USER_NOT_FOUND_MESSAGE = 'User not found'
export const PORTAL_USERS_MFA_UNAVAILABLE_MESSAGE = 'Portal MFA is not available.'

export type PortalUserTarget = {
  resolver: CustomerMfaPrincipalResolver
  customerUser: CustomerUser
  tenantId: string
  organizationId: string | null
}

function normalizeNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function normalizeOrganizationList(values: unknown): string[] | null {
  if (!Array.isArray(values)) return null
  return values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

export function resolvePortalUsersResolver(ctx: SecurityUsersRequestContext): CustomerMfaPrincipalResolver {
  const resolver = tryResolve<CustomerMfaPrincipalResolver>(ctx.container, 'customerMfaPrincipalResolver') ?? null
  if (!resolver || !resolver.isAvailable()) {
    throw new CrudHttpError(404, { error: PORTAL_USERS_MFA_UNAVAILABLE_MESSAGE })
  }
  return resolver
}

export async function resolvePortalUserTarget(
  ctx: SecurityUsersRequestContext,
  customerUserId: string,
): Promise<PortalUserTarget> {
  const resolver = resolvePortalUsersResolver(ctx)
  const tenantId = normalizeNullableString(ctx.auth.tenantId)
  if (!tenantId) {
    throw new CrudHttpError(404, { error: PORTAL_USER_NOT_FOUND_MESSAGE })
  }

  const customerUser = await resolver.findTenantUser(customerUserId, tenantId)
  if (!customerUser || customerUser.tenantId !== tenantId) {
    throw new CrudHttpError(404, { error: PORTAL_USER_NOT_FOUND_MESSAGE })
  }

  const rbacService = ctx.container.resolve<RbacService>('rbacService')
  const acl = await rbacService.loadAcl(ctx.auth.sub, {
    tenantId,
    organizationId: normalizeNullableString(ctx.auth.orgId),
  })
  const organizations = normalizeOrganizationList(acl?.organizations)
  const organizationId = normalizeNullableString(customerUser.organizationId)
  if (organizations !== null && !organizations.includes('__all__')) {
    if (!organizationId || !organizations.includes(organizationId)) {
      throw new CrudHttpError(404, { error: PORTAL_USER_NOT_FOUND_MESSAGE })
    }
  }

  return { resolver, customerUser, tenantId, organizationId }
}
