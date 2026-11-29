import type { AwilixContainer } from 'awilix'

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>
}

/**
 * Granted features of the caller, for the shared-channel branch of
 * `assertCanManageChannel`. A super-admin is passed as `['*']`.
 */
export async function loadInboundSourcesUserFeatures(
  container: AwilixContainer,
  userId: string,
  tenantId: string,
  organizationId: string | null,
): Promise<string[]> {
  try {
    const rbac = container.resolve('rbacService') as RbacServiceLike
    const acl = await rbac.loadAcl(userId, { tenantId, organizationId })
    if (acl?.isSuperAdmin) return ['*']
    return Array.isArray(acl?.features) ? acl.features : []
  } catch {
    return []
  }
}
