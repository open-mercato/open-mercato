import type { AwilixContainer } from 'awilix'
import type { OrganizationScopeService } from '@open-mercato/shared/lib/auth/principal-service'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveWriteOrganizationIdOrDeny, ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isAllOrganizationsSelection, parseSelectedOrganizationCookie } from '@open-mercato/shared/lib/scope/cookies'

export async function resolveFetchScope(container: AwilixContainer, request: Request, auth: AuthContext) {
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) throw new CrudHttpError(401, { error: translate('api.errors.unauthorized', 'Unauthorized') })
  const scope = await container.resolve<OrganizationScopeService>('organizationScopeService').resolveForRequest({ auth, request })
  const requestedOrganizationId = parseSelectedOrganizationCookie(request.headers.get('cookie'))?.trim()
  const selected = resolveWriteOrganizationIdOrDeny(scope, auth, { requestedOrganizationId, translate })
  const organizationId = isAllOrganizationsSelection(requestedOrganizationId) ? null : selected
  if (organizationId && [scope.filterIds, scope.allowedIds].some(ids => ids && !ids.includes(organizationId))) {
    throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
  }
  return { tenantId: scope.tenantId ?? auth.tenantId, organizationId, userId: auth.sub, organizationScope: scope }
}

export async function requireFetchScope(container: AwilixContainer, request: Request, auth: AuthContext) {
  const scope = await resolveFetchScope(container, request, auth)
  if (!scope.organizationId) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate('currencies.fetch.select_organization', 'Select one organization to configure exchange rate fetching.'),
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  return { ...scope, organizationId: scope.organizationId }
}
