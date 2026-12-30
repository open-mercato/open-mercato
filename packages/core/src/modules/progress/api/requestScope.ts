import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type {
  OrganizationScope,
  OrganizationScopeService,
} from '@open-mercato/shared/lib/auth/principal-service'
import { resolveUnscopedCreateHomeOrganizationCandidate } from '../lib/organizationScope'

export async function resolveProgressRequestScope(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  request: Request,
): Promise<OrganizationScope> {
  const tenantId = normalizeScopeId(auth.tenantId)
  if (tenantId === null) return deniedOrganizationScope()

  const organizationScopeService = container.resolve<OrganizationScopeService>('organizationScopeService')
  const scope = await organizationScopeService.resolveForRequest({ auth, request, tenantId })
  if (normalizeScopeId(scope.tenantId) !== tenantId) return deniedOrganizationScope()

  return { ...scope, tenantId }
}

export async function resolveProgressCreateScope(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  request: Request,
): Promise<OrganizationScope> {
  const scope = await resolveProgressRequestScope(container, auth, request)
  const homeOrganizationId = resolveUnscopedCreateHomeOrganizationCandidate(
    auth,
    scope,
    request.headers.get('cookie'),
  )
  if (!homeOrganizationId || scope.tenantId === null) return scope

  const organizationScopeService = container.resolve<OrganizationScopeService>('organizationScopeService')
  const homeScope = await organizationScopeService.resolveForRequest({
    auth,
    request,
    tenantId: scope.tenantId,
    selectedId: homeOrganizationId,
  })
  const homeAllowed = homeScope.allowedIds === null || homeScope.allowedIds.includes(homeOrganizationId)
  const homeFiltered = homeScope.filterIds === null || homeScope.filterIds.includes(homeOrganizationId)
  if (
    normalizeScopeId(homeScope.tenantId) !== scope.tenantId
    || homeScope.selectedId !== homeOrganizationId
    || homeScope.selectionRejected === true
    || !homeAllowed
    || !homeFiltered
  ) {
    return scope
  }
  return { ...homeScope, tenantId: scope.tenantId }
}

function normalizeScopeId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function deniedOrganizationScope(): OrganizationScope {
  return {
    selectedId: null,
    filterIds: [],
    allowedIds: [],
    tenantId: null,
    selectionRejected: true,
  }
}

export function hasReadableProgressScope(scope: OrganizationScope): scope is OrganizationScope & { tenantId: string } {
  return scope.tenantId !== null && (scope.filterIds === null || scope.filterIds.length > 0)
}

export function hasWritableProgressScope(scope: OrganizationScope): scope is OrganizationScope & { tenantId: string } {
  return hasReadableProgressScope(scope) && scope.selectionRejected !== true
}
