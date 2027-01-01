import { buildOrgScopeTenantCacheTag } from '@open-mercato/core/modules/directory/utils/organizationScope'

export const ACCESS_SCOPE_ALL_CACHE_TAG = 'access_scopes:all'

export function buildAccessScopeUserCacheTag(userId: string): string {
  return `access_scopes:user:${userId}`
}

export function buildAccessScopeTenantCacheTag(tenantId: string): string {
  return `access_scopes:tenant:${tenantId}`
}

export function buildAccessScopeDecisionTags(userId: string, tenantId: string): string[] {
  return [
    buildAccessScopeUserCacheTag(userId),
    buildAccessScopeTenantCacheTag(tenantId),
    ACCESS_SCOPE_ALL_CACHE_TAG,
    `rbac:user:${userId}`,
    `rbac:tenant:${tenantId}`,
    'rbac:all',
    buildOrgScopeTenantCacheTag(tenantId),
  ]
}
