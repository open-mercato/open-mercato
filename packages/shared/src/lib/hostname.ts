import { secretEqual } from './auth/secretCompare'

const MAX_HOSTNAME_LENGTH = 253
const HOSTNAME_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

export class HostnameNormalizationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostnameNormalizationError'
  }
}

export function normalizeHostname(input: string): string {
  if (typeof input !== 'string') {
    throw new HostnameNormalizationError('Hostname must be a string')
  }

  let host = input.trim().toLowerCase()
  if (!host) throw new HostnameNormalizationError('Hostname is empty')

  host = host.replace(/^https?:\/\//, '')
  const authorityEnd = host.search(/[/?#]/)
  if (authorityEnd !== -1) host = host.slice(0, authorityEnd)

  const portStart = host.lastIndexOf(':')
  if (portStart !== -1 && /^\d+$/.test(host.slice(portStart + 1))) {
    host = host.slice(0, portStart)
  }

  if (host.endsWith('.')) host = host.slice(0, -1)

  if (!host) throw new HostnameNormalizationError('Hostname is empty after stripping')

  // Convert IDN (Unicode) to Punycode (ASCII) via the URL constructor — this
  // matches what browsers and Let's Encrypt use, without depending on the
  // deprecated `node:punycode` module or pulling in `tr46`.
  try {
    const url = new URL(`https://${host}`)
    host = url.hostname
  } catch {
    throw new HostnameNormalizationError(`Hostname is not a valid host: ${input}`)
  }

  if (!host || host.length > MAX_HOSTNAME_LENGTH) {
    throw new HostnameNormalizationError(
      `Hostname must be between 1 and ${MAX_HOSTNAME_LENGTH} characters after normalization`,
    )
  }

  const labels = host.split('.')
  if (labels.length < 2) {
    throw new HostnameNormalizationError('Hostname must have at least two labels (e.g. "example.com")')
  }
  for (const label of labels) {
    if (!HOSTNAME_LABEL.test(label)) {
      throw new HostnameNormalizationError(`Invalid DNS label: "${label}"`)
    }
  }
  // Reject IP-address literals (e.g. "127.0.0.1"): a custom domain must be a
  // registered DNS name, and a TLD is never all-numeric. This also keeps
  // loopback/test hosts (127.0.0.1) from being mistaken for a tenant's
  // branded domain by the routing layer.
  if (/^\d+$/.test(labels[labels.length - 1])) {
    throw new HostnameNormalizationError(`Hostname looks like an IP address, not a DNS name: ${input}`)
  }

  return host
}

export function tryNormalizeHostname(input: string): string | null {
  try {
    return normalizeHostname(input)
  } catch {
    return null
  }
}

/**
 * Parse the `PLATFORM_DOMAINS` env into a normalized list of platform hostnames.
 *
 * Platform hosts are the deployment's own domains (admin app, marketing site,
 * loopback). Both custom-domain routing and public legal-document host
 * classification share this single view of which hosts are platform-owned.
 */
export function platformDomains(): string[] {
  return (process.env.PLATFORM_DOMAINS ?? 'localhost,openmercato.com')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

export type HeaderGetter = {
  get(name: string): string | null
}

/**
 * Test-only host override header reader (`X-Force-Host`), honored only when
 * `NODE_ENV === 'test'` AND `X-Force-Host-Secret` matches `FORCE_HOST_SECRET`.
 */
export function readForcedHost(headers: HeaderGetter): string | null {
  if (process.env.NODE_ENV !== 'test') return null
  const expected = process.env.FORCE_HOST_SECRET
  if (!expected) return null
  if (!secretEqual(headers.get('x-force-host-secret'), expected)) return null
  const host = headers.get('x-force-host')
  return host && host.length > 0 ? host : null
}
