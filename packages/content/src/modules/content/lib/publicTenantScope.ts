import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache'
import {
  platformDomains,
  readForcedHost,
  tryNormalizeHostname,
  type HeaderGetter,
} from '@open-mercato/shared/lib/hostname'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { LegalDocumentDomain } from '../data/entities'
import {
  LEGAL_DOCUMENTS_CACHE_TAG,
  LEGAL_DOCUMENTS_CACHE_TTL_MS,
  LEGAL_DOCUMENTS_DEFAULT_TENANT_CACHE_KEY,
  LEGAL_DOCUMENT_DOMAINS_CACHE_TAG,
  buildLegalDocumentDomainCacheKey,
  type ContentCacheServiceLike,
} from './cache'
import { tenantExistsById } from './scope'
import { tryResolve, type ResolvableContainer } from './tryResolve'

const logger = createLogger('content').child({ component: 'public-tenant-scope' })

export const CONTENT_CONFIG_MODULE = 'content'
export const CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY = 'legal_documents'
export const LEGAL_DOCUMENTS_DEFAULT_TENANT_ENV = 'LEGAL_DOCUMENTS_DEFAULT_TENANT_ID'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SINGLE_LABEL_OR_HOST_CANDIDATE = /^[a-z0-9.:-]+$/

export type PublicLegalHostScope =
  | { class: 'platform'; tenantId: string | null; hostname: string }
  | { class: 'tenant'; tenantId: string; hostname: string }
  | { class: 'unknown'; hostname: string | null }

type ModuleConfigServiceLike = {
  getRecord<T = unknown>(
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<{ value: T; updatedAt: string | null } | null>
}

type CachedDomainLookup = { found: true; tenantId: string } | { found: false }
type CachedDefaultTenant = { tenantId: string | null }

/**
 * Extract the raw host authority from request headers (honoring the test-only
 * `X-Force-Host` override when `NODE_ENV === 'test'` and `X-Force-Host-Secret`
 * matches `FORCE_HOST_SECRET`, then `x-forwarded-host`, then `host`).
 */
export function readPublicRequestHostHeader(headers: HeaderGetter): string | null {
  const forced = readForcedHost(headers)
  if (forced) return forced
  const forwarded = headers.get('x-forwarded-host')
  if (forwarded && forwarded.trim().length > 0) return forwarded
  const host = headers.get('host')
  return host && host.trim().length > 0 ? host : null
}

/**
 * Parse a single Host header entry safely without tolerating whitespace,
 * embedded paths/queries/fragments, or credentials (`@`).
 */
function parseHostCandidate(rawHeader: string | null): {
  stripped: string
  normalizedDns: string | null
} | null {
  if (!rawHeader) return null
  const firstEntry = rawHeader.split(',')[0]?.trim() ?? ''
  if (!firstEntry) return null
  if (/[\s/?#@]/.test(firstEntry)) return null

  let stripped = firstEntry.toLowerCase()
  const portStart = stripped.lastIndexOf(':')
  if (portStart !== -1) {
    const portPart = stripped.slice(portStart + 1)
    if (!/^\d+$/.test(portPart)) return null
    stripped = stripped.slice(0, portStart)
  }
  if (stripped.endsWith('.')) stripped = stripped.slice(0, -1)
  if (!stripped) return null

  const normalizedDns = tryNormalizeHostname(firstEntry)
  if (!normalizedDns && !SINGLE_LABEL_OR_HOST_CANDIDATE.test(stripped)) {
    return null
  }
  return { stripped, normalizedDns }
}

/**
 * Returns true if the parsed host matches any entry in `PLATFORM_DOMAINS`.
 * Platform membership is always evaluated BEFORE any domain-binding lookup.
 */
export function isPlatformHostname(rawOrNormalized: string): boolean {
  const platforms = platformDomains()
  if (platforms.length === 0) return false
  const candidate = parseHostCandidate(rawOrNormalized)
  if (!candidate) return false
  if (candidate.normalizedDns && platforms.includes(candidate.normalizedDns)) {
    return true
  }
  return platforms.includes(candidate.stripped)
}

async function resolveConfiguredDefaultTenantId(
  em: EntityManager,
  container: ResolvableContainer | null | undefined,
): Promise<string | null> {
  const envValue = process.env[LEGAL_DOCUMENTS_DEFAULT_TENANT_ENV]?.trim() ?? ''
  if (envValue.length > 0) {
    if (!UUID_REGEX.test(envValue)) {
      logger.warn('LEGAL_DOCUMENTS_DEFAULT_TENANT_ID is not a valid UUID; treating as unset')
      return null
    }
    const exists = await tenantExistsById(em, envValue)
    if (!exists) {
      logger.warn('LEGAL_DOCUMENTS_DEFAULT_TENANT_ID does not match any active tenant; treating as unset', {
        tenantId: envValue,
      })
      return null
    }
    return envValue
  }

  const cache = tryResolve<ContentCacheServiceLike>(container, 'cache')
  if (cache) {
    try {
      const cached = await runWithCacheTenant(null, () => cache.get(LEGAL_DOCUMENTS_DEFAULT_TENANT_CACHE_KEY))
      if (cached && typeof cached === 'object' && 'tenantId' in cached) {
        const tenantId = (cached as CachedDefaultTenant).tenantId
        if (!tenantId) return null
        const exists = await tenantExistsById(em, tenantId)
        if (!exists) {
          logger.warn('Configured legal documents defaultTenantId no longer exists; treating as unset', { tenantId })
          return null
        }
        return tenantId
      }
    } catch (err) {
      logger.warn('Failed to read default-tenant cache entry', { err })
      getTelemetryRuntime()?.reportError(err, { code: 'content.legal_documents.default_tenant_cache_read_failed' })
    }
  }

  let configuredTenantId: string | null = null
  const moduleConfigService = tryResolve<ModuleConfigServiceLike>(container, 'moduleConfigService')
  if (moduleConfigService && typeof moduleConfigService.getRecord === 'function') {
    try {
      const record = await moduleConfigService.getRecord<{ defaultTenantId?: string | null }>(
        CONTENT_CONFIG_MODULE,
        CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY,
        { tenantId: null },
      )
      const raw = record?.value?.defaultTenantId
      if (typeof raw === 'string' && UUID_REGEX.test(raw.trim())) {
        configuredTenantId = raw.trim()
      }
    } catch (err) {
      logger.warn('Failed to read content.legal_documents default-tenant config', { err })
      getTelemetryRuntime()?.reportError(err, { code: 'content.legal_documents.default_tenant_config_read_failed' })
    }
  }

  if (configuredTenantId) {
    const exists = await tenantExistsById(em, configuredTenantId)
    if (!exists) {
      logger.warn('Configured legal documents defaultTenantId does not match any active tenant; treating as unset', {
        tenantId: configuredTenantId,
      })
      configuredTenantId = null
    }
  }

  if (cache) {
    try {
      await runWithCacheTenant(null, () =>
        cache.set(
          LEGAL_DOCUMENTS_DEFAULT_TENANT_CACHE_KEY,
          { tenantId: configuredTenantId } satisfies CachedDefaultTenant,
          { ttl: LEGAL_DOCUMENTS_CACHE_TTL_MS, tags: [LEGAL_DOCUMENTS_CACHE_TAG] },
        ),
      )
    } catch (err) {
      logger.warn('Failed to cache default-tenant setting', { err })
      getTelemetryRuntime()?.reportError(err, { code: 'content.legal_documents.default_tenant_cache_write_failed' })
    }
  }

  return configuredTenantId
}

/**
 * Normative, ordered public-page host classifier:
 * 1. Platform host (`host ∈ platformDomains()`) — checked FIRST; resolves optional
 *    default tenant (env > instance setting) or `null` (instance scope).
 * 2. Bound tenant domain (`legal_document_domains` row matching normalized host).
 * 3. Unknown host (unbound, unparseable, missing, or lookup failure) — renders
 *    neutral sample only, never instance rows and never the default tenant.
 */
export async function classifyPublicLegalHost(params: {
  headers: HeaderGetter
  em: EntityManager
  container?: ResolvableContainer | null
}): Promise<PublicLegalHostScope> {
  const rawHeader = readPublicRequestHostHeader(params.headers)
  const candidate = parseHostCandidate(rawHeader)
  if (!candidate) {
    return { class: 'unknown', hostname: null }
  }

  const platforms = platformDomains()
  const platformMatch =
    (candidate.normalizedDns && platforms.includes(candidate.normalizedDns))
      ? candidate.normalizedDns
      : platforms.includes(candidate.stripped)
        ? candidate.stripped
        : null

  if (platformMatch) {
    const defaultTenantId = await resolveConfiguredDefaultTenantId(params.em, params.container)
    return {
      class: 'platform',
      tenantId: defaultTenantId,
      hostname: platformMatch,
    }
  }

  const hostname = candidate.normalizedDns
  if (!hostname) {
    return { class: 'unknown', hostname: null }
  }

  const cache = tryResolve<ContentCacheServiceLike>(params.container, 'cache')
  const cacheKey = buildLegalDocumentDomainCacheKey(hostname)

  if (cache) {
    try {
      const cached = await runWithCacheTenant(null, () => cache.get(cacheKey))
      if (cached && typeof cached === 'object' && 'found' in cached) {
        const entry = cached as CachedDomainLookup
        return entry.found
          ? { class: 'tenant', tenantId: entry.tenantId, hostname }
          : { class: 'unknown', hostname }
      }
    } catch (err) {
      logger.warn('Legal document domain cache lookup failed; classifying as unknown', { err, hostname })
      getTelemetryRuntime()?.reportError(err, { code: 'content.legal_documents.domain_cache_lookup_failed' })
      return { class: 'unknown', hostname }
    }
  }

  try {
    const fork = typeof params.em.fork === 'function' ? params.em.fork() : params.em
    const row = await fork.findOne(LegalDocumentDomain, {
      hostname,
      deletedAt: null,
    } as FilterQuery<LegalDocumentDomain>)

    const lookupResult: CachedDomainLookup = row?.tenantId
      ? { found: true, tenantId: String(row.tenantId) }
      : { found: false }

    if (cache) {
      try {
        await runWithCacheTenant(null, () =>
          cache.set(cacheKey, lookupResult, {
            ttl: LEGAL_DOCUMENTS_CACHE_TTL_MS,
            tags: [LEGAL_DOCUMENT_DOMAINS_CACHE_TAG],
          }),
        )
      } catch (err) {
        logger.warn('Failed to cache legal document domain lookup', { err, hostname })
        getTelemetryRuntime()?.reportError(err, { code: 'content.legal_documents.domain_cache_write_failed' })
      }
    }

    return lookupResult.found
      ? { class: 'tenant', tenantId: lookupResult.tenantId, hostname }
      : { class: 'unknown', hostname }
  } catch (err) {
    logger.warn('Legal document domain DB lookup failed; classifying as unknown', { err, hostname })
    getTelemetryRuntime()?.reportError(err, { code: 'content.legal_documents.domain_db_lookup_failed' })
    return { class: 'unknown', hostname }
  }
}
