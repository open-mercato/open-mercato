import type { AwilixContainer } from 'awilix'
import type { OrganizationScopeService } from '@open-mercato/shared/lib/auth/principal-service'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isExplicitlyEmptyOrganizationScope,
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
  SELECTED_ORGANIZATION_COOKIE,
} from '@open-mercato/shared/lib/scope/cookies'
import { resolveAuthorizedScopeOrganizationId } from './organizationScope'

export async function resolveFetchScope(container: AwilixContainer, request: Request, auth: AuthContext) {
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) throw new CrudHttpError(401, { error: translate('api.errors.unauthorized', 'Unauthorized') })
  const scope = await container.resolve<OrganizationScopeService>('organizationScopeService').resolveForRequest({ auth, request })
  const requestedOrganizationId = parseSelectedOrganizationCookie(request.headers.get('cookie'))?.trim() || null

  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
    throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
  }

  const hasConcreteRequest = Boolean(
    requestedOrganizationId && !isAllOrganizationsSelection(requestedOrganizationId),
  )
  if (scope.selectionRejected || (hasConcreteRequest && requestedOrganizationId !== scope.selectedId)) {
    const headers = request.method === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    throw new CrudHttpError(
      422,
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      { headers },
    )
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
  }

  const organizationId = isAllOrganizationsSelection(requestedOrganizationId)
    ? null
    : resolveAuthorizedScopeOrganizationId({ scope, auth, request })

  if (organizationId && [scope.filterIds, scope.allowedIds].some((ids) => Array.isArray(ids) && !ids.includes(organizationId))) {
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
