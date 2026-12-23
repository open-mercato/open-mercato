import type { OrganizationScopeChangedDetail } from '@open-mercato/shared/lib/frontend/organizationEvents'

export function workspaceStorageKey(
  namespace: string | undefined,
  userId: string | null,
  { tenantId, organizationId }: OrganizationScopeChangedDetail,
): string | null {
  if (!namespace?.trim() || !userId?.trim() || !tenantId?.trim()) return null
  if (organizationId !== null && !organizationId?.trim()) return null
  return `om:workspace:${JSON.stringify([userId, tenantId, organizationId, namespace.trim()])}`
}
