import crypto from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { normalizeDomain } from './domains'

export const DOMAIN_OWNERSHIP_COMPAT_ENV = 'OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION'
export const SSO_LEGACY_INITIATION_ENV = 'OM_SSO_LEGACY_INITIATION'
export const DOMAIN_CHALLENGE_RECORD_PREFIX = '_om-sso-challenge'
export const DOMAIN_CHALLENGE_VALUE_PREFIX = 'om-sso-domain-verification='
export const DOMAIN_CHALLENGE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DNS_LOOKUP_TIMEOUT_MS = 5000
export const DNS_MAX_TXT_RECORDS = 50
export const DNS_MAX_TXT_RECORD_LENGTH = 4096

type EnvLike = Record<string, string | undefined>

/**
 * Ownership is enforced unless the operator sets the compatibility flag to exactly `true`.
 * Unset, empty, `false` and any other value keep enforcement on.
 */
export function isDomainOwnershipEnforced(env: EnvLike = process.env): boolean {
  return (env[DOMAIN_OWNERSHIP_COMPAT_ENV] ?? '').trim() !== 'true'
}

export function isLegacyInitiationEnabled(env: EnvLike = process.env): boolean {
  return parseBooleanWithDefault(env[SSO_LEGACY_INITIATION_ENV], false)
}

export function challengeRecordName(domain: string): string {
  return `${DOMAIN_CHALLENGE_RECORD_PREFIX}.${normalizeDomain(domain)}`
}

function readChallengeSecret(env: EnvLike = process.env): string {
  const secret = env.SSO_DOMAIN_VERIFICATION_SECRET || env.SSO_STATE_SECRET || env.JWT_SECRET
  if (!secret) throw new Error('[internal] SSO_DOMAIN_VERIFICATION_SECRET, SSO_STATE_SECRET or JWT_SECRET must be set')
  return secret
}

function deriveChallengeKey(env?: EnvLike): Buffer {
  return Buffer.from(crypto.hkdfSync(
    'sha256',
    readChallengeSecret(env),
    Buffer.from('open-mercato-sso-domain-proof-v1'),
    Buffer.from('sso-domain-challenge'),
    32,
  ))
}

export type DomainChallengeBinding = {
  proofId: string
  ssoConfigId: string
  tenantId: string | null
  organizationId: string
  domain: string
  challengeIssuedAt: Date
}

/**
 * The public TXT value is re-derived from the proof identity, scope and challenge version
 * instead of being stored. Rotating the challenge (new `challengeIssuedAt`) invalidates
 * every earlier value, and a value published for another configuration never matches.
 */
export function deriveChallengeValue(binding: DomainChallengeBinding, env?: EnvLike): string {
  const material = [
    binding.proofId,
    binding.ssoConfigId,
    binding.tenantId ?? '',
    binding.organizationId,
    normalizeDomain(binding.domain),
    String(binding.challengeIssuedAt.getTime()),
  ].join('\n')
  const digest = crypto.createHmac('sha256', deriveChallengeKey(env)).update(material).digest('base64url')
  return `${DOMAIN_CHALLENGE_VALUE_PREFIX}${digest}`
}

export function txtRecordsContain(records: readonly (readonly string[])[], expected: string): boolean {
  const expectedBuffer = Buffer.from(expected)
  return records.slice(0, DNS_MAX_TXT_RECORDS).some((chunks) => {
    const joined = chunks.join('')
    if (joined.length > DNS_MAX_TXT_RECORD_LENGTH) return false
    const candidate = Buffer.from(joined.trim())
    return candidate.length === expectedBuffer.length && crypto.timingSafeEqual(candidate, expectedBuffer)
  })
}

export type DnsTxtResolver = {
  resolveTxt: (name: string) => Promise<string[][]>
}

export type DnsTxtLookupResult =
  | { status: 'found'; records: string[][] }
  | { status: 'not_found' }
  | { status: 'unavailable' }

const NOT_FOUND_CODES = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN'])

export function createDefaultDnsTxtResolver(timeoutMs = DNS_LOOKUP_TIMEOUT_MS): DnsTxtResolver {
  return {
    async resolveTxt(name: string) {
      const resolver = new Resolver({ timeout: timeoutMs, tries: 2 })
      return resolver.resolveTxt(name)
    },
  }
}

export async function lookupTxtRecords(
  resolver: DnsTxtResolver,
  name: string,
  timeoutMs = DNS_LOOKUP_TIMEOUT_MS,
): Promise<DnsTxtLookupResult> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  try {
    const outcome = await Promise.race([resolver.resolveTxt(name), timeout])
    if (outcome === 'timeout') return { status: 'unavailable' }
    return { status: 'found', records: outcome.slice(0, DNS_MAX_TXT_RECORDS) }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (typeof code === 'string' && NOT_FOUND_CODES.has(code)) return { status: 'not_found' }
    return { status: 'unavailable' }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
