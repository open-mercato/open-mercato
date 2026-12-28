import { createHash } from 'node:crypto'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  FulltextProviderError,
  type FullTextSearchDocument,
} from '@open-mercato/shared/lib/search/fulltext-provider'
import type { FulltextProviderRegistration } from '@open-mercato/search/fulltext/provider'

export function requireEnterpriseSearch(env: NodeJS.ProcessEnv = process.env): void {
  if (!parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)
    || !parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS, false)) {
    throw new FulltextProviderError('enterprise_required', { retryable: false })
  }
}

export function defineEnterpriseFulltextRegistration(
  registration: FulltextProviderRegistration,
): FulltextProviderRegistration {
  return {
    packageMetadata: registration.packageMetadata,
    load: () => {
      requireEnterpriseSearch()
      return registration.load()
    },
    settings: (env) => {
      requireEnterpriseSearch(env)
      return registration.settings(env)
    },
  }
}

export function resolveOrganizationScope(
  organizationId?: string | null,
  organizationIds?: readonly string[] | null,
): { empty: boolean; organizationIds?: string[] } {
  const selected = organizationId?.trim() || null
  const allowed = organizationIds == null
    ? null
    : [...new Set(organizationIds.map((value) => value.trim()).filter(Boolean))]
  if (selected && allowed !== null) {
    return allowed.includes(selected)
      ? { empty: false, organizationIds: [selected] }
      : { empty: true, organizationIds: [] }
  }
  if (selected) {
    return { empty: false, organizationIds: [selected] }
  }
  if (allowed !== null) {
    return allowed.length > 0
      ? { empty: false, organizationIds: allowed }
      : { empty: true, organizationIds: [] }
  }
  return { empty: false, organizationIds: undefined }
}

const AUTH_ERROR_NAMES = new Set([
  'CredentialsProviderError',
  'CredentialUnavailableError',
  'AuthenticationError',
  'AuthenticationRequiredError',
  'AggregateAuthenticationError',
])

export function scrubSearchProviderError(error: unknown): FulltextProviderError {
  if (error instanceof FulltextProviderError) {
    return new FulltextProviderError(error.code, { retryable: error.retryable })
  }
  const name = typeof error === 'object' && error ? Reflect.get(error, 'name') : undefined
  if (typeof name === 'string' && AUTH_ERROR_NAMES.has(name)) {
    return new FulltextProviderError('auth_failed', { retryable: false })
  }
  const status = typeof error === 'object' && error ? Reflect.get(error, 'statusCode') : undefined
  if (status === 401 || status === 403) return new FulltextProviderError('auth_failed', { retryable: false })
  if (status === 408 || status === 504) return new FulltextProviderError('timeout', { retryable: true })
  return new FulltextProviderError('unavailable', { retryable: true })
}

export function sanitizeIndexSegment(value: string): string {
  const digest = createHash('sha256').update(value).digest('hex').slice(0, 20)
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32)
  return [slug, digest].filter(Boolean).join('-')
}

export function encodeAzureKey(recordId: string, tenantId?: string): string {
  return `k-${Buffer.from(tenantId === undefined ? recordId : `${tenantId}:${recordId}`).toString('base64url')}`
}

export function encodeRfc1034DocumentId(recordId: string, tenantId?: string): string {
  const digest = createHash('sha256').update(JSON.stringify([tenantId, recordId])).digest('hex').slice(0, 24)
  const slug = recordId.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 100).replace(/^-|-$/g, '')
  return slug ? `d-${digest}-${slug}` : `d-${digest}`
}

export function projectSearchDocument(doc: FullTextSearchDocument, options?: { maxTextBytes?: number }) {
  const maxBytes = options?.maxTextBytes ?? 8192
  const values = JSON.stringify(Object.values(doc.fields))
  const searchText = Buffer.from(values).subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '')
  return {
    recordId: doc.recordId,
    entityId: doc.entityId,
    tenantId: doc.tenantId,
    organizationId: doc.organizationId ?? null,
    searchText,
    fields: doc.fields,
    presenter: doc.presenter,
    url: doc.url,
    links: doc.links,
    indexedAt: new Date().toISOString(),
  }
}
