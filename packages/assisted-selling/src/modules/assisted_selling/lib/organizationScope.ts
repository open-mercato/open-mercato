import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export function organizationIdsFromAssistedSellingScope(
  scope: OrganizationScope | null,
  fallbackOrganizationId: string | null,
): string[] | null {
  if (!scope) return fallbackOrganizationId ? [fallbackOrganizationId] : null
  const filterIds = Array.isArray(scope.filterIds)
    ? scope.filterIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : null
  if (filterIds === null) {
    if (scope.allowedIds === null) return null
    return fallbackOrganizationId ? [fallbackOrganizationId] : null
  }
  if (filterIds.length > 0) return Array.from(new Set(filterIds))
  if (!fallbackOrganizationId) return []
  const allowedIds = Array.isArray(scope.allowedIds) ? scope.allowedIds : null
  if (allowedIds === null || allowedIds.length === 0 || allowedIds.includes(fallbackOrganizationId)) {
    return [fallbackOrganizationId]
  }
  return []
}

type ResolveScopeParams = Parameters<typeof resolveOrganizationScopeForRequest>[0]

/**
 * A scope-resolution failure fails closed with `503 organization_scope_unavailable`: falling back
 * to the caller's home organization could grant wider access than the unresolved scope allows.
 */
export async function resolveAssistedSellingOrganizationIds(params: ResolveScopeParams): Promise<string[] | null> {
  let scope: OrganizationScope
  try {
    scope = await resolveOrganizationScopeForRequest(params)
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, { module: 'assisted_selling', code: 'assisted_selling.scope_resolution_failed' })
    throw new CrudHttpError(503, {
      error: 'assisted_selling.errors.organization_scope_unavailable',
      code: 'organization_scope_unavailable',
    })
  }
  return organizationIdsFromAssistedSellingScope(scope, scope?.selectedId ?? params.auth?.orgId ?? null)
}
