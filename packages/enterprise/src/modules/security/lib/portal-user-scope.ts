import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import type { CustomerMfaPrincipalResolver } from '../services/CustomerMfaPrincipalResolver'
import { canAccessFeatureOrganization } from './feature-organization-scope'

const PORTAL_MFA_RESET_FEATURE_SETS = [['security.portal_mfa.reset']] as const

export const PORTAL_USER_NOT_FOUND_MESSAGE = 'User not found'
export const PORTAL_USERS_MFA_UNAVAILABLE_MESSAGE = 'Portal MFA is not available.'

export type PortalUserScopeActor = {
  sub: string
  tenantId?: string | null
  orgId?: string | null
}

export type PortalUserTarget = {
  resolver: CustomerMfaPrincipalResolver
  customerUser: CustomerUser
  tenantId: string
  organizationId: string | null
}

function normalizeNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function resolvePortalUsersResolver(container: SoftResolver): CustomerMfaPrincipalResolver {
  const resolver = tryResolve<CustomerMfaPrincipalResolver>(container, 'customerMfaPrincipalResolver') ?? null
  if (!resolver || !resolver.isAvailable()) {
    throw new CrudHttpError(404, { error: PORTAL_USERS_MFA_UNAVAILABLE_MESSAGE })
  }
  return resolver
}

export async function resolveScopedPortalUser(
  container: SoftResolver,
  actor: PortalUserScopeActor,
  customerUserId: string,
): Promise<PortalUserTarget> {
  const resolver = resolvePortalUsersResolver(container)
  const tenantId = normalizeNullableString(actor.tenantId)
  if (!tenantId) {
    throw new CrudHttpError(404, { error: PORTAL_USER_NOT_FOUND_MESSAGE })
  }

  const customerUser = await resolver.findTenantUser(customerUserId, tenantId)
  if (!customerUser || customerUser.tenantId !== tenantId) {
    throw new CrudHttpError(404, { error: PORTAL_USER_NOT_FOUND_MESSAGE })
  }

  const organizationId = normalizeNullableString(customerUser.organizationId)
  const allowed = await canAccessFeatureOrganization(
    container,
    actor.sub,
    tenantId,
    organizationId,
    PORTAL_MFA_RESET_FEATURE_SETS,
  )
  if (!allowed) {
    throw new CrudHttpError(404, { error: PORTAL_USER_NOT_FOUND_MESSAGE })
  }

  return { resolver, customerUser, tenantId, organizationId }
}
