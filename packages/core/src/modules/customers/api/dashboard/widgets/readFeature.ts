import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

export type WidgetFeatureReadChecker = (feature: string, organizationId: string | null) => Promise<boolean>

/**
 * Widget rows can span every organization in the request scope, so a record-read feature
 * is checked per organization and memoized (#12658): a dashboard widget must not surface
 * record data the caller's role cannot read through the dedicated endpoints. When the
 * caller has no user id or no RBAC service, access is denied (fail closed).
 */
export function createWidgetFeatureReadChecker(
  rbac: RbacService | undefined,
  userId: string | null | undefined,
  tenantId: string,
): WidgetFeatureReadChecker {
  const cache = new Map<string, boolean>()
  return async (feature, organizationId) => {
    if (!userId || !rbac) return false
    const key = `${feature}\u0000${organizationId ?? ''}`
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const allowed = await rbac.userHasAllFeatures(userId, [feature], { tenantId, organizationId })
    cache.set(key, allowed)
    return allowed
  }
}
