import crypto from 'node:crypto'
import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  readPublicRequestBytes,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  enforceIpRateLimit,
  RATE_LIMIT_FALLBACK_KEY,
  rateLimitErrorSchema,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { NextResponse } from 'next/server'
import {
  buildClearSessionCookieOptions,
  buildSessionCookieOptions,
  getStaffAuthCookieName,
  getStaffSessionCookieName,
} from '@open-mercato/shared/lib/auth/cookies'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { toAbsoluteUrl } from '@open-mercato/shared/lib/url'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { SsoLoginMfaAdmissionPort, SsoService } from '../../../services/ssoService'
import { emitSsoEvent } from '../../../events'
import { sanitizeReturnUrl } from '../../../lib/return-url'
import { resolveSsoCallbackErrorCode } from '../../../lib/errors'
import { decryptStateCookie } from '../../../lib/state-cookie'
import type { SsoFlowState } from '../../../lib/types'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sso').child({ component: 'callback' })

export const MAX_OIDC_CALLBACK_FORM_BYTES = 16 * 1024
export const MAX_SSO_STATE_COOKIE_LENGTH = 8 * 1024
const MIN_SSO_STATE_COOKIE_LENGTH = 38 // base64url(12-byte IV + 16-byte GCM auth tag)

const SSO_OIDC_CALLBACK_RATE_LIMIT_DEFAULTS = {
  points: 60,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'sso-oidc-callback',
} as const

const FORBIDDEN_FORM_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true })
const utf8Encoder = new TextEncoder()

export const metadata = {
  GET: { requireAuth: false },
  POST: { requireAuth: false },
}

function getSsoOidcCallbackRateLimitConfig() {
  return readEndpointRateLimitConfig('SSO_OIDC_CALLBACK', SSO_OIDC_CALLBACK_RATE_LIMIT_DEFAULTS)
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10
  return -1
}

function decodeFormComponent(raw: string): string {
  if (!raw.includes('+') && !raw.includes('%')) return raw
  const withSpaces = raw.includes('+') ? raw.replaceAll('+', ' ') : raw
  if (!withSpaces.includes('%')) return withSpaces
  try {
    return decodeURIComponent(withSpaces)
  } catch {
    const bytes: number[] = []
    let literalStart = 0
    const flushLiteral = (end: number) => {
      if (end <= literalStart) return
      const encoded = utf8Encoder.encode(withSpaces.slice(literalStart, end))
      for (let j = 0; j < encoded.length; j += 1) bytes.push(encoded[j])
    }
    for (let i = 0; i < withSpaces.length; i += 1) {
      if (withSpaces.charCodeAt(i) === 0x25 && i + 2 < withSpaces.length) {
        const hi = hexNibble(withSpaces.charCodeAt(i + 1))
        const lo = hexNibble(withSpaces.charCodeAt(i + 2))
        if (hi !== -1 && lo !== -1) {
          flushLiteral(i)
          bytes.push((hi << 4) | lo)
          i += 2
          literalStart = i + 1
        }
      }
    }
    flushLiteral(withSpaces.length)
    return utf8Decoder.decode(Uint8Array.from(bytes))
  }
}

/**
 * Strictly O(N) `application/x-www-form-urlencoded` parser.
 *
 * Node's built-in `Response.prototype.formData()` and `URLSearchParams` exhibit O(N^2)
 * CPU growth on crafted payloads with many `&`-separated fields lacking `=`.
 * Tracking `nextEq` monotonically guarantees each character is scanned at most once.
 */
export function parseUrlEncodedFormParams(
  raw: string,
  target: Record<string, string> = {},
): Record<string, string> {
  if (!raw) return target
  const length = raw.length
  let start = 0
  let nextEq = raw.indexOf('=')
  while (start <= length) {
    let end = raw.indexOf('&', start)
    if (end === -1) end = length
    if (end > start) {
      if (nextEq !== -1 && nextEq < start) {
        nextEq = raw.indexOf('=', start)
      }
      const hasEq = nextEq !== -1 && nextEq < end
      const rawKey = raw.slice(start, hasEq ? nextEq : end)
      const key = decodeFormComponent(rawKey)
      if (!FORBIDDEN_FORM_KEYS.has(key)) {
        const rawValue = hasEq ? raw.slice(nextEq + 1, end) : ''
        target[key] = decodeFormComponent(rawValue)
      }
    }
    if (end === length) break
    start = end + 1
  }
  return target
}

function parseCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get('cookie')
  if (!cookie) return null
  const length = cookie.length
  let start = 0
  let nextEq = cookie.indexOf('=')
  while (start <= length) {
    let end = cookie.indexOf(';', start)
    if (end === -1) end = length
    if (end > start) {
      if (nextEq !== -1 && nextEq < start) {
        nextEq = cookie.indexOf('=', start)
      }
      if (nextEq !== -1 && nextEq < end && cookie.slice(start, nextEq).trim() === name) {
        const rawValue = cookie.slice(nextEq + 1, end).trim()
        if (!rawValue) return null
        try {
          return decodeURIComponent(rawValue)
        } catch {
          return null
        }
      }
    }
    if (end === length) break
    start = end + 1
  }
  return null
}

function resolveVerifiedFlowState(stateCookie: string | null): SsoFlowState | null {
  if (!stateCookie) return null
  if (stateCookie.length < MIN_SSO_STATE_COOKIE_LENGTH || stateCookie.length > MAX_SSO_STATE_COOKIE_LENGTH) {
    return null
  }
  const flowState = decryptStateCookie(stateCookie)
  if (!flowState || typeof flowState.state !== 'string' || !flowState.state) {
    return null
  }
  return flowState
}

/**
 * Derive an isolated rate-limit bucket key for OIDC callbacks:
 * - Server-validated, unexpired `sso_state` cookies are isolated from unverified/anonymous traffic:
 *   - With a trusted reverse proxy (`clientIp !== null`), keyed per verified client IP (`verified:<ip>`).
 *   - Without a trusted reverse proxy (`RATE_LIMIT_TRUST_PROXY_DEPTH=0`, `clientIp === null`),
 *     keyed by a SHA-256 digest of the server-issued `flowState.state` (`flow:<sha256>`),
 *     so neither anonymous floods nor other flows can exhaust a legitimate SSO callback's quota.
 * - Missing, malformed, oversized, forged, or expired `sso_state` cookies share only the separate
 *   `unverified:<ip|global>` bucket.
 */
export function resolveOidcCallbackRateLimitKey(
  flowState: Pick<SsoFlowState, 'state'> | null,
  clientIp: string | null,
): string {
  if (flowState?.state) {
    if (clientIp) return `verified:${clientIp}`
    const flowHash = crypto.createHash('sha256').update(flowState.state).digest('hex')
    return `flow:${flowHash}`
  }
  return `unverified:${clientIp ?? RATE_LIMIT_FALLBACK_KEY}`
}

async function handleCallback(req: Request): Promise<NextResponse> {
  const stateCookie = parseCookie(req, 'sso_state')
  const verifiedFlowState = resolveVerifiedFlowState(stateCookie)

  const rateLimitResponse = await enforceIpRateLimit(req, getSsoOidcCallbackRateLimitConfig(), {
    key: (clientIp) => resolveOidcCallbackRateLimitKey(verifiedFlowState, clientIp),
    telemetryModule: 'sso',
    telemetryCode: 'sso.oidc_callback_rate_limit_failed',
  })
  if (rateLimitResponse) return rateLimitResponse

  try {
    if (!stateCookie) {
      return NextResponse.redirect(toAbsoluteUrl(req, '/login?error=sso_state_missing'))
    }

    const url = new URL(req.url)
    const callbackParams: Record<string, string> = {}
    if (url.search.length > 1) {
      parseUrlEncodedFormParams(url.search.slice(1), callbackParams)
    }

    if (req.method === 'POST') {
      const contentType = req.headers.get('content-type') || ''
      const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()
      if (mediaType === 'application/x-www-form-urlencoded') {
        const bodyBytes = await readPublicRequestBytes(req, MAX_OIDC_CALLBACK_FORM_BYTES)
        parseUrlEncodedFormParams(utf8Decoder.decode(bodyBytes), callbackParams)
      }
    }

    if (callbackParams.error) {
      void emitSsoEvent('sso.login.failed', {
        reason: callbackParams.error,
      }).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))
      return NextResponse.redirect(toAbsoluteUrl(req, '/login?error=sso_idp_error'))
    }

    if (!callbackParams.code || !callbackParams.state) {
      return NextResponse.redirect(toAbsoluteUrl(req, '/login?error=sso_missing_params'))
    }

    const redirectUri = toAbsoluteUrl(req, '/api/sso/callback/oidc')
    const container = await createRequestContainer()
    const ssoService = container.resolve<SsoService>('ssoService')

    const mfaAdmission = tryResolve<SsoLoginMfaAdmissionPort>(container, 'loginMfaAdmissionService') ?? null

    const result = await ssoService.handleOidcCallback(callbackParams, stateCookie, redirectUri, { mfaAdmission })

    if (result.mfaChallenge) {
      const challengeUrl = `/login?mfa=sso&challengeId=${encodeURIComponent(result.mfaChallenge.challengeId)}`
      const pending = NextResponse.redirect(toAbsoluteUrl(req, challengeUrl))
      const ssoSecureFallback = process.env.NODE_ENV !== 'development'
      pending.cookies.set(
        getStaffAuthCookieName(),
        result.token,
        buildSessionCookieOptions({ secure: ssoSecureFallback, maxAge: 10 * 60 }),
      )
      pending.cookies.set(
        getStaffSessionCookieName(),
        '',
        buildClearSessionCookieOptions({ secure: ssoSecureFallback }),
      )
      pending.cookies.set('sso_state', '', { path: '/', maxAge: 0 })
      return pending
    }

    const res = NextResponse.redirect(toAbsoluteUrl(req, sanitizeReturnUrl(result.redirectUrl)))
    const ssoSecureFallback = process.env.NODE_ENV !== 'development'

    res.cookies.set(
      getStaffAuthCookieName(),
      result.token,
      buildSessionCookieOptions({ secure: ssoSecureFallback, maxAge: 60 * 60 * 8 }),
    )

    res.cookies.set(
      getStaffSessionCookieName(),
      result.sessionToken,
      buildSessionCookieOptions({ secure: ssoSecureFallback, expires: result.sessionExpiresAt }),
    )

    res.cookies.set('om_selected_org', '', { path: '/', maxAge: 0 })
    res.cookies.set('om_selected_tenant', '', { path: '/', maxAge: 0 })
    res.cookies.set('sso_state', '', { path: '/', maxAge: 0 })

    return res
  } catch (err) {
    if (err instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ error: 'payload_too_large' }, { status: 413 })
    logger.error('SSO callback error', { err })
    void emitSsoEvent('sso.login.failed', {
      reason: err instanceof Error ? err.message : 'callback_failed',
    }).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))
    const errorCode = resolveSsoCallbackErrorCode(err)
    return NextResponse.redirect(toAbsoluteUrl(req, `/login?error=${errorCode}`))
  }
}

export async function GET(req: Request) {
  return handleCallback(req)
}

export async function POST(req: Request) {
  return handleCallback(req)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'OIDC callback',
  methods: {
    GET: {
      summary: 'Handle OIDC callback (GET)',
      description: 'Receives the authorization code from the IdP, exchanges it for tokens, resolves the user, and issues auth cookies. When the account has an enrolled local MFA factor (and the configuration does not accept the IdP-asserted assurance), only a short-lived MFA-pending token is issued and the browser is sent to the login MFA challenge.',
      tags: ['SSO'],
      responses: [
        { status: 302, description: 'Redirect to application with auth cookies set', mediaType: 'text/html' },
      ],
      errors: [
        { status: 429, description: 'Too many requests', schema: rateLimitErrorSchema },
      ],
    },
    POST: {
      summary: 'Handle OIDC callback (POST)',
      description: 'Some IdPs send the callback as a POST (form_post response mode). Handles the same flow as the GET variant.',
      tags: ['SSO'],
      responses: [
        { status: 302, description: 'Redirect to application with auth cookies set', mediaType: 'text/html' },
      ],
      errors: [
        { status: 413, description: 'Request body exceeds 16 KiB', schema: publicRequestBodyTooLargeErrorSchema },
        { status: 429, description: 'Too many requests', schema: rateLimitErrorSchema },
      ],
    },
  },
}
