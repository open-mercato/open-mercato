import { runWithCacheTenant } from '@open-mercato/cache/tenantContext'
import type { AppContainer } from '../di/container'
import { getTelemetryRuntime } from '../telemetry/runtime'
import { tenantBrandStyleSchema, type BrandStyle } from './brand-style'
import {
  projectTenantBrandingToChromeBrand,
  type ProjectedChromeBrand,
  type ProjectedChromeLogo,
  type TenantBranding,
  type TenantBrandingLogo,
  type TenantBrandingSurface,
} from './projection'

export {
  projectTenantBrandingToChromeBrand,
  type ProjectedChromeBrand,
  type ProjectedChromeLogo,
  type TenantBranding,
  type TenantBrandingLogo,
  type TenantBrandingSurface,
}

export type TenantBrandingResolveInput = {
  tenantId: string | null
  organizationId: string | null
  surface: TenantBrandingSurface
  /** Populated only when `provider.varyByHost === true`. */
  host: string | null
}

export interface TenantBrandingProvider {
  resolve(input: TenantBrandingResolveInput): Promise<TenantBranding | null>
  varyByHost?: boolean
  varyByOrganization?: boolean
  /** Stable identifier included in the cache key (e.g. `'noop'`, `'branding_profiles'`). */
  id: string
}

export const TENANT_BRANDING_CACHE_TTL_MS = 300_000
export const TENANT_BRANDING_TIMEOUT_MS = 2_000
export const TENANT_BRANDING_CIRCUIT_MS = 30_000
export const TENANT_BRANDING_TAG = 'tenant-branding'

const MAX_PRODUCT_NAME_LENGTH = 60
const MAX_LOGO_DATA_URL_LENGTH = 350_000
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g
const HAS_CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/
const ROOT_RELATIVE_PATH_REGEX = /^\/(?!\/)[^\u0000-\u001F\u007F\s]*$/
const RASTER_DATA_URL_REGEX = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/

export function tenantBrandingTenantTag(tenantId: string): string {
  return `${TENANT_BRANDING_TAG}:${tenantId}`
}

export const noopTenantBrandingProvider: TenantBrandingProvider = {
  id: 'noop',
  async resolve() {
    return null
  },
}

type CacheEnvelope = {
  hit: true
  value: TenantBranding | null
}

type BrandingCacheLike = {
  get?: (key: string) => Promise<unknown>
  set?: (key: string, value: unknown, options?: { tags?: string[]; ttl?: number }) => Promise<void>
  deleteByTags?: (tags: string[]) => Promise<number | void>
}

const CIRCUIT_STORE_KEY = Symbol.for('@open-mercato/shared/branding/circuit')

function getCircuitMap(): Map<string, number> {
  const scope = globalThis as Record<symbol, Map<string, number> | undefined>
  if (!scope[CIRCUIT_STORE_KEY]) {
    scope[CIRCUIT_STORE_KEY] = new Map<string, number>()
  }
  return scope[CIRCUIT_STORE_KEY]
}

/** Test-only helper to clear the in-process provider failure circuit breaker. */
export function resetTenantBrandingCircuit(): void {
  getCircuitMap().clear()
}

function circuitKey(providerId: string, tenantId: string): string {
  return `${providerId}:${tenantId}`
}

function isCircuitOpen(providerId: string, tenantId: string, now = Date.now()): boolean {
  const map = getCircuitMap()
  const key = circuitKey(providerId, tenantId)
  const expiresAt = map.get(key)
  if (expiresAt === undefined) return false
  if (now < expiresAt) return true
  map.delete(key)
  return false
}

function openCircuit(providerId: string, tenantId: string, now = Date.now()): void {
  getCircuitMap().set(circuitKey(providerId, tenantId), now + TENANT_BRANDING_CIRCUIT_MS)
}

function clearTenantCircuits(tenantId: string): void {
  const map = getCircuitMap()
  const suffix = `:${tenantId}`
  for (const key of map.keys()) {
    if (key.endsWith(suffix)) {
      map.delete(key)
    }
  }
}

function sanitizeText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(CONTROL_CHARS_REGEX, '').trim()
  return cleaned.length > 0 ? cleaned : null
}

function isAllowedLogoSrc(src: string): boolean {
  if (ROOT_RELATIVE_PATH_REGEX.test(src)) return true
  if (src.length <= MAX_LOGO_DATA_URL_LENGTH && RASTER_DATA_URL_REGEX.test(src)) return true
  if (src.startsWith('https://') && !HAS_CONTROL_CHARS_REGEX.test(src)) {
    try {
      const parsed = new URL(src)
      return parsed.protocol === 'https:'
    } catch {
      return false
    }
  }
  return false
}

function sanitizeLogo(raw: unknown): TenantBrandingLogo | null {
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as Record<string, unknown>
  if (typeof candidate.src !== 'string') return null
  const src = candidate.src.trim()
  if (!src || !isAllowedLogoSrc(src)) return null
  const logo: TenantBrandingLogo = { src }
  const alt = sanitizeText(candidate.alt)
  if (alt !== null) logo.alt = alt.slice(0, 120)
  if (typeof candidate.width === 'number' && Number.isInteger(candidate.width) && candidate.width > 0) {
    logo.width = candidate.width
  }
  if (typeof candidate.height === 'number' && Number.isInteger(candidate.height) && candidate.height > 0) {
    logo.height = candidate.height
  }
  return logo
}

function sanitizeStyle(raw: unknown): BrandStyle | null {
  if (!raw || typeof raw !== 'object') return null
  const parsed = tenantBrandStyleSchema.safeParse(raw)
  if (!parsed.success) return null
  // Providers must set `logo: null` inside `style`; logos travel exclusively in `logos`.
  if (parsed.data.logo !== null) return null
  return parsed.data
}

/**
 * Field-level sanitization of a provider-returned `TenantBranding` object.
 * Drops only invalid fields so a bad `style` does not discard valid logos/name and vice versa.
 */
export function sanitizeTenantBranding(raw: unknown): TenantBranding | null {
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as Record<string, unknown>
  const result: TenantBranding = {}

  const name = sanitizeText(candidate.productName)
  if (name !== null && name.length <= MAX_PRODUCT_NAME_LENGTH) {
    result.productName = name
  }

  if (candidate.logos && typeof candidate.logos === 'object') {
    const rawLogos = candidate.logos as Record<string, unknown>
    const light = sanitizeLogo(rawLogos.light)
    const dark = sanitizeLogo(rawLogos.dark)
    if (light) {
      result.logos = dark ? { light, dark } : { light }
    }
  }

  const style = sanitizeStyle(candidate.style)
  if (style) {
    result.style = style
  }

  if (result.productName === undefined && result.logos === undefined && result.style === undefined) {
    return null
  }
  return result
}

function buildCacheKey(provider: TenantBrandingProvider, input: TenantBrandingResolveInput): string {
  const parts = ['tenant-branding', provider.id, input.tenantId ?? 'null', input.surface]
  if (provider.varyByOrganization) {
    parts.push(input.organizationId ?? 'null')
  }
  if (provider.varyByHost) {
    parts.push((input.host ?? 'null').trim().toLowerCase() || 'null')
  }
  return parts.join(':')
}

/** @internal */
export function resolveTenantBrandingProvider(container: AppContainer): TenantBrandingProvider {
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration('tenantBrandingProvider')) {
      return noopTenantBrandingProvider
    }
    const candidate = container.resolve('tenantBrandingProvider') as TenantBrandingProvider | null | undefined
    if (candidate && typeof candidate.resolve === 'function' && typeof candidate.id === 'string' && candidate.id.length > 0) {
      return candidate
    }
  } catch {
    // Missing registration → fall back to no-op
  }
  return noopTenantBrandingProvider
}

function resolveCache(container: AppContainer): BrandingCacheLike | null {
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration('cache')) {
      return null
    }
    const cache = container.resolve('cache') as BrandingCacheLike | null | undefined
    return cache && typeof cache === 'object' ? cache : null
  } catch {
    return null
  }
}

function isCacheEnvelope(value: unknown): value is CacheEnvelope {
  return Boolean(
    value
    && typeof value === 'object'
    && (value as { hit?: unknown }).hit === true
    && 'value' in (value as Record<string, unknown>),
  )
}

async function callProviderWithTimeout(
  provider: TenantBrandingProvider,
  input: TenantBrandingResolveInput,
  timeoutMs = TENANT_BRANDING_TIMEOUT_MS,
): Promise<TenantBranding | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      provider.resolve(input),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Tenant branding provider "${provider.id}" timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        if (typeof timer === 'object' && typeof timer.unref === 'function') {
          timer.unref()
        }
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function reportProviderError(error: unknown, providerId: string, surface: TenantBrandingSurface): void {
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'branding',
      code: 'branding.provider_resolve_failed',
      attributes: { providerId, surface },
    })
  } catch {
    // Telemetry failures must never break shell rendering
  }
}

export type ResolveTenantBrandingOptions = {
  /** Override provider timeout in milliseconds (primarily for tests). Defaults to 2000 ms. */
  timeoutMs?: number
}

/**
 * Resolve tenant branding through the DI-registered `tenantBrandingProvider`.
 *
 * Guarantees:
 * - Never throws.
 * - `tenantId === null` short-circuits to `null` without calling the provider.
 * - Caches hits and misses (`null`) under `runWithCacheTenant(tenantId, …)` with TTL 300 s and
 *   tags `['tenant-branding:{tenantId}', 'tenant-branding']`.
 * - Enforces a 2 s provider timeout and a 30 s per-tenant in-process failure circuit breaker.
 * - Sanitizes returned fields individually so invalid styles or logo URLs cannot break rendering
 *   or inject CSS/XSS.
 */
export async function resolveTenantBranding(
  container: AppContainer,
  input: TenantBrandingResolveInput,
  options?: ResolveTenantBrandingOptions,
): Promise<TenantBranding | null> {
  try {
    if (!input.tenantId) return null

    const provider = resolveTenantBrandingProvider(container)
    if (provider === noopTenantBrandingProvider || provider.id === 'noop') {
      return null
    }

    const effectiveInput: TenantBrandingResolveInput = {
      tenantId: input.tenantId,
      organizationId: input.organizationId ?? null,
      surface: input.surface,
      host: provider.varyByHost ? (input.host ?? null) : null,
    }

    const cache = resolveCache(container)
    const cacheKey = buildCacheKey(provider, effectiveInput)

    if (cache?.get) {
      try {
        const cached = await runWithCacheTenant(input.tenantId, () => cache.get!(cacheKey))
        if (isCacheEnvelope(cached)) {
          return cached.value
        }
      } catch (error) {
        try {
          getTelemetryRuntime()?.reportError(error, {
            module: 'branding',
            code: 'branding.cache_read_failed',
            attributes: { providerId: provider.id, surface: input.surface },
          })
        } catch {
          // Never throw from telemetry bridge
        }
      }
    }

    if (isCircuitOpen(provider.id, input.tenantId)) {
      return null
    }

    let raw: TenantBranding | null
    try {
      raw = await callProviderWithTimeout(
        provider,
        effectiveInput,
        options?.timeoutMs ?? TENANT_BRANDING_TIMEOUT_MS,
      )
    } catch (error) {
      openCircuit(provider.id, input.tenantId)
      reportProviderError(error, provider.id, input.surface)
      return null
    }

    const sanitized = sanitizeTenantBranding(raw)

    if (cache?.set) {
      try {
        const tags = [tenantBrandingTenantTag(input.tenantId), TENANT_BRANDING_TAG]
        await runWithCacheTenant(input.tenantId, () =>
          cache.set!(cacheKey, { hit: true, value: sanitized } satisfies CacheEnvelope, {
            tags,
            ttl: TENANT_BRANDING_CACHE_TTL_MS,
          }),
        )
      } catch (error) {
        try {
          getTelemetryRuntime()?.reportError(error, {
            module: 'branding',
            code: 'branding.cache_write_failed',
            attributes: { providerId: provider.id, surface: input.surface },
          })
        } catch {
          // Never throw from telemetry bridge
        }
      }
    }

    return sanitized
  } catch (error) {
    reportProviderError(error, 'unknown', input.surface)
    return null
  }
}

/**
 * Evict cached branding entries for `tenantId` using only the module-specific
 * `tenant-branding:{tenantId}` tag inside `runWithCacheTenant(tenantId, …)`.
 * Never deletes the shared `tenant:{id}` tag.
 */
export async function invalidateTenantBrandingCache(
  container: AppContainer,
  tenantId: string,
): Promise<void> {
  if (!tenantId) return
  clearTenantCircuits(tenantId)
  const cache = resolveCache(container)
  if (!cache?.deleteByTags) return
  try {
    await runWithCacheTenant(tenantId, () =>
      cache.deleteByTags!([tenantBrandingTenantTag(tenantId)]),
    )
  } catch (error) {
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'branding',
        code: 'branding.cache_invalidate_failed',
      })
    } catch {
      // Never throw from telemetry bridge
    }
  }
}
