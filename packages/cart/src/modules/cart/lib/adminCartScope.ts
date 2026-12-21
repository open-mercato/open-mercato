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
