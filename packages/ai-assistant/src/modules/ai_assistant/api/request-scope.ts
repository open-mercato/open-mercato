import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isOrganizationAccessAllowed } from '@open-mercato/shared/lib/auth/organizationAccess'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveAuthorizedOrganizationIdForRequest, resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'

const containers = new WeakMap<Request, ReturnType<typeof createRequestContainer>>()

export function getAiRequestContainer(request: Request) {
  const cached = containers.get(request)
  if (cached) return cached
  const created = createRequestContainer()
  containers.set(request, created)
  return created
}

export function getAiRequestAuth(request: Request, includeFilters = false) {
  return resolveAiAuth(request, includeFilters ? 'filtered' : 'active')
}

async function resolveMcpKeyScopeContext(context: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<AuthContext>
  request: Request
}) {
  const authorizedOrgId = await resolveAuthorizedOrganizationIdForRequest(context)
  const scope = await resolveOrganizationScopeForRequest(context)
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
    throw forbidden()
  }
  if (scope.selectionRejected) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(422, {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    })
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw forbidden()
  }
  const actorOrgId = 'actorOrgId' in context.auth ? context.auth.actorOrgId : undefined
  const preserveFloatingOwner = context.auth.orgId === null && !actorOrgId && !scope.selectedId
  const organizationId = preserveFloatingOwner ? null : authorizedOrgId
  if (!preserveFloatingOwner && !isOrganizationAccessAllowed({
    isSuperAdmin: isSuperAdminAuth(context.auth),
    allowedOrganizationIds: scope.allowedIds ?? null,
    targetOrganizationId: organizationId,
  })) {
    throw forbidden()
  }
  return { organizationId, scope }
}

export async function resolveAuthorizedMcpKeyOrganizationId(context: {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<string | null> {
  const { organizationId } = await resolveMcpKeyScopeContext(context)
  return organizationId
}

export async function getAiKeyOwnerAuth(request: Request) {
  const auth = await getAuthFromRequest(request)
  if (!auth) return null
  const container = await getAiRequestContainer(request)
  const { organizationId, scope } = await resolveMcpKeyScopeContext({ container, auth, request })
  return { ...auth, orgId: organizationId, filterIds: scope.filterIds }
}

async function resolveAiAuth(request: Request, mode: 'active' | 'filtered') {
  const auth = await getAuthFromRequest(request)
  if (!auth) return null
  const container = await getAiRequestContainer(request)
  const context = { container, auth, request }
  const authorizedOrgId = await resolveAuthorizedOrganizationIdForRequest(context)
  const scope = mode === 'active' ? null : await resolveOrganizationScopeForRequest(context)
  if (scope?.selectionRejected || scope?.filterIds?.length === 0) return null
  return { ...auth, orgId: authorizedOrgId, ...(scope ? { filterIds: scope.filterIds } : {}) }
}
