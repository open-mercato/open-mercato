import { NextResponse } from 'next/server.js'
import { z } from 'zod'
import type { RateLimitConfig } from './types'
import type { RateLimiterService } from './service'

export const RATE_LIMIT_ERROR_KEY = 'api.errors.rateLimit'
export const RATE_LIMIT_ERROR_FALLBACK = 'Too many requests. Please try again later.'
export const RATE_LIMIT_FALLBACK_KEY = 'global'
export const RATE_LIMIT_UNAVAILABLE_KEY = 'api.errors.rateLimitUnavailable'
export const RATE_LIMIT_UNAVAILABLE_FALLBACK = 'Service temporarily unavailable. Please try again later.'

export const rateLimitErrorSchema = z.object({
  error: z.string().describe('Rate limit exceeded message'),
})

export type CheckRateLimitOptions = {
  /**
   * Reject with 503 when the limiter could not reach its backing store, instead of
   * letting the request through uncounted. Use on state-mutating endpoints, where an
   * unenforced limit is worse than a rejected request.
   */
  failClosed?: boolean
  /** Body message for the 503 emitted by `failClosed`. */
  unavailableMessage?: string
}

/**
 * Check rate limit for a request. Returns a 429 NextResponse if rate limited, or null if allowed.
 * Rate limit headers (X-RateLimit-*, Retry-After) are only included on 429 responses.
 *
 * With `options.failClosed`, a degraded limiter (backing store unreachable) yields a 503
 * instead of an allowed request. Without it the call behaves exactly as before and fails open.
 */
export async function checkRateLimit(
  rateLimiterService: RateLimiterService,
  config: RateLimitConfig,
  key: string,
  errorMessage: string,
  options: CheckRateLimitOptions = {},
): Promise<NextResponse | null> {
  const result = await rateLimiterService.consume(key, config)

  if (result.degraded && options.failClosed) {
    return NextResponse.json(
      { error: options.unavailableMessage ?? RATE_LIMIT_UNAVAILABLE_FALLBACK },
      { status: 503 },
    )
  }

  if (!result.allowed) {
    const retryAfterSec = Math.ceil(result.msBeforeNext / 1000)
    return NextResponse.json(
      { error: errorMessage },
      {
        status: 429,
        headers: {
          'Retry-After': String(retryAfterSec),
          'X-RateLimit-Limit': String(config.points),
          'X-RateLimit-Remaining': String(result.remainingPoints),
          'X-RateLimit-Reset': String(retryAfterSec),
        },
      },
    )
  }

  return null
}

/**
<<<<<<< HEAD
 * Extract client IP from a request, respecting reverse proxy trust depth.
 *
 * @param trustProxyDepth Number of trusted reverse proxies between the client and the app.
 *   - 0 (default): Do not trust proxy-provided IP headers; return null.
 *   - 1: One trusted proxy (e.g. nginx) — the last entry in X-Forwarded-For is the client IP;
 *     X-Real-IP is accepted only as a single-proxy fallback when X-Forwarded-For is absent.
 *   - N: N trusted proxies — the Nth-from-last entry is the client IP. If the
 *     forwarded chain is shorter than N, return null rather than trusting an
 *     attacker-controlled entry.
 *
 * With depth=0, X-Forwarded-For and X-Real-IP are ignored entirely to prevent spoofing.
=======
 * Check rate limit for a request. Returns a 429 NextResponse if rate limited, or null if allowed.
 * Rate limit headers (X-RateLimit-*, Retry-After) are only included on 429 responses.
 *
 * With `options.failClosed`, a degraded limiter (backing store unreachable) yields a 503
 * instead of an allowed request. Without it the call behaves exactly as before and fails open.
 */
export async function checkRateLimit(
  rateLimiterService: RateLimiterService,
  config: RateLimitConfig,
  key: string,
  errorMessage: string,
  options: CheckRateLimitOptions = {},
): Promise<NextResponse | null> {
  return checkRateLimitInternal(rateLimiterService, config, key, errorMessage, options)
}

const IPV4_OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/
const IPV6_HEXTET_PATTERN = /^[0-9a-fA-F]{1,4}$/

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const parts = value.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!IPV4_OCTET_PATTERN.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    octets.push(num)
  }
  return [octets[0], octets[1], octets[2], octets[3]]
}

function parseIpv6Groups(value: string): number[] | null {
  if (!value.includes(':')) return null
  const doubleColonParts = value.split('::')
  if (doubleColonParts.length > 2) return null

  const parseSegmentList = (segment: string, allowTrailingIpv4: boolean): number[] | null => {
    if (!segment) return []
    const tokens = segment.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]
      if (allowTrailingIpv4 && i === tokens.length - 1 && token.includes('.')) {
        const octets = parseIpv4Octets(token)
        if (!octets) return null
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!IPV6_HEXTET_PATTERN.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0], true)
    return groups && groups.length === 8 ? groups : null
  }

  const left = parseSegmentList(doubleColonParts[0], false)
  const right = parseSegmentList(doubleColonParts[1], true)
  if (!left || !right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function formatCanonicalIpv6(groups: readonly number[]): string {
  // RFC 5952: compress the longest run of >= 2 consecutive zero groups (leftmost wins ties).
  let bestStart = -1
  let bestLen = 0
  let curStart = -1
  let curLen = 0
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i
      curLen += 1
      if (curLen > bestLen) {
        bestStart = curStart
        bestLen = curLen
      }
    } else {
      curStart = -1
      curLen = 0
    }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(':')
  }
  const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':')
  const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':')
  return `${left}::${right}`
}

/**
 * Normalize a client IP address for rate-limit bucketing:
 * - Strips optional brackets/ports (e.g. `[2001:db8::1]:443`, `203.0.113.1:54321`) and IPv6 zone IDs (`%eth0`).
 * - Converts IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`, `::ffff:xxxx:xxxx`) to canonical IPv4 (`a.b.c.d`).
 * - Groups all other IPv6 addresses by their `/64` network prefix (interface identifier bits zeroed,
 *   formatted in canonical RFC 5952 IPv6 notation such as `2001:db8:1:2::`, which remains a valid IPv6
 *   literal for callers validating with `net.isIP()`).
 * - Non-IP strings are returned trimmed as-is.
>>>>>>> 5c10918d63 (fix(auth): group IPv6 /64 prefixes and add per-account and recipient rate limits (#13907) (#14226))
 */
export function normalizeRateLimitIp(rawIp: string): string {
  const trimmed = rawIp.trim()
  if (!trimmed) return ''

  let candidate = trimmed
  if (candidate.startsWith('[')) {
    const closing = candidate.indexOf(']')
    if (closing > 1) {
      const rest = candidate.slice(closing + 1)
      if (rest === '' || (/^:\d+$/.test(rest) && Number(rest.slice(1)) <= 65535)) {
        candidate = candidate.slice(1, closing)
      }
    }
  } else {
    const colonCount = candidate.split(':').length - 1
    if (colonCount === 1) {
      const colonIdx = candidate.indexOf(':')
      const host = candidate.slice(0, colonIdx)
      const port = candidate.slice(colonIdx + 1)
      if (/^\d+$/.test(port) && Number(port) <= 65535 && parseIpv4Octets(host)) {
        candidate = host
      }
    }
  }

  if (candidate.includes(':')) {
    const zoneIdx = candidate.indexOf('%')
    if (zoneIdx > 0) candidate = candidate.slice(0, zoneIdx)
  }

  const ipv4 = parseIpv4Octets(candidate)
  if (ipv4) {
    return ipv4.join('.')
  }

  const ipv6 = parseIpv6Groups(candidate)
  if (ipv6) {
    // IPv4-mapped IPv6 (::ffff:0:0/96) -> dotted-quad IPv4
    if (
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0xffff
    ) {
      return `${ipv6[6] >> 8}.${ipv6[6] & 0xff}.${ipv6[7] >> 8}.${ipv6[7] & 0xff}`
    }
    // Group IPv6 clients by /64 network prefix (zero out the lower 64 interface-identifier bits)
    return formatCanonicalIpv6([ipv6[0], ipv6[1], ipv6[2], ipv6[3], 0, 0, 0, 0])
  }

  return trimmed
}

/**
 * Extract the unnormalized client IP from a request, respecting reverse proxy trust depth.
 *
 * Use this helper when storing full host addresses for legal consent, audit logs,
 * session metadata, or CAPTCHA remote-IP verification. Rate-limiting callers should
 * use `getClientIp()` instead so IPv6 clients are grouped by `/64`.
 */
export function getRawClientIp(req: Request, trustProxyDepth: number = 0): string | null {
  const forwarded = req.headers.get('x-forwarded-for')
  if (!Number.isInteger(trustProxyDepth) || trustProxyDepth <= 0) {
    return null
  }

  if (forwarded) {
    const ips = forwarded.split(',').map((ip) => ip.trim())
    const clientIndex = ips.length - trustProxyDepth
    return clientIndex >= 0 ? ips[clientIndex] || null : null
  }
  return trustProxyDepth === 1 ? req.headers.get('x-real-ip')?.trim() || null : null
}

/**
 * Extract client IP from a request for rate limiting, respecting reverse proxy trust depth.
 *
 * IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) are converted to IPv4 and all other IPv6
 * addresses are grouped by their `/64` network prefix so clients cannot bypass rate limits
 * by rotating host addresses within a single `/64` allocation. Callers that need the full
 * host IP (e.g., consent/audit storage) should call `getRawClientIp()`.
 *
 * @param trustProxyDepth Number of trusted reverse proxies between the client and the app.
 *   - 0 (default): Do not trust proxy-provided IP headers; return null.
 *   - 1: One trusted proxy (e.g. nginx) — the last entry in X-Forwarded-For is the client IP;
 *     X-Real-IP is accepted only as a single-proxy fallback when X-Forwarded-For is absent.
 *   - N: N trusted proxies — the Nth-from-last entry is the client IP. If the
 *     forwarded chain is shorter than N, return null rather than trusting an
 *     attacker-controlled entry.
 *
 * With depth=0, X-Forwarded-For and X-Real-IP are ignored entirely to prevent spoofing.
 */
export function getClientIp(req: Request, trustProxyDepth: number = 0): string | null {
  const raw = getRawClientIp(req, trustProxyDepth)
  if (!raw) return null
  const normalized = normalizeRateLimitIp(raw)
  return normalized || null
}
