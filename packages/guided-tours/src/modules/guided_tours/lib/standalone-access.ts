import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveActiveOrganizationId } from '@open-mercato/shared/lib/auth/organizationScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { FeatureTogglesService } from '@open-mercato/core/modules/feature_toggles/lib/feature-flag-check'

export const STANDALONE_TOGGLE_ID = 'guided_tours.standalone'
export const VIEW_FEATURE_ID = 'guided_tours.view'

const logger = createLogger('guided_tours').child({ component: 'standalone-access' })

type Resolver = Pick<AwilixContainer, 'resolve'>

export function tryResolveService<T>(container: Resolver, name: string): T | null {
  try {
    return container.resolve(name) as T
  } catch {
    return null
  }
}

export async function isStandaloneToggleOn(container: Resolver, tenantId: string | null): Promise<boolean> {
  if (!tenantId) return false
  const toggles = tryResolveService<FeatureTogglesService>(container, 'featureTogglesService')
  if (!toggles) return false
  try {
    const toggle = await toggles.getBoolConfig(STANDALONE_TOGGLE_ID, tenantId)
    return toggle.ok && toggle.value === true
  } catch (error) {
    logger.warn('Failed to resolve the standalone guided tours toggle', { error })
    return false
  }
}

export async function userHasFeatures(
  container: Resolver,
  userId: string,
  features: string[],
  scope: { tenantId: string | null; organizationId: string | null },
): Promise<boolean> {
  if (features.length === 0) return true
  const rbac = tryResolveService<RbacService>(container, 'rbacService')
  if (!rbac) return false
  try {
    return await rbac.userHasAllFeatures(userId, features, scope)
  } catch (error) {
    logger.warn('Failed to check guided tours features', { error })
    return false
  }
}

export async function resolveStandaloneEnabled(
  container: Resolver,
  auth: { sub?: string | null; tenantId: string | null; orgId: string | null; actorOrgId?: unknown; actorTenantId?: unknown },
): Promise<boolean> {
  if (!auth.tenantId || !auth.sub) return false
  const organizationId = resolveActiveOrganizationId(auth)
  if (!organizationId) return false
  if (!tryResolveService<RbacService>(container, 'rbacService')) return false
  if (!(await isStandaloneToggleOn(container, auth.tenantId))) return false
  return userHasFeatures(container, auth.sub, [VIEW_FEATURE_ID], {
    tenantId: auth.tenantId,
    organizationId,
  })
}
