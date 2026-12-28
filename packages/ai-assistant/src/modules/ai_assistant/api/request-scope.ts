import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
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

export function getAiKeyOwnerAuth(request: Request) {
  return resolveAiAuth(request, 'key-owner')
}

async function resolveAiAuth(request: Request, mode: 'active' | 'filtered' | 'key-owner') {
  const auth = await getAuthFromRequest(request)
  if (!auth) return null
  const container = await getAiRequestContainer(request)
  const context = { container, auth, request }
  const authorizedOrgId = await resolveAuthorizedOrganizationIdForRequest(context)
  const scope = mode === 'active' ? null : await resolveOrganizationScopeForRequest(context)
  if (scope?.selectionRejected || scope?.filterIds?.length === 0) return null
  const preserveFloatingOwner = mode === 'key-owner' && auth.orgId === null && !scope?.selectedId
  const orgId = preserveFloatingOwner ? null : authorizedOrgId
  return { ...auth, orgId, ...(scope ? { filterIds: scope.filterIds } : {}) }
}
