import type { CacheStrategy } from '@open-mercato/cache'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'

function normalizeTenantId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Runs a cache read/write bound to the given tenant partition so callers outside
 * an HTTP cache-tenant context (workers, OIDC/SCIM, request-scoped interceptors)
 * read and seal entries under `tenant:<tenantId>:` rather than `tenant:global:`.
 */
export function runInAccessScopeCacheTenant<T>(
  tenantId: string | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return runWithCacheTenant(normalizeTenantId(tenantId), fn)
}

/**
 * Deletes cache tags across the active cache-tenant context, the global (`null`)
 * partition, and every explicit tenant hint — matching `RbacService.deleteCacheByTags`.
 */
export async function deleteAccessScopeCacheByTags(
  cache: CacheStrategy | null | undefined,
  tags: readonly string[],
  tenantHints: readonly (string | null | undefined)[] = [],
): Promise<void> {
  if (!cache || tags.length === 0) return
  const uniqueTags = Array.from(new Set(tags))
  const contexts = new Set<string | null>([getCurrentCacheTenant() ?? null, null])
  for (const hint of tenantHints) {
    contexts.add(normalizeTenantId(hint))
  }
  for (const contextTenantId of contexts) {
    await runWithCacheTenant(contextTenantId, async () => {
      await cache.deleteByTags(uniqueTags)
    })
  }
}
