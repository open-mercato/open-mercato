import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { isBlockedHostname, isPrivateIpAddress } from '@open-mercato/shared/lib/network'
import {
  StorageDriverError,
  scrubStorageSecrets,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  assertStaticallySafeOutboundUrl,
  parseOutboundUrl,
  resolveSafeOutboundUrl,
  safeOutboundFetch,
  type HostLookup,
  type PinnedFetch,
  type ResolveSafeOutboundUrlResult,
  type UrlSafetyReason,
} from '@open-mercato/shared/lib/url-safety'

export const ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV = 'OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS' as const

const STORAGE_SUBJECT = 'Storage endpoint'

/** Additional cloud metadata hostnames not matched solely by TLD suffixes. */
const EXTRA_BLOCKED_METADATA_HOSTS = new Set<string>([
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
  'metadata.azure.internal',
  'instance-data',
  'instance-data.ec2.internal',
])

function storageEndpointErrorFactory(_reason: UrlSafetyReason, message: string): StorageDriverError {
  return new StorageDriverError('unsafe_endpoint', scrubStorageSecrets(message))
}

function normalizeHostForCheck(hostname: string): string {
  let normalized = hostname.trim().toLowerCase()
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1)
  }
  while (normalized.endsWith('.')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

export function isAllowInternalStorageEndpointsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return parseBooleanWithDefault(env[ALLOW_INTERNAL_STORAGE_ENDPOINTS_ENV], false) === true
}

export interface AssertStaticStorageEndpointOptions {
  readonly allowInternal?: boolean
  readonly env?: Record<string, string | undefined>
}

export interface AssertSafeStorageEndpointOptions extends AssertStaticStorageEndpointOptions {
  readonly lookupHost?: HostLookup
  readonly pinAllowedPrivate?: boolean
}

export interface SafeStorageFetchOptions extends AssertSafeStorageEndpointOptions {
  readonly fetchImpl?: typeof fetch
  readonly pinnedFetchImpl?: PinnedFetch
}

function assertNotMetadataHostname(hostname: string): void {
  const normalized = normalizeHostForCheck(hostname)
  if (EXTRA_BLOCKED_METADATA_HOSTS.has(normalized) || isBlockedHostname(normalized)) {
    throw new StorageDriverError(
      'unsafe_endpoint',
      `${STORAGE_SUBJECT} host "${normalized}" is not allowed.`,
    )
  }
}

/**
 * Synchronous SSRF endpoint validation: validates protocol (`http`/`https`),
 * rejects embedded credentials, and blocks loopback, RFC1918, link-local,
 * cloud metadata (`169.254.169.254`, `fd00:ec2::254`, `metadata.goog`), and
 * IPv4-mapped IPv6 literals unless `OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true`.
 */
export function assertStaticallySafeStorageEndpoint(
  rawEndpoint: string | null | undefined,
  options: AssertStaticStorageEndpointOptions = {},
): void {
  if (!rawEndpoint) return
  const allowPrivate = options.allowInternal ?? isAllowInternalStorageEndpointsEnabled(options.env)
  const { hostname } = parseOutboundUrl(rawEndpoint, {
    errorFactory: storageEndpointErrorFactory,
    subject: STORAGE_SUBJECT,
  })
  if (!allowPrivate) {
    assertNotMetadataHostname(hostname)
    if (isPrivateIpAddress(hostname)) {
      throw new StorageDriverError(
        'unsafe_endpoint',
        `${STORAGE_SUBJECT} host "${hostname}" resolves to a private or reserved IP range.`,
      )
    }
  }
  assertStaticallySafeOutboundUrl(rawEndpoint, {
    errorFactory: storageEndpointErrorFactory,
    subject: STORAGE_SUBJECT,
    allowPrivate,
  })
}

/**
 * Asynchronous SSRF endpoint validation including DNS resolution against
 * loopback, RFC1918, link-local, cloud metadata (`169.254.169.254`,
 * `fd00:ec2::254`), and IPv4-mapped IPv6 addresses.
 */
export async function assertSafeStorageEndpoint(
  rawEndpoint: string | null | undefined,
  options: AssertSafeStorageEndpointOptions = {},
): Promise<ResolveSafeOutboundUrlResult | null> {
  if (!rawEndpoint) return null
  const allowPrivate = options.allowInternal ?? isAllowInternalStorageEndpointsEnabled(options.env)
  assertStaticallySafeStorageEndpoint(rawEndpoint, { allowInternal: allowPrivate, env: options.env })
  return resolveSafeOutboundUrl(rawEndpoint, {
    errorFactory: storageEndpointErrorFactory,
    subject: STORAGE_SUBJECT,
    allowPrivate,
    lookupHost: options.lookupHost,
    pinAllowedPrivate: options.pinAllowedPrivate,
  })
}

/**
 * Hardened fetch wrapper for Enterprise storage drivers: validates endpoint DNS
 * with connection pinning, disables automatic redirects (`redirect: 'manual'`),
 * and rejects any HTTP 3xx redirect fail-closed with `StorageDriverError('unsafe_endpoint')`.
 */
export async function safeStorageFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeStorageFetchOptions = {},
): Promise<Response> {
  const allowPrivate = options.allowInternal ?? isAllowInternalStorageEndpointsEnabled(options.env)
  assertStaticallySafeStorageEndpoint(rawUrl, { allowInternal: allowPrivate, env: options.env })

  const response = await safeOutboundFetch(
    rawUrl,
    {
      ...init,
      redirect: 'manual',
    },
    {
      errorFactory: storageEndpointErrorFactory,
      subject: STORAGE_SUBJECT,
      allowPrivate,
      lookupHost: options.lookupHost,
      pinAllowedPrivate: options.pinAllowedPrivate,
      fetchImpl: options.fetchImpl,
      pinnedFetchImpl: options.pinnedFetchImpl,
    },
  )

  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined)
    throw new StorageDriverError(
      'unsafe_endpoint',
      `Storage endpoint returned an HTTP ${response.status} redirect; redirects are forbidden.`,
    )
  }

  return response
}

export type { HostLookup, PinnedFetch, ResolveSafeOutboundUrlResult }
