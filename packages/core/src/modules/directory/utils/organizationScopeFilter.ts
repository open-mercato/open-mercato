import type { OrganizationScope } from './organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
export { resolveSingleOrganizationIdOrDeny } from '@open-mercato/shared/lib/auth/organizationScope'

export type OrganizationScopeFilter = {
  organizationIds: string[] | undefined
  where: { organizationId?: { $in: string[] } }
  /**
   * @deprecated Use `rbacOrganizationIds` with `resolveFeatureScopedOrganizationIds` (or check the
   * loaded record's `organizationId`) so a feature granted in one organization is never applied to
   * other visible organizations. earliest-removal=0.13.0
   */
  rbacOrganizationId: string | null
  /**
   * Organizations covered by this filter for RBAC evaluation:
   * - `[id]` for a single organization (safe for a single-org `userHasAllFeatures` check),
   * - `[]` when explicitly empty (deny),
   * - `[id1, id2, ...]` for multiple visible organizations, or
   * - `null` for unrestricted "All organizations".
   * Callers with multiple or `null` organizations MUST resolve per-organization feature access
   * (e.g. via `resolveFeatureScopedOrganizationIds`) or check against the loaded row's organization.
   */
  rbacOrganizationIds?: string[] | null
}

type OrgAuthLike = { orgId?: string | null } | null | undefined

export function resolveOrganizationScopeFilter(
  scope: OrganizationScope | null | undefined,
  auth: OrgAuthLike,
): OrganizationScopeFilter {
  const isExplicitlyEmpty = isExplicitlyEmptyOrganizationScope(scope)

  const organizationIds = (() => {
    if (isExplicitlyEmpty) return []
    if (scope?.selectedId) return [scope.selectedId]
    if (Array.isArray(scope?.filterIds)) return scope.filterIds
    if (scope?.filterIds === null) return undefined
    if (!scope && auth?.orgId) return [auth.orgId]
    return undefined
  })()

  return {
    organizationIds,
    where: organizationIds ? { organizationId: { $in: organizationIds } } : {},
    rbacOrganizationId: isExplicitlyEmpty ? null : (scope?.selectedId ?? auth?.orgId ?? null),
    rbacOrganizationIds: organizationIds ?? null,
  }
}
