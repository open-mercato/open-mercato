import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import {
  isSelectionRejectedByFeatureScope,
  resolveAuthorizedOrganizationIdForRequest,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export type ResolvedExampleRequestScope = {
  tenantId: string
  organizationId: string | null
  organizationIds: string[] | null
  scope: OrganizationScope
}

function normalizeIds(ids: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(ids)) return null
  return Array.from(new Set(ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)))
}

async function createSelectionInvalidError(request: Request): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const headers = (request.method ?? 'GET').toUpperCase() === 'GET'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  return new CrudHttpError(
    422,
    {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

function isSuperAdminForeignTenantWithoutSelectedOrg(
  auth: NonNullable<AuthContext>,
  effectiveTenantId: string,
  selectedId: string | null,
): boolean {
  if (!isSuperAdminAuth(auth) || selectedId) return false
  const rawActorTenantId = 'actorTenantId' in auth ? auth.actorTenantId : auth.tenantId
  const actorTenantId = typeof rawActorTenantId === 'string' && rawActorTenantId.trim().length > 0
    ? rawActorTenantId.trim()
    : null
  return actorTenantId !== effectiveTenantId
}

export async function resolveExampleRequestScope({
  container,
  auth,
  request,
  allowAllOrganizations = false,
}: {
  container: AppContainer
  auth: NonNullable<AuthContext>
  request: Request
  allowAllOrganizations?: boolean
}): Promise<ResolvedExampleRequestScope> {
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  const effectiveTenantId = scope.tenantId ?? auth.tenantId ?? null
  if (!effectiveTenantId) {
    throw forbidden()
  }
  if (!isSuperAdminAuth(auth) && auth.tenantId && effectiveTenantId !== auth.tenantId) {
    throw forbidden()
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
    throw forbidden()
  }
  if (scope.selectionRejected) {
    if (isSelectionRejectedByFeatureScope(scope)) {
      throw forbidden()
    }
    throw await createSelectionInvalidError(request)
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }

  const organizationId = isSuperAdminAuth(auth)
    ? (scope.selectedId
      ?? (isSuperAdminForeignTenantWithoutSelectedOrg(auth, effectiveTenantId, scope.selectedId)
        ? null
        : await resolveAuthorizedOrganizationIdForRequest({
            container,
            auth,
            request,
            allowAllOrganizations,
          })))
    : await resolveAuthorizedOrganizationIdForRequest({
        container,
        auth,
        request,
        allowAllOrganizations,
      })

  if (
    organizationId
    && (
      (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(organizationId))
      || (Array.isArray(scope.filterIds) && !scope.filterIds.includes(organizationId))
    )
  ) {
    throw forbidden()
  }

  const organizationIds = normalizeIds(scope.filterIds) ?? normalizeIds(scope.allowedIds)
  return {
    tenantId: effectiveTenantId,
    organizationId,
    organizationIds,
    scope,
  }
}

export async function mapExampleScopeError(error: unknown): Promise<Response | null> {
  if (isCrudHttpError(error)) {
    return crudHttpErrorResponse(error)
  }
  return null
}
