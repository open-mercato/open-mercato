import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
import {
  buildClearSessionCookieOptions,
  buildSessionCookieOptions,
  getStaffAuthCookieName,
  getStaffSessionCookieName,
} from '@open-mercato/shared/lib/auth/cookies'
import { resolveAuthFromRequestDetailed } from '@open-mercato/shared/lib/auth/server'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { SELECTED_ORGANIZATION_COOKIE, SELECTED_TENANT_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { EMBEDDED_MODE_COOKIE, buildEmbeddedModeCookieOptions } from '@open-mercato/shared/lib/embedded/mode'
import { readBoundedRequestBytes, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { isUserEffectivelySuperAdmin } from '@open-mercato/core/modules/auth/lib/grantChecks'
import { isLoginTokenIssuerStillAllowed } from '@open-mercato/core/modules/auth/lib/loginTokenAuthority'
import { resolveLoginClientMeta } from '@open-mercato/core/modules/auth/lib/loginClientMeta'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { buildSafeRedirectResponse, resolveTrustedRedirectBase } from '@open-mercato/core/modules/auth/lib/requestRedirect'
import { sanitizeRedirectPath } from '@open-mercato/core/modules/auth/lib/safeRedirect'
import { isAuthSessionRejectedError } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import {
  LOGIN_TOKEN_DEFAULT_REDIRECT,
  buildLoginTokenSwitchAccountPath,
  consumeLoginToken,
  isLoginTokenFeatureEnabled,
  isWellFormedLoginToken,
  peekLoginToken,
  resolveExchangedSessionExpiresAt,
} from '@open-mercato/core/modules/auth/lib/loginTokens'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'

const logger = createLogger('auth').child({ component: 'login-token-exchange' })

const exchangeRateLimitConfig = readEndpointRateLimitConfig('LOGIN_TOKEN_EXCHANGE', {
  points: 20, duration: 60, blockDuration: 60, keyPrefix: 'login-token-exchange',
})

const LOGIN_FALLBACK_PATH = '/login'
const EXCHANGE_POST_MAX_BYTES = 16 * 1024
const MFA_PENDING_MAX_AGE_SECONDS = 10 * 60
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }

export const metadata = { requireAuth: false }

type LoginMfaAdmissionResult =
  | { status: 'not_required' | 'enrollment_required' | 'bypassed' }
  | { status: 'challenge'; challengeId: string; pendingToken: string }

type LoginMfaAdmissionPort = {
  admit: (
    identity: {
      subject: string
      tenantId: string | null
      organizationId: string | null
      email: string
      roles: string[]
      sessionId: string
    },
    options?: { source?: string },
  ) => Promise<LoginMfaAdmissionResult>
}

function hardenRedirect(res: NextResponse): NextResponse {
  res.headers.set('Cache-Control', 'no-store')
  res.headers.set('Referrer-Policy', 'no-referrer')
  return res
}

function failRedirect(req: Request): NextResponse {
  return hardenRedirect(buildSafeRedirectResponse(req, LOGIN_FALLBACK_PATH, 303))
}

function resolveRedirectTarget(req: Request, queryRedirect: string | null, storedRedirect: string | null | undefined): string {
  const base = resolveTrustedRedirectBase(req) ?? new URL(req.url).origin
  const stored = sanitizeRedirectPath(storedRedirect ?? null, base, LOGIN_TOKEN_DEFAULT_REDIRECT)
  return sanitizeRedirectPath(queryRedirect, base, stored)
}

type ExchangeOptions = {
  method: 'GET' | 'POST'
  confirmSwitch: boolean
}

function switchAccountRedirect(req: Request, rawToken: string, queryRedirect: string | null, confirm: boolean): NextResponse {
  return hardenRedirect(buildSafeRedirectResponse(req, buildLoginTokenSwitchAccountPath(rawToken, { redirect: queryRedirect, confirm }), 303))
}

function isNonNavigationCrossSiteGet(req: Request, method: 'GET' | 'POST', crossSite: boolean): boolean {
  if (method !== 'GET' || !crossSite) return false
  const fetchMode = req.headers.get('sec-fetch-mode')?.trim().toLowerCase() ?? ''
  const fetchDest = req.headers.get('sec-fetch-dest')?.trim().toLowerCase() ?? ''
  return (fetchMode !== '' && fetchMode !== 'navigate') || (fetchDest !== '' && fetchDest !== 'document')
}

async function resolveCurrentSessionUserId(
  req: Request,
  container: Awaited<ReturnType<typeof createRequestContainer>>,
): Promise<{ ok: true; userId: string | null; sessionId: string | null } | { ok: false }> {
  try {
    const resolved = await resolveAuthFromRequestDetailed(req, container)
    if (resolved.status === 'error') {
      const err = new Error('[internal] Failed to resolve current session during login token exchange')
      logger.warn('Login token exchange aborted: current session check errored')
      reportTelemetryError(err, { module: 'auth', code: 'auth.login_token_exchange_session_check_failed' })
      return { ok: false }
    }
    const current = resolved.auth
    if (!current || current.isApiKey || !current.sub) return { ok: true, userId: null, sessionId: null }
    const sessionId = typeof current.sid === 'string' && current.sid.trim().length > 0 ? current.sid.trim() : null
    return { ok: true, userId: String(current.sub), sessionId }
  } catch (error) {
    logger.warn('Login token exchange aborted: current session check threw', { err: error })
    reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_exchange_session_check_failed' })
    return { ok: false }
  }
}

async function revokeProvisionalSession(auth: AuthService, sessionId: string): Promise<void> {
  try {
    await auth.deleteSessionById(sessionId)
  } catch (error) {
    logger.error('Failed to revoke provisional login-token session', { err: error, sessionId })
    reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_exchange_revoke_failed' })
  }
}

function applyEmbeddedModeCookie(res: NextResponse, embedded: boolean): void {
  if (embedded) {
    res.cookies.set(EMBEDDED_MODE_COOKIE, '1', buildEmbeddedModeCookieOptions())
  } else {
    res.cookies.set(EMBEDDED_MODE_COOKIE, '', { ...buildEmbeddedModeCookieOptions(), maxAge: 0 })
  }
}

async function exchange(
  req: Request,
  rawToken: string | null,
  queryRedirect: string | null,
  options: ExchangeOptions,
): Promise<NextResponse> {
  if (!isLoginTokenFeatureEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE_HEADERS })

  const { error: rateLimitError } = await checkAuthRateLimit({ req, ipConfig: exchangeRateLimitConfig })
  if (rateLimitError) return rateLimitError

  if (!isWellFormedLoginToken(rawToken)) return failRedirect(req)

  const crossSite = isCrossSiteBrowserRequest(req)
  // Cross-site subresource/iframe GETs omit SameSite=Lax session cookies and must
  // not silently overwrite an existing staff session.
  if (isNonNavigationCrossSiteGet(req, options.method, crossSite)) return failRedirect(req)
  // A cross-site POST carries no SameSite=Lax session cookies, so an existing
  // session is invisible here. Bounce through the same-origin switch page, which
  // re-posts the token from this origin where the session check can run.
  if (options.method === 'POST' && crossSite) return switchAccountRedirect(req, rawToken, queryRedirect, false)

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const now = new Date()

  const sessionCheck = await resolveCurrentSessionUserId(req, container)
  if (!sessionCheck.ok) return failRedirect(req)
  const currentUserId = sessionCheck.userId
  const previousSessionId = sessionCheck.sessionId
  if (currentUserId) {
    const pending = await peekLoginToken(em, rawToken, now)
    if (!pending) {
      logger.warn('Login token exchange rejected', { reason: 'invalid_or_used' })
      return failRedirect(req)
    }
    const switchConfirmed = options.method === 'POST' && options.confirmSwitch && !crossSite
    if (String(pending.user.id) !== currentUserId && !switchConfirmed) {
      logger.info('Login token exchange needs account switch confirmation', { loginTokenId: String(pending.id) })
      return switchAccountRedirect(req, rawToken, queryRedirect, true)
    }
  }

  const record = await consumeLoginToken(em, rawToken, now)
  if (!record) {
    logger.warn('Login token exchange rejected', { reason: 'invalid_or_used' })
    return failRedirect(req)
  }

  const tenantId = record.tenantId
  const user = await findOneWithDecryption(
    em,
    User,
    { id: record.user.id, tenantId, deletedAt: null },
    {},
    { tenantId, organizationId: record.organizationId ?? null },
  )
  if (
    !user
    || user.isConfirmed === false
    || (user.kind && user.kind !== 'human')
    || !(await isStaffTenantActive(em, tenantId))
  ) {
    logger.warn('Login token exchange rejected', { reason: 'user_unavailable', loginTokenId: String(record.id) })
    return failRedirect(req)
  }
  const organizationId = user.organizationId ? String(user.organizationId) : null
  if (await isUserEffectivelySuperAdmin(em, String(user.id))) {
    logger.warn('Login token exchange rejected', { reason: 'super_admin_target', loginTokenId: String(record.id) })
    return failRedirect(req)
  }
  const rbacService = container.resolve('rbacService') as RbacService
  if (!(await isLoginTokenIssuerStillAllowed({ em, rbacService, issuedBy: record.issuedBy, targetUser: user }))) {
    logger.warn('Login token exchange rejected', { reason: 'issuer_not_allowed', loginTokenId: String(record.id) })
    return failRedirect(req)
  }

  const sessionExpiresAt = resolveExchangedSessionExpiresAt(record.sessionExpiresAt ?? null, now)
  const sessionMaxAgeSeconds = Math.floor((sessionExpiresAt.getTime() - now.getTime()) / 1000)
  if (sessionMaxAgeSeconds <= 0) return failRedirect(req)

  const auth = container.resolve('authService') as AuthService
  let created: Awaited<ReturnType<AuthService['createSession']>>
  try {
    created = await auth.createSession(user, sessionExpiresAt, { kind: 'login_token', disallowSuperAdmin: true })
  } catch (error) {
    if (isAuthSessionRejectedError(error)) return failRedirect(req)
    logger.warn('Login token exchange could not create a session', { loginTokenId: String(record.id) })
    reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_exchange_session_failed' })
    return failRedirect(req)
  }
  let roles: string[]
  let mfaChallenge: { challengeId: string; pendingToken: string } | null = null
  try {
    roles = await auth.getUserRoles(user, tenantId)
    const mfaAdmission = tryResolve<LoginMfaAdmissionPort>(container, 'loginMfaAdmissionService') ?? null
    if (mfaAdmission && typeof mfaAdmission.admit === 'function') {
      const admission = await mfaAdmission.admit(
        {
          subject: String(user.id),
          tenantId,
          organizationId,
          email: user.email,
          roles,
          sessionId: String(created.session.id),
        },
        { source: 'auth/login-tokens/exchange' },
      )
      if (admission.status === 'challenge') {
        mfaChallenge = { challengeId: admission.challengeId, pendingToken: admission.pendingToken }
      }
    }
    await auth.updateLastLoginAt(user)
  } catch (error) {
    await revokeProvisionalSession(auth, String(created.session.id))
    logger.warn('Login token exchange aborted after session creation', { err: error, loginTokenId: String(record.id) })
    reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_exchange_mfa_failed' })
    return failRedirect(req)
  }
  const scope = { tenantId, organizationId }
  const signInEventsEnabled = parseBooleanToken(process.env.OM_AUTH_SIGN_IN_DURABLE_EVENTS) === true
  const loginSuccessPayload = signInEventsEnabled
    ? {
        id: String(user.id),
        email: user.email,
        ...scope,
        ...resolveLoginClientMeta(req, container),
        attemptId: String(created.session.id),
        ...(mfaChallenge ? { mfaPending: true } : {}),
      }
    : { id: String(user.id), email: user.email, ...scope }
  const loginSuccessOptions = signInEventsEnabled
    ? { ...scope, persistent: true, skipPersistentSubscribersInline: true }
    : scope

  logger.info('Login token exchanged', {
    loginTokenId: String(record.id),
    userId: String(user.id),
    tenantId,
    sessionExpiresAt: sessionExpiresAt.toISOString(),
    embedded: record.embedded === true,
    mfaPending: Boolean(mfaChallenge),
  })
  void emitAuthEvent('auth.login.success', loginSuccessPayload, loginSuccessOptions).catch((error) => {
    logger.warn('Failed to emit auth.login.success event', { err: error, loginTokenId: String(record.id) })
    reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_login_event_failed' })
  })
  void emitAuthEvent('auth.login_token.exchanged', {
    id: String(record.id),
    userId: String(user.id),
    sessionId: String(created.session.id),
    ...scope,
  }, scope).catch((error) => {
    logger.warn('Failed to emit auth.login_token.exchanged event', { err: error, loginTokenId: String(record.id) })
    reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_exchanged_event_failed' })
  })

  if (currentUserId && String(user.id) !== currentUserId && previousSessionId) {
    try {
      await auth.deleteSessionById(previousSessionId)
    } catch (error) {
      logger.warn('Failed to revoke previous session during account switch', { err: error, loginTokenId: String(record.id) })
      reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_exchange_previous_session_revoke_failed' })
    }
  }

  if (mfaChallenge) {
    const challengeUrl = `/login?mfa=sso&challengeId=${encodeURIComponent(mfaChallenge.challengeId)}`
    const pending = hardenRedirect(buildSafeRedirectResponse(req, challengeUrl, 303))
    pending.cookies.set(
      getStaffAuthCookieName(),
      mfaChallenge.pendingToken,
      buildSessionCookieOptions({ maxAge: Math.min(MFA_PENDING_MAX_AGE_SECONDS, sessionMaxAgeSeconds) }),
    )
    pending.cookies.set(getStaffSessionCookieName(), '', buildClearSessionCookieOptions())
    pending.cookies.set(SELECTED_ORGANIZATION_COOKIE, '', { path: '/', maxAge: 0 })
    pending.cookies.set(SELECTED_TENANT_COOKIE, '', { path: '/', maxAge: 0 })
    applyEmbeddedModeCookie(pending, record.embedded === true)
    return pending
  }

  const token = signJwt({
    sub: String(user.id),
    sid: String(created.session.id),
    tenantId,
    orgId: organizationId,
    email: user.email,
    roles,
  }, undefined, sessionMaxAgeSeconds)

  const res = hardenRedirect(buildSafeRedirectResponse(req, resolveRedirectTarget(req, queryRedirect, record.redirectPath), 303))
  const sessionCookieOptions = buildSessionCookieOptions({ maxAge: sessionMaxAgeSeconds })
  res.cookies.set(getStaffAuthCookieName(), token, sessionCookieOptions)
  res.cookies.set(getStaffSessionCookieName(), created.token, sessionCookieOptions)
  res.cookies.set(SELECTED_ORGANIZATION_COOKIE, '', { path: '/', maxAge: 0 })
  res.cookies.set(SELECTED_TENANT_COOKIE, '', { path: '/', maxAge: 0 })
  applyEmbeddedModeCookie(res, record.embedded === true)
  return res
}

export async function GET(req: Request) {
  const url = new URL(req.url)
  return exchange(req, url.searchParams.get('token'), url.searchParams.get('redirect'), { method: 'GET', confirmSwitch: false })
}

export async function POST(req: Request) {
  if (!isLoginTokenFeatureEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE_HEADERS })
  const contentType = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/x-www-form-urlencoded') return failRedirect(req)
  let rawBody: string
  try {
    rawBody = Buffer.from(await readBoundedRequestBytes(req, { maxBytes: EXCHANGE_POST_MAX_BYTES })).toString('utf8')
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) return failRedirect(req)
    throw error
  }
  const params = new URLSearchParams(rawBody)
  return exchange(req, params.get('token'), params.get('redirect'), {
    method: 'POST',
    confirmSwitch: params.get('confirmSwitch') === '1',
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Exchange a one-time login token for a staff session',
  methods: {
    GET: {
      summary: 'Exchange a login token (query string)',
      description:
        'Atomically consumes a single-use login token, issues the regular staff session cookies and redirects (303) to a sanitized same-origin path (`redirect` query parameter, else the path stored at issuance, else `/backend`). Invalid, expired or already-used tokens redirect to `/login` without detail. When the browser already holds a session for a different user, the token is not consumed and the browser is redirected to `/login/switch-account` to confirm the switch. Requires `OM_LOGIN_TOKENS_ENABLED=true`.',
      responses: [
        { status: 303, description: 'Redirect into the app, or to /login when the token is rejected', mediaType: 'text/html' },
      ],
      errors: [{ status: 404, description: 'Feature disabled', mediaType: 'text/html' }],
    },
    POST: {
      summary: 'Exchange a login token (form post)',
      description: 'Same as GET but reads `token`, `redirect` and `confirmSwitch` from an `application/x-www-form-urlencoded` body so the token never appears in a URL. A cross-site post is redirected to `/login/switch-account` (token in the URL fragment), which re-posts it from the app origin so an existing session can be detected. `confirmSwitch=1` replaces a different user\'s session and is honoured only on same-origin posts.',
      responses: [
        { status: 303, description: 'Redirect into the app, or to /login when the token is rejected', mediaType: 'text/html' },
      ],
      errors: [{ status: 404, description: 'Feature disabled', mediaType: 'text/html' }],
    },
  },
}
