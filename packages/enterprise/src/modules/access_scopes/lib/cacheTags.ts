export function buildAccessScopeUserCacheTag(userId: string): string {
  return `access_scopes:user:${userId}`
}

export function buildAccessScopeTenantCacheTag(tenantId: string): string {
  return `access_scopes:tenant:${tenantId}`
}
