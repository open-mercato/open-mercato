import type { AwilixContainer } from 'awilix'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import {
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope, OrganizationScopeService } from '@open-mercato/shared/lib/auth/principal-service'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'

type OrganizationHomeAuth = { orgId?: string | null } | null | undefined

export function resolveScopedOrganizationIds(
  scope: OrganizationScope | null | undefined,
  auth: OrganizationHomeAuth,
): string[] | undefined {
  if (scope?.selectedId) return [scope.selectedId]
  if (Array.isArray(scope?.filterIds)) return scope.filterIds
  if (scope?.filterIds === null) return undefined
  if (!scope && auth?.orgId) return [auth.orgId]
  return undefined
}

export function resolveAuthorizedScopeOrganizationId(input: {
  scope: OrganizationScope
  auth: OrganizationHomeAuth
  request: Request
}): string | null {
  const { scope, auth, request } = input
  const allowedIds = scope.allowedIds ?? null
  const filterIds = scope.filterIds ?? null
  const featureContext = getRouteFeatureContext(request)
  if (featureContext) return featureContext.effectiveOrganizationId
  const authOrgId = typeof auth?.orgId === 'string' && auth.orgId.trim().length > 0 ? auth.orgId.trim() : null
  const authorizedHomeOrgId = authOrgId
    && (!Array.isArray(allowedIds) || allowedIds.includes(authOrgId))
    && (!Array.isArray(filterIds) || filterIds.includes(authOrgId))
    ? authOrgId
    : null
  const singleScopeOrgId = Array.isArray(filterIds) && filterIds.length === 1
    ? filterIds[0]
    : (Array.isArray(allowedIds) && allowedIds.length === 1 ? allowedIds[0] : null)
  return scope.selectedId
    ?? authorizedHomeOrgId
    ?? singleScopeOrgId
    ?? (Array.isArray(allowedIds) && allowedIds.length ? allowedIds[0] : null)
}

export async function resolveAuthorizedCurrencyOrganizationId(input: {
  container: AwilixContainer
  auth: AuthContext | null | undefined
  request: Request
  allowAllOrganizations?: boolean
}): Promise<string | null> {
  const { container, auth, request, allowAllOrganizations = true } = input
  if (!auth?.sub) return null
  if (isSuperAdminAuth(auth)) {
    return allowAllOrganizations ? auth.orgId ?? null : resolveActiveOrganizationId(auth)
  }
  const organizationScopeService = container.resolve<OrganizationScopeService>('organizationScopeService')
  const scope = await organizationScopeService.resolveForRequest({ auth, request })
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) throw forbidden()
  if (scope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = request.method === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    throw new CrudHttpError(422, {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    }, { headers })
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) throw forbidden()
  return resolveAuthorizedScopeOrganizationId({ scope, auth, request })
}
