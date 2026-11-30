import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'

type OrganizationHomeAuth = { orgId?: string | null } | null | undefined

export function resolveScopedOrganizationIds(
  scope: OrganizationScope | null | undefined,
  auth: OrganizationHomeAuth,
): string[] | undefined {
  if (scope?.selectedId) return [scope.selectedId]
  if (Array.isArray(scope?.filterIds)) return scope.filterIds
  if (scope?.filterIds === null) return undefined
  if (!scope && auth?.orgId) return [auth.orgId]
  return undefined
}
