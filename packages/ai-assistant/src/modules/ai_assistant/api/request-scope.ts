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

export async function getAiRequestAuth(request: Request, includeFilters = false) {
  const auth = await getAuthFromRequest(request)
  if (!auth) return null
  const container = await getAiRequestContainer(request)
  const context = { container, auth, request }
  const orgId = await resolveAuthorizedOrganizationIdForRequest(context)
  const scope = includeFilters ? await resolveOrganizationScopeForRequest(context) : null
  if (scope?.selectionRejected || scope?.filterIds?.length === 0) return null
  return { ...auth, orgId, ...(scope ? { filterIds: scope.filterIds } : {}) }
}
