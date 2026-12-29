import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'

/**
 * The organizations a staff caller may read on the hand-written admin cart routes (§10.2),
 * derived from a resolved `OrganizationScope` the way `makeCrudRoute` derives
 * `ctx.organizationIds` for the list route. A local copy: `cart` imports nothing from another
 * module's `lib/`.
 *
 * `null` means unrestricted (no organization filter); an empty array means nothing is visible.
 */
export function organizationIdsFromCartScope(
  scope: OrganizationScope | null,
  fallbackOrganizationId: string | null,
): string[] | null {
  if (!scope) return fallbackOrganizationId ? [fallbackOrganizationId] : null
  if (scope.selectionRejected) return []
  const hasExplicitEmptyScope =
    (Array.isArray(scope.filterIds) && scope.filterIds.length === 0)
    || (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
  if (hasExplicitEmptyScope) return []
  const filterIds = Array.isArray(scope.filterIds)
    ? scope.filterIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : null
  if (filterIds === null) {
    if (scope.allowedIds === null) return null
    const allowedIds = Array.isArray(scope.allowedIds)
      ? Array.from(new Set(scope.allowedIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
      : []
    if (fallbackOrganizationId) {
      return allowedIds.includes(fallbackOrganizationId) ? [fallbackOrganizationId] : []
    }
    return allowedIds
  }
  if (filterIds.length > 0) return Array.from(new Set(filterIds))
  return []
}
