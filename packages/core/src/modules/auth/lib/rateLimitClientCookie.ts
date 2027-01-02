import { randomBytes, timingSafeEqual } from 'node:crypto'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { hashAuthToken, hashAuthTokenLegacyCandidates } from '@open-mercato/core/modules/auth/lib/tokenHash'

export const AUTH_RATE_LIMIT_CLIENT_COOKIE = 'om_rl_client'
export const AUTH_RATE_LIMIT_CLIENT_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30 // 30 days

const TOKEN_VERSION = 'v1'
const CLIENT_ID_PATTERN = /^[a-f0-9]{32}$/
const MAC_PATTERN = /^[a-f0-9]{64}$/

function computeClientTokenMac(clientId: string, emailHash: string): string {
  return hashAuthToken(`om_rl_client:${TOKEN_VERSION}:${clientId}:${emailHash}`)
}

function computeClientTokenMacCandidates(clientId: string, emailHash: string): string[] {
  const payload = `om_rl_client:${TOKEN_VERSION}:${clientId}:${emailHash}`
  const primary = hashAuthToken(payload)
  const legacy = hashAuthTokenLegacyCandidates(payload)
  return legacy.length === 0 ? [primary] : [primary, ...legacy]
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
 * Mint a server-signed returning-client token bound to the normalized email hash.
 * Carries no authentication authority; used only to partition direct-mode rate-limit
 * buckets when RATE_LIMIT_TRUST_PROXY_DEPTH=0 so anonymous floods on `global:<emailHash>`
 * cannot lock out returning browsers (#10695).
 */
export function createAuthRateLimitClientToken(email: string): string | null {
  try {
    const emailHash = computeEmailHash(email)
    const clientId = randomBytes(16).toString('hex')
    const mac = computeClientTokenMac(clientId, emailHash)
    return `${TOKEN_VERSION}.${clientId}.${mac}`
  } catch {
    return null
  }
}

/**
 * Verify the `om_rl_client` cookie against `emailHash` using a constant-time MAC check.
 * Returns the opaque 32-hex clientId when valid, or `null` if absent, malformed,
 * tampered, or bound to a different email address.
 */
export function resolveVerifiedRateLimitClientId(req: Request, emailHash: string): string | null {
  const candidates = readCookieHeaderValues(req, AUTH_RATE_LIMIT_CLIENT_COOKIE)
  if (candidates.length === 0) return null
  for (const token of candidates) {
    const parts = token.split('.')
    if (parts.length !== 3) continue
    const [version, clientId, providedMac] = parts
    if (
      version !== TOKEN_VERSION ||
      !CLIENT_ID_PATTERN.test(clientId) ||
      !MAC_PATTERN.test(providedMac)
    ) {
      continue
    }
    try {
      const providedBuf = Buffer.from(providedMac, 'hex')
      for (const expectedMac of computeClientTokenMacCandidates(clientId, emailHash)) {
        if (!MAC_PATTERN.test(expectedMac)) continue
        const expectedBuf = Buffer.from(expectedMac, 'hex')
        if (providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf)) {
          return clientId
        }
      }
    } catch {
      return null
    }
  }
  return null
}
