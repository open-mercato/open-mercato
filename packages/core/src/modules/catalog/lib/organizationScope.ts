import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'

export type CatalogOrganizationScopeInput = {
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  selectionRejected?: boolean
}

function normalizeOrganizationId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOrganizationIds(ids: readonly string[]): string[] {
  return Array.from(
    new Set(
      ids
        .map((id) => normalizeOrganizationId(id))
        .filter((id): id is string => id !== null),
    ),
  )
}

export function resolveCatalogOrganizationIds(
  scope: CatalogOrganizationScopeInput,
  _authOrganizationId?: string | null,
): string[] | null {
  if (scope.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) return []
  const allowedIds = Array.isArray(scope.allowedIds) ? normalizeOrganizationIds(scope.allowedIds) : null
  if (allowedIds !== null && allowedIds.length === 0) return []
  if (Array.isArray(scope.filterIds)) {
    const filterIds = normalizeOrganizationIds(scope.filterIds)
    if (allowedIds !== null) {
      const allowedSet = new Set(allowedIds)
      return filterIds.filter((id) => allowedSet.has(id))
    }
    return filterIds
  }
  const selectedId = normalizeOrganizationId(scope.selectedId)
  if (selectedId) {
    if (allowedIds !== null && !allowedIds.includes(selectedId)) return []
    return [selectedId]
  }
  if (allowedIds !== null) return allowedIds
  return null
}

export function resolveCatalogDecryptionOrganizationId(
  selectedId: string | null | undefined,
  organizationIds: readonly string[] | null,
): string | null {
  const normalizedSelectedId = normalizeOrganizationId(selectedId)
  if (normalizedSelectedId && (organizationIds === null || organizationIds.includes(normalizedSelectedId))) {
    return normalizedSelectedId
  }
  return organizationIds?.length === 1 ? organizationIds[0] : null
}
