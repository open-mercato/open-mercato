import type { HttpMethod } from '../../modules/registry'
import type { RateLimitConfig } from '../ratelimit/types'
import { readLegacyFeatureSets } from '../../security/featurePolicy'

export type MethodMetadata = {
  requireAuth?: boolean
  skipPlatformAuth?: boolean
  /** @deprecated Ignored at runtime — role names are mutable and can be spoofed. Use `requireFeatures` instead. earliest-removal=0.12.0 */
  requireRoles?: string[]
  requireFeatures?: string[]
  /** @deprecated Scoped alternatives for migrating to requireFeatures. earliest-removal=0.13.0 */
  legacyRequireFeatures?: string[][]
  rateLimit?: RateLimitConfig
  /** Route-declared opt-out from module-resource-usage tracking (e.g. an endpoint that itself
   * reads/clears that telemetry, so tracking it would perturb the data it just reported). Set
   * `skipModuleResourceUsageTracking: true` in the route's `metadata` export for the method. */
  skipModuleResourceUsageTracking?: boolean
  /** Route-declared acknowledgement that its handler reads a body-supplied `tenantId` by some path
   * OTHER than the shared `withScopedPayload`/`parseScopedCommandInput` helpers (issue #7877) — the
   * convention (`packages/core/AGENTS.md`: "Always derive `tenantId` from the authenticated context,
   * never from request input") makes this rare; it is true only for a few superadmin/cross-tenant
   * management endpoints (e.g. `auth/roles`, `auth/roles/acl`, `auth/users/acl`). When the
   * dispatcher's body-peek cannot determine whether an oversized body carries a `tenantId` at all,
   * it fails closed (403 for a non-superadmin) ONLY for a route that sets this — every other route
   * (the overwhelming majority, including every CRUD-factory route and every upload/bulk endpoint)
   * keeps the pre-existing behavior of treating an unreadable body as "no candidate" for this
   * oversized-body case specifically; within-budget bodies are always fully checked regardless of
   * this flag.
   *
   * This is a narrow, best-effort backstop, not the only line of defense: a handler that reads a
   * body `tenantId` through `withScopedPayload`/`parseScopedCommandInput`
   * (`packages/shared/src/lib/api/scoped.ts`) is independently protected regardless of body size or
   * this flag — those helpers reject a non-superadmin's foreign `tenantId` unconditionally. This flag
   * only matters for a handler that reads a body `tenantId` by some other path and does not already
   * call `enforceTenantSelection` itself. */
  honorsBodyTenantId?: boolean
}

const authorizedRouteFeatures = new WeakMap<Request, readonly string[]>()

export function recordAuthorizedApiRouteFeatures(request: Request, features: string[]): void {
  authorizedRouteFeatures.set(request, Object.freeze([...features]))
}

export function getAuthorizedApiRouteFeatures(request: Request): string[] | undefined {
  const features = authorizedRouteFeatures.get(request)
  return features ? [...features] : undefined
}

export function extractMethodMetadata(metadata: unknown, method: HttpMethod): MethodMetadata | null {
  if (!metadata || typeof metadata !== 'object') return null
  const metadataRecord = metadata as Partial<Record<HttpMethod, unknown>>
  const entry = metadataRecord[method]
  const source = entry && typeof entry === 'object'
    ? entry as Record<string, unknown>
    : metadata as Record<string, unknown>
  const normalized: MethodMetadata = {}
  if (typeof source.requireAuth === 'boolean') normalized.requireAuth = source.requireAuth
  if (source.skipPlatformAuth === true) normalized.skipPlatformAuth = true
  if (Array.isArray(source.requireRoles)) {
    normalized.requireRoles = source.requireRoles.filter((role): role is string => typeof role === 'string' && role.length > 0)
  }
  if (Array.isArray(source.requireFeatures)) {
    normalized.requireFeatures = source.requireFeatures.filter((feature): feature is string => typeof feature === 'string' && feature.length > 0)
  }
  if (Object.hasOwn(source, 'legacyRequireFeatures')) {
    normalized.legacyRequireFeatures = readLegacyFeatureSets(source.legacyRequireFeatures)
  }
  if (source.rateLimit && typeof source.rateLimit === 'object') {
    const rl = source.rateLimit as Record<string, unknown>
    if (typeof rl.points === 'number' && typeof rl.duration === 'number') {
      normalized.rateLimit = {
        points: rl.points,
        duration: rl.duration,
        blockDuration: typeof rl.blockDuration === 'number' ? rl.blockDuration : undefined,
        keyPrefix: typeof rl.keyPrefix === 'string' ? rl.keyPrefix : undefined,
      }
    }
  }
  if (typeof source.skipModuleResourceUsageTracking === 'boolean') {
    normalized.skipModuleResourceUsageTracking = source.skipModuleResourceUsageTracking
  }
  if (typeof source.honorsBodyTenantId === 'boolean') {
    normalized.honorsBodyTenantId = source.honorsBodyTenantId
  }
  return Object.keys(normalized).length > 0 ? normalized : null
}

export function normalizeLoadedMetadata(
  metadata: unknown,
  method: HttpMethod,
  routeKind: 'route-file' | 'legacy'
): unknown {
  if (routeKind !== 'legacy') return metadata
  if (!metadata || typeof metadata !== 'object') return metadata
  const source = metadata as Record<string, unknown>
  if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].some((entryMethod) => entryMethod in source)) {
    return metadata
  }
  return { [method]: metadata }
}
