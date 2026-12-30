import { randomBytes, timingSafeEqual } from 'node:crypto'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

export const AUTH_RATE_LIMIT_CLIENT_COOKIE = 'om_rl_client'
export const AUTH_RATE_LIMIT_CLIENT_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30 // 30 days

const TOKEN_VERSION = 'v2'
const LEGACY_TOKEN_VERSION = 'v1'
const ACCOUNT_ID_SEPARATOR = '_'
const MAX_ACCOUNT_IDS = 5
const CLIENT_ID_PATTERN = /^[a-f0-9]{32}$/
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/
const MAC_PATTERN = /^[a-f0-9]{64}$/

export type VerifiedRateLimitClient = { clientId: string; accountIds: string[] }

type ParsedClientToken = { client: VerifiedRateLimitClient; signedFields: string[]; mac: string }

function computeClientTokenMac(signedFields: string[], emailHash: string): string {
  return hashAuthToken(['om_rl_client', ...signedFields, emailHash].join(':'))
}

function parseClientToken(token: string): ParsedClientToken | null {
  const signedFields = token.split('.')
  const mac = signedFields.pop() ?? ''
  const [version, clientId = '', joinedAccountIds = ''] = signedFields
  const isCurrent = version === TOKEN_VERSION && signedFields.length === 3
  const isLegacy = version === LEGACY_TOKEN_VERSION && signedFields.length === 2
  if (!isCurrent && !isLegacy) return null
  const accountIds = isCurrent ? joinedAccountIds.split(ACCOUNT_ID_SEPARATOR) : []
  if (!CLIENT_ID_PATTERN.test(clientId) || !MAC_PATTERN.test(mac)) return null
  if (accountIds.length > MAX_ACCOUNT_IDS || !accountIds.every((accountId) => ACCOUNT_ID_PATTERN.test(accountId))) return null
  return { client: { clientId, accountIds }, signedFields, mac }
}

function readCookieHeaderValues(req: Request, cookieName: string): string[] {
  const rawHeader = req.headers.get('cookie')
  if (!rawHeader) return []
  const values: string[] = []
  for (const part of rawHeader.split(';')) {
    const eqIndex = part.indexOf('=')
    if (eqIndex <= 0) continue
    const name = part.slice(0, eqIndex).trim()
    if (name !== cookieName) continue
    const rawValue = part.slice(eqIndex + 1).trim()
    if (!rawValue) continue
    try {
      values.push(decodeURIComponent(rawValue))
    } catch {
      values.push(rawValue)
    }
  }
  return values
}

/**
 * Mint a server-signed returning-client token bound to the normalized email hash and to the
 * accounts that signed in from this browser. Carries no authentication authority. It partitions
 * direct-mode rate-limit buckets when RATE_LIMIT_TRUST_PROXY_DEPTH=0 so anonymous floods on
 * `global:<emailHash>` cannot lock out returning browsers (#10695), and gives the browser its own
 * per-account sign-in counter for each of these accounts (#13907, #14643).
 *
 * Pass the verified `currentClient` to keep the browser's client ID and its other accounts.
 */
export function createAuthRateLimitClientToken(
  email: string,
  accountId: string,
  currentClient: VerifiedRateLimitClient | null = null,
): string | null {
  try {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) return null
    const clientId = currentClient?.clientId ?? randomBytes(16).toString('hex')
    const otherAccountIds = (currentClient?.accountIds ?? []).filter((otherId) => otherId !== accountId)
    const accountIds = [accountId, ...otherAccountIds].slice(0, MAX_ACCOUNT_IDS)
    const signedFields = [TOKEN_VERSION, clientId, accountIds.join(ACCOUNT_ID_SEPARATOR)]
    return [...signedFields, computeClientTokenMac(signedFields, computeEmailHash(email))].join('.')
  } catch {
    return null
  }
}

/**
 * Verify the `om_rl_client` cookie against `emailHash` using a constant-time MAC check.
 * Returns the opaque 32-hex client ID and the accounts that signed in from this browser, or `null`
 * if absent, malformed, tampered, or bound to a different email address. A `v1` cookie names no
 * accounts.
 */
export function resolveVerifiedRateLimitClient(req: Request, emailHash: string): VerifiedRateLimitClient | null {
  for (const token of readCookieHeaderValues(req, AUTH_RATE_LIMIT_CLIENT_COOKIE)) {
    const parsed = parseClientToken(token)
    if (!parsed) continue
    try {
      const expectedMac = computeClientTokenMac(parsed.signedFields, emailHash)
      if (!MAC_PATTERN.test(expectedMac)) continue
      if (timingSafeEqual(Buffer.from(parsed.mac, 'hex'), Buffer.from(expectedMac, 'hex'))) return parsed.client
    } catch {
      return null
    }
  }
  return null
}
