// Invalidate the OrganizationScope cache when an organization mutates.
//
// resolveOrganizationScopeForRequest caches its result with a short TTL
// (default 60s, OM_ORG_SCOPE_CACHE_TTL_MS). When an organization is
// created/updated/deleted, the cached scope for users of the affected
// tenant may be stale (visibility set or descendant tree changed). We
// drop every cache entry tagged for that tenant; the TTL is the backstop
// for races where the event fires after a request reads the cache.

import { buildOrgScopeTenantCacheTag } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runWithCacheTenant } from '@open-mercato/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('directory').child({ component: 'invalidate-org-scope-cache' })

type CacheService = {
  deleteByTags(tags: string[]): Promise<number>
}

type TenantCacheInvalidator = {
  invalidateTenantCache?(tenantId: string): Promise<void>
}

export const metadata = {
  event: 'directory.organization.*',
  persistent: false,
  id: 'directory:invalidate-org-scope-cache',
}

export default async function handle(
  payload: unknown,
  ctx: { resolve: <T = unknown>(name: string) => T },
): Promise<void> {
  const data = (payload ?? {}) as Record<string, unknown>
  const tenantId = typeof data.tenantId === 'string' ? data.tenantId : null
  if (!tenantId) return
  let cache: CacheService | null = null
  try {
    cache = ctx.resolve<CacheService>('cache')
  } catch {
    cache = null
  }
  if (cache) {
    try {
      await runWithCacheTenant(tenantId, () =>
        cache.deleteByTags([buildOrgScopeTenantCacheTag(tenantId)]),
      )
    } catch (err) {
      logger.warn('Failed to invalidate organization scope cache for tenant', { tenantId, err })
      reportTelemetryError(err, { module: 'directory', code: 'directory.org_scope_cache.invalidation_failed' })
    }
  }
  let rbac: TenantCacheInvalidator | null = null
  try {
    rbac = ctx.resolve<TenantCacheInvalidator>('rbacService')
  } catch {
    rbac = null
  }
  if (typeof rbac?.invalidateTenantCache === 'function') {
    try {
      await rbac.invalidateTenantCache(tenantId)
    } catch (err) {
      logger.warn('Failed to invalidate tenant RBAC cache after organization event', { tenantId, err })
      reportTelemetryError(err, { module: 'directory', code: 'directory.org_scope_cache.rbac_invalidation_failed' })
    }
  }
}
