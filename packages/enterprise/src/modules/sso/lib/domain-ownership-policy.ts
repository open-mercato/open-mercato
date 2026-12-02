const DEFAULT_CHALLENGE_TTL_HOURS = 72
const MIN_CHALLENGE_TTL_HOURS = 1
const MAX_CHALLENGE_TTL_HOURS = 720

const DEFAULT_DNS_TIMEOUT_MS = 5_000
const MIN_DNS_TIMEOUT_MS = 500
const MAX_DNS_TIMEOUT_MS = 15_000

/**
 * Deployment compatibility switch for Enterprise SSO email domain ownership enforcement.
 * Only the explicit string `true` selects pre-cutover compatibility mode.
 * Unset, empty, `false`, and any unrecognized value enforce DNS ownership verification.
 */
export function isDomainOwnershipVerificationDisabled(
  rawValue: string | undefined = process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION,
): boolean {
  return typeof rawValue === 'string' && rawValue.trim() === 'true'
}

/**
 * Default-off bridge allowing legacy same-origin browser clients to call
 * `GET /api/sso/initiate?configId=<id>` when accompanied by the verified HRD binding cookie.
 */
export function isLegacyInitiationEnabled(
  rawValue: string | undefined = process.env.OM_SSO_LEGACY_INITIATION,
): boolean {
  return typeof rawValue === 'string' && rawValue.trim() === 'true'
}

export function getDomainChallengeTtlMs(
  rawValue: string | undefined = process.env.OM_SSO_DOMAIN_CHALLENGE_TTL_HOURS,
): number {
  const parsed = Number(rawValue)
  if (!Number.isFinite(parsed) || parsed < MIN_CHALLENGE_TTL_HOURS || parsed > MAX_CHALLENGE_TTL_HOURS) {
    return DEFAULT_CHALLENGE_TTL_HOURS * 60 * 60 * 1000
  }
  return Math.floor(parsed * 60 * 60 * 1000)
}

export function getDnsLookupTimeoutMs(
  rawValue: string | undefined = process.env.OM_SSO_DNS_TIMEOUT_MS,
): number {
  const parsed = Number(rawValue)
  if (!Number.isFinite(parsed) || parsed < MIN_DNS_TIMEOUT_MS || parsed > MAX_DNS_TIMEOUT_MS) {
    return DEFAULT_DNS_TIMEOUT_MS
  }
  return Math.floor(parsed)
}
