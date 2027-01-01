import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOrganizationIds(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((id) => normalizeOrganizationId(id))
        .filter((id): id is string => id !== null),
    ),
  )
}

function isUnresolvedScopeSentinel(scope: OrganizationScope | null | undefined): boolean {
  if (!scope) return true
  if (scope.tenantId === null) return true
  return typeof scope.tenantId === 'string' && scope.tenantId.trim().length === 0
}

function isFeatureRejectedSelection(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

function readRequestMethod(request: unknown): string | null {
  if (!request || typeof request !== 'object') return null
  const method = (request as { method?: unknown }).method
  return typeof method === 'string' && method.trim().length > 0 ? method.trim().toUpperCase() : null
}

function throwSelectionRejected(scope: OrganizationScope, request: unknown, forbiddenErrorKey: string): never {
  if (isFeatureRejectedSelection(scope)) {
    throw new CrudHttpError(403, { error: forbiddenErrorKey, code: 'forbidden' })
  }
  const method = readRequestMethod(request)
  const headers = method === 'GET' || method === 'HEAD'
    ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
    : undefined
  throw new CrudHttpError(
    422,
    {
      error: 'api.errors.organizationSelectionInvalid',
      code: 'organization_selection_invalid',
    },
    headers ? { headers } : undefined,
  )
}

export function organizationIdsFromAssistedSellingScope(
  scope: OrganizationScope | null,
  _fallbackOrganizationId: string | null = null,
): string[] | null {
  if (!scope || isUnresolvedScopeSentinel(scope)) return []
  if (scope.selectionRejected) return []
  const allowedIds = normalizeOrganizationIds(scope.allowedIds)
  if (allowedIds !== null && allowedIds.length === 0) return []
  const filterIds = normalizeOrganizationIds(scope.filterIds)
  if (filterIds !== null) {
    if (filterIds.length === 0) return []
    if (allowedIds !== null) {
      const allowedSet = new Set(allowedIds)
      return filterIds.filter((id) => allowedSet.has(id))
    }
    return filterIds
  }
  const selectedId = normalizeOrganizationId(scope.selectedId)
  if (selectedId !== null) {
    if (allowedIds !== null && !allowedIds.includes(selectedId)) return []
    return [selectedId]
  }
  if (allowedIds !== null) return allowedIds
  return normalizeOrganizationId(scope.tenantId) ? null : []
}

type ResolveScopeParams = Parameters<typeof resolveOrganizationScopeForRequest>[0]

async function loadValidatedAssistedSellingScope(
  params: ResolveScopeParams,
  forbiddenErrorKey: string,
): Promise<OrganizationScope> {
  let scope: OrganizationScope | null | undefined
  try {
    scope = await resolveOrganizationScopeForRequest(params)
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, { module: 'assisted_selling', code: 'assisted_selling.scope_resolution_failed' })
    throw new CrudHttpError(503, {
      error: 'assisted_selling.errors.organization_scope_unavailable',
      code: 'organization_scope_unavailable',
    })
  }
  if (!scope || isUnresolvedScopeSentinel(scope)) {
    throw new CrudHttpError(403, { error: forbiddenErrorKey, code: 'forbidden' })
  }
  const scopeTenantId = normalizeOrganizationId(scope.tenantId)
  const authTenantId = normalizeOrganizationId(params.auth?.tenantId)
  if (!params.auth?.isSuperAdmin && scopeTenantId && authTenantId && scopeTenantId !== authTenantId) {
    throw new CrudHttpError(403, { error: forbiddenErrorKey, code: 'forbidden' })
  }
  if (scope.selectionRejected === true) {
    throwSelectionRejected(scope, params.request, forbiddenErrorKey)
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw new CrudHttpError(403, { error: forbiddenErrorKey, code: 'forbidden' })
  }
  return scope
}

export type ResolvedAssistedSellingSettingsScope = {
  scope: OrganizationScope
  allowedOrganizationIds: string[] | null
}

/**
 * Resolves the authorized organization scope for store-settings routes without falling back
 * to the caller's raw home `auth.orgId`. Fails closed on scope errors (`503`), rejected
 * selections (`422` / `403` when feature-rejected), and empty/unauthorized scopes (`403`).
 */
export async function resolveAssistedSellingSettingsScope(
  params: ResolveScopeParams,
): Promise<ResolvedAssistedSellingSettingsScope> {
  const scope = await loadValidatedAssistedSellingScope(params, 'api.errors.forbidden')
  const selectedId = normalizeOrganizationId(scope.selectedId)
  let allowedOrganizationIds: string[] | null
  if (scope.allowedIds === null) {
    if (!normalizeOrganizationId(scope.tenantId)) {
      throw new CrudHttpError(403, { error: 'api.errors.forbidden', code: 'forbidden' })
    }
    if (Array.isArray(scope.filterIds)) {
      const normalizedFilterIds = normalizeOrganizationIds(scope.filterIds)
      if (!normalizedFilterIds || normalizedFilterIds.length === 0) {
        throw new CrudHttpError(403, { error: 'api.errors.forbidden', code: 'forbidden' })
      }
    }
    allowedOrganizationIds = null
  } else if (Array.isArray(scope.allowedIds)) {
    const normalizedAllowedIds = normalizeOrganizationIds(scope.allowedIds)
    if (!normalizedAllowedIds || normalizedAllowedIds.length === 0) {
      throw new CrudHttpError(403, { error: 'api.errors.forbidden', code: 'forbidden' })
    }
    if (selectedId !== null && !normalizedAllowedIds.includes(selectedId)) {
      throw new CrudHttpError(403, { error: 'api.errors.forbidden', code: 'forbidden' })
    }
    if (Array.isArray(scope.filterIds)) {
      const normalizedFilterIds = normalizeOrganizationIds(scope.filterIds)
      const allowedSet = new Set(normalizedAllowedIds)
      if (!normalizedFilterIds || !normalizedFilterIds.some((id) => allowedSet.has(id))) {
        throw new CrudHttpError(403, { error: 'api.errors.forbidden', code: 'forbidden' })
      }
    }
    allowedOrganizationIds = normalizedAllowedIds
  } else {
    throw new CrudHttpError(403, { error: 'api.errors.forbidden', code: 'forbidden' })
  }
  return { scope, allowedOrganizationIds }
}

/**
 * A scope-resolution failure fails closed with `503 organization_scope_unavailable`, rejected
 * selections fail closed with `422 organization_selection_invalid` (or `403` when rejected by
 * feature scope), and empty/unauthorized scopes fail closed with `403`: falling back to the
 * caller's home organization could grant wider access than the resolved scope allows.
 */
export async function resolveAssistedSellingOrganizationIds(params: ResolveScopeParams): Promise<string[] | null> {
  const scope = await loadValidatedAssistedSellingScope(params, 'assisted_selling.errors.forbidden')
  const organizationIds = organizationIdsFromAssistedSellingScope(scope)
  if (Array.isArray(organizationIds) && organizationIds.length === 0) {
    throw new CrudHttpError(403, { error: 'assisted_selling.errors.forbidden', code: 'forbidden' })
  }
  return organizationIds
}
