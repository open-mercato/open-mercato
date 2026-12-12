import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { runWithCacheTenant } from '@open-mercato/cache'

export const LEGAL_DOCUMENTS_CACHE_TTL_MS = 60_000
export const LEGAL_DOCUMENTS_CACHE_TAG = 'content:legal-documents'
export const LEGAL_DOCUMENT_DOMAINS_CACHE_TAG = 'content:legal-document-domains'
export const LEGAL_DOCUMENTS_DEFAULT_TENANT_CACHE_KEY = 'content:legal-documents:default-tenant'

export type ContentCacheServiceLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown, options?: { ttl?: number; tags?: string[] }): Promise<void>
  delete?(key: string): Promise<void>
  deleteByTags?(tags: string[]): Promise<number | void>
}

export function buildLegalDocumentCacheKey(tenantId: string | null, kind: string): string {
  return `content:legal-documents:${tenantId ?? 'instance'}:${kind}`
}

export function buildLegalDocumentDomainCacheKey(hostname: string): string {
  return `content:legal-document-domains:${hostname}`
}

export function buildLegalDocumentCacheTags(tenantId: string | null): string[] {
  return tenantId
    ? [LEGAL_DOCUMENTS_CACHE_TAG, `tenant:${tenantId}`]
    : [LEGAL_DOCUMENTS_CACHE_TAG]
}

export async function invalidateLegalDocumentCache(
  cache: ContentCacheServiceLike | null | undefined,
  tenantId: string | null,
  kind?: string | null,
): Promise<void> {
  if (!cache) return
  try {
    await runWithCacheTenant(tenantId, async () => {
      if (kind && typeof cache.delete === 'function') {
        await cache.delete(buildLegalDocumentCacheKey(tenantId, kind))
      }
      if (typeof cache.deleteByTags === 'function') {
        await cache.deleteByTags(buildLegalDocumentCacheTags(tenantId))
      }
    })
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'content.legal_documents.document_cache_invalidation_failed' })
  }
}

export async function invalidateLegalDocumentDomainCache(
  cache: ContentCacheServiceLike | null | undefined,
  hostname?: string | null,
): Promise<void> {
  if (!cache) return
  try {
    await runWithCacheTenant(null, async () => {
      if (hostname && typeof cache.delete === 'function') {
        await cache.delete(buildLegalDocumentDomainCacheKey(hostname))
      }
      if (typeof cache.deleteByTags === 'function') {
        await cache.deleteByTags([LEGAL_DOCUMENT_DOMAINS_CACHE_TAG])
      }
    })
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'content.legal_documents.domain_cache_invalidation_failed' })
  }
}

export async function invalidateDefaultTenantCache(
  cache: ContentCacheServiceLike | null | undefined,
): Promise<void> {
  if (!cache) return
  try {
    await runWithCacheTenant(null, async () => {
      if (typeof cache.delete === 'function') {
        await cache.delete(LEGAL_DOCUMENTS_DEFAULT_TENANT_CACHE_KEY)
      }
      if (typeof cache.deleteByTags === 'function') {
        await cache.deleteByTags([LEGAL_DOCUMENTS_CACHE_TAG])
      }
    })
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { code: 'content.legal_documents.default_tenant_cache_invalidation_failed' })
  }
}
