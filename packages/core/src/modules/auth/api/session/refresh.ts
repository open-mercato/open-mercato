import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { isMfaPendingJwtPayload, signJwt, verifyJwt } from '@open-mercato/shared/lib/auth/jwt'
import {
  STAFF_AUTH_COOKIE_NAME,
  STAFF_SESSION_COOKIE_NAME,
  buildClearSessionCookieOptions,
  buildSessionCookieOptions,
  getStaffAuthCookieName,
  getStaffSessionCookieName,
  readUniqueSessionCookieFromHeader,
} from '@open-mercato/shared/lib/auth/cookies'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { refreshSessionRequestSchema } from '@open-mercato/core/modules/auth/data/validators'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { buildSafeRedirectResponse, resolveTrustedRedirectBase } from '@open-mercato/core/modules/auth/lib/requestRedirect'
import { sanitizeRedirectPath } from '@open-mercato/core/modules/auth/lib/safeRedirect'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { isKmsDriverError } from '@open-mercato/shared/lib/encryption/kms-driver'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportError } from '@open-mercato/telemetry'
import { SESSION_CHECK_UNAVAILABLE_REASON } from '@open-mercato/core/modules/auth/lib/sessionCheckUnavailable'
import { z } from 'zod'

const refreshRateLimitConfig = readEndpointRateLimitConfig('REFRESH', {
  points: 15, duration: 60, blockDuration: 60, keyPrefix: 'refresh',
})
const refreshIpRateLimitConfig = readEndpointRateLimitConfig('REFRESH_IP', {
  points: 60, duration: 60, blockDuration: 60, keyPrefix: 'refresh-ip',
})

// Both handlers are `requireAuth: false`, so the dispatcher's MFA-pending gate never inspects
// this route's caller. Minting a full staff JWT for a browser that is still holding a provisional
// `mfa_pending` token would hand it the access the outstanding second factor is meant to withhold,
// so the pending credential is checked here directly. `refreshFromSessionToken` itself has no MFA
// awareness — it validates only the token hash and expiry. Duplicate auth cookies are rejected too
// so an ambiguous cookie header cannot bypass the check.
function carriesDisallowedAuthToken(req: Request): boolean {
  const authHeader = (req.headers.get('authorization') || '').trim()
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : null
  const authRead = bearer
    ? null
    : readUniqueSessionCookieFromHeader(req.headers.get('cookie'), STAFF_AUTH_COOKIE_NAME, { decodeFallback: 'null' })
  if (authRead?.status === 'duplicate') return true
  const token = bearer || (authRead?.status === 'present' ? authRead.value : null)
  if (!token) return false
  try {
    return isMfaPendingJwtPayload(verifyJwt(token))
  } catch {
    return false
  }
}

const logger = createLogger('auth').child({ component: 'session-refresh' })

function isKeyStoreUnavailableError(error: unknown): boolean {
  return isEncryptionUnavailableError(error) || isKmsDriverError(error)
}

/**
 * Checks the session token, or answers `{ unavailable }` when the key store could not be reached
 * (the selected KMS driver never started, or a key lookup failed): the session is not known to be
 * invalid, so the caller keeps the cookies. `retryAfter` is the error's own `Retry-After`, or the
 * default when the error carries none. Any other error propagates.
 */
async function refreshSession(token: string): Promise<RefreshedSession | null | KeyStoreUnavailable> {
  try {
    const container = await createRequestContainer()
    const auth = container.resolve<AuthService>('authService')
    const refreshed = await auth.refreshFromSessionToken(token)
    if (refreshed && looksLikeEncryptedPayload(refreshed.user.email)) {
      return { unavailable: true, retryAfter: DEFAULT_UNAVAILABLE_RETRY_AFTER }
    }
    return refreshed
  } catch (error) {
    if (!isKeyStoreUnavailableError(error)) throw error
    logger.warn('Session refresh could not check the session because the key store is unavailable', { err: error })
    reportError(error, { module: 'auth', code: 'auth.session_refresh_unavailable' })
    return { unavailable: true, retryAfter: readRetryAfter(error) }
  }
}

type KeyStoreUnavailable = { unavailable: true; retryAfter: string }

const DEFAULT_UNAVAILABLE_RETRY_AFTER = '2'

function readRetryAfter(error: unknown): string {
  const headers = isEncryptionUnavailableError(error) && error.headers ? new Headers(error.headers) : null
  return headers?.get('Retry-After') ?? DEFAULT_UNAVAILABLE_RETRY_AFTER
}

function isKeyStoreUnavailable(ctx: RefreshedSession | null | KeyStoreUnavailable): ctx is KeyStoreUnavailable {
  return ctx !== null && 'unavailable' in ctx
}

type RefreshedSession = NonNullable<Awaited<ReturnType<AuthService['refreshFromSessionToken']>>>

// Scope claims must stay absent rather than stringified when the user has no tenant/org:
// `String(null)` yields the literal "null", which is not a UUID, so session-integrity
// resolution rejects the token it just minted and the caller is stuck in a refresh loop.
// Mirrors how `api/login.ts` builds the same claims.
function buildStaffJwtClaims({ user, roles, session }: RefreshedSession) {
  return {
    sub: String(user.id),
    sid: session ? String(session.id) : undefined,
    tenantId: user.tenantId ? String(user.tenantId) : null,
    orgId: user.organizationId ? String(user.organizationId) : null,
    email: user.email,
    roles,
  }
}

const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 60 * 60 * 8

function resolveRefreshAccessTokenTtlSeconds(ctx: RefreshedSession): number {
  const expiresAt = ctx.session?.expiresAt
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) {
    return DEFAULT_ACCESS_TOKEN_TTL_SECONDS
  }
  const remainingSeconds = Math.floor((expiresAt.getTime() - Date.now()) / 1000)
  if (remainingSeconds <= 0) return 0
  return Math.min(DEFAULT_ACCESS_TOKEN_TTL_SECONDS, remainingSeconds)
}

function clearStaffAuthCookies(response: NextResponse) {
  const clearOptions = buildClearSessionCookieOptions()
  response.cookies.set(getStaffAuthCookieName(), '', clearOptions)
  response.cookies.set(getStaffSessionCookieName(), '', clearOptions)
  return response
}

export async function GET(req: Request) {
  const url = new URL(req.url)
  const baseUrl = resolveTrustedRedirectBase(req) ?? url.origin
  const redirectTo = sanitizeRedirectPath(url.searchParams.get('redirect'), baseUrl, '/')
  if (carriesDisallowedAuthToken(req)) {
    return clearStaffAuthCookies(
      buildSafeRedirectResponse(req, '/login?redirect=' + encodeURIComponent(redirectTo))
    )
  }
  const sessionRead = readUniqueSessionCookieFromHeader(req.headers.get('cookie'), STAFF_SESSION_COOKIE_NAME, { decodeFallback: 'null' })
  const token = sessionRead.status === 'present' ? sessionRead.value : null
  if (!token) {
    return clearStaffAuthCookies(
      buildSafeRedirectResponse(req, '/login?redirect=' + encodeURIComponent(redirectTo))
    )
  }
  const ctx = await refreshSession(token)
  if (isKeyStoreUnavailable(ctx)) {
    return buildSafeRedirectResponse(
      req,
      '/login?redirect=' + encodeURIComponent(redirectTo) + '&reason=' + SESSION_CHECK_UNAVAILABLE_REASON,
    )
  }
  if (!ctx) {
    return clearStaffAuthCookies(
      buildSafeRedirectResponse(req, '/login?redirect=' + encodeURIComponent(redirectTo))
    )
  }
  const ttlSeconds = resolveRefreshAccessTokenTtlSeconds(ctx)
  if (ttlSeconds <= 0) {
    return clearStaffAuthCookies(
      buildSafeRedirectResponse(req, '/login?redirect=' + encodeURIComponent(redirectTo))
    )
  }
  const jwt = signJwt(buildStaffJwtClaims(ctx), undefined, ttlSeconds)
  const res = buildSafeRedirectResponse(req, redirectTo)
  res.cookies.set(getStaffAuthCookieName(), jwt, buildSessionCookieOptions({ maxAge: ttlSeconds }))
  return res
}

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  if (isCrossSiteBrowserRequest(req)) {
    return NextResponse.json({ ok: false, error: translate('auth.login.errors.crossSiteRequest', 'This sign-in request did not come from this application. Open the sign-in page and try again.') }, { status: 403 })
  }
  let token: string | null = null

  try {
    const body = await readPublicRequestJson(req)
    const parsed = refreshSessionRequestSchema.safeParse(body)
    if (parsed.success) {
      token = parsed.data.refreshToken
    }
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ ok: false, error: 'payload_too_large' }, { status: 413 })
    // Invalid JSON
  }

  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: refreshIpRateLimitConfig,
    compoundConfig: refreshRateLimitConfig,
    compoundIdentifier: token ?? undefined,
  })
  if (rateLimitError) return rateLimitError

  if (carriesDisallowedAuthToken(req)) {
    return clearStaffAuthCookies(
      NextResponse.json({
        ok: false,
        error: translate('auth.session.refresh.errors.invalidToken', 'Invalid or expired refresh token'),
      }, { status: 401 })
    )
  }

  if (!token) {
    return clearStaffAuthCookies(
      NextResponse.json({
        ok: false,
        error: translate('auth.session.refresh.errors.invalidPayload', 'Missing or invalid refresh token'),
      }, { status: 400 })
    )
  }

  const ctx = await refreshSession(token)

  if (isKeyStoreUnavailable(ctx)) {
    return NextResponse.json({
      ok: false,
      error: translate('api.errors.serviceUnavailable', 'Service temporarily unavailable. Please try again in a moment.'),
    }, { status: 503, headers: { 'Retry-After': ctx.retryAfter } })
  }

  if (!ctx) {
    return clearStaffAuthCookies(
      NextResponse.json({
        ok: false,
        error: translate('auth.session.refresh.errors.invalidToken', 'Invalid or expired refresh token'),
      }, { status: 401 })
    )
  }

  const ttlSeconds = resolveRefreshAccessTokenTtlSeconds(ctx)
  if (ttlSeconds <= 0) {
    return clearStaffAuthCookies(
      NextResponse.json({
        ok: false,
        error: translate('auth.session.refresh.errors.invalidToken', 'Invalid or expired refresh token'),
      }, { status: 401 })
    )
  }

  const jwt = signJwt(buildStaffJwtClaims(ctx), undefined, ttlSeconds)

  const res = NextResponse.json({
    ok: true,
    accessToken: jwt,
    expiresIn: ttlSeconds,
  })

  res.cookies.set(
    getStaffAuthCookieName(),
    jwt,
    buildSessionCookieOptions({ maxAge: ttlSeconds }),
  )

  return res
}

export const metadata = {
  GET: { requireAuth: false },
  POST: { requireAuth: false },
}

const refreshQuerySchema = z.object({
  redirect: z.string().optional().describe('Absolute or relative URL to redirect after refresh'),
})

const refreshSuccessSchema = z.object({
  ok: z.literal(true),
  accessToken: z.string().describe('New JWT access token'),
  expiresIn: z.number().describe('Token expiration time in seconds'),
})

const refreshErrorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Refresh session token',
  methods: {
    GET: {
      summary: 'Refresh auth cookie from session token (browser)',
      description: 'Exchanges an existing `session_token` cookie for a fresh JWT auth cookie and redirects the browser.',
      query: refreshQuerySchema,
      responses: [
        { status: 302, description: 'Redirect to target location when session is valid', mediaType: 'text/html' },
      ],
    },
    POST: {
      summary: 'Refresh access token (API/mobile)',
      description: 'Exchanges a refresh token for a new JWT access token. Pass the refresh token obtained from login in the request body.',
      requestBody: { schema: refreshSessionRequestSchema, contentType: 'application/json' },
      responses: [
        { status: 200, description: 'New access token issued', schema: refreshSuccessSchema },
      ],
      errors: [
        { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema },
        { status: 400, description: 'Missing refresh token', schema: refreshErrorSchema },
        { status: 401, description: 'Invalid or expired token', schema: refreshErrorSchema },
        { status: 403, description: 'Request was submitted cross-site', schema: refreshErrorSchema },
        { status: 429, description: 'Too many refresh attempts', schema: rateLimitErrorSchema },
        { status: 503, description: 'The session could not be checked because the key store is unavailable; retry later', schema: refreshErrorSchema },
      ],
    },
  },
}
