import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { SELECTED_ORGANIZATION_COOKIE, SELECTED_TENANT_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { EMBEDDED_MODE_COOKIE, buildEmbeddedModeCookieOptions } from '@open-mercato/shared/lib/embedded/mode'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { buildSafeRedirectResponse, resolveTrustedRedirectBase } from '@open-mercato/core/modules/auth/lib/requestRedirect'
import { sanitizeRedirectPath } from '@open-mercato/core/modules/auth/lib/safeRedirect'
import { isAuthSessionRejectedError } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import {
  LOGIN_TOKEN_DEFAULT_REDIRECT,
  consumeLoginToken,
  isLoginTokenFeatureEnabled,
  isWellFormedLoginToken,
  resolveExchangedSessionExpiresAt,
} from '@open-mercato/core/modules/auth/lib/loginTokens'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'

const logger = createLogger('auth').child({ component: 'login-token-exchange' })

const exchangeRateLimitConfig = readEndpointRateLimitConfig('LOGIN_TOKEN_EXCHANGE', {
  points: 20, duration: 60, blockDuration: 60, keyPrefix: 'login-token-exchange',
})

const LOGIN_FALLBACK_PATH = '/login'

export const metadata = { requireAuth: false }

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

async function exchange(req: Request, rawToken: string | null, queryRedirect: string | null): Promise<NextResponse> {
  if (!isLoginTokenFeatureEnabled()) return new NextResponse(null, { status: 404 })

  const { error: rateLimitError } = await checkAuthRateLimit({ req, ipConfig: exchangeRateLimitConfig })
  if (rateLimitError) return rateLimitError

  if (!isWellFormedLoginToken(rawToken)) return failRedirect(req)

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const now = new Date()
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
  if (!user || user.isConfirmed === false) {
    logger.warn('Login token exchange rejected', { reason: 'user_unavailable', loginTokenId: String(record.id) })
    return failRedirect(req)
  }
  const organizationId = user.organizationId ? String(user.organizationId) : null
  const rbac = container.resolve('rbacService') as RbacService
  const acl = await rbac.loadAcl(String(user.id), { tenantId, organizationId })
  if (acl?.isSuperAdmin) {
    logger.warn('Login token exchange rejected', { reason: 'super_admin_target', loginTokenId: String(record.id) })
    return failRedirect(req)
  }

  const sessionExpiresAt = resolveExchangedSessionExpiresAt(record.sessionExpiresAt ?? null, now)
  const sessionMaxAgeSeconds = Math.floor((sessionExpiresAt.getTime() - now.getTime()) / 1000)
  if (sessionMaxAgeSeconds <= 0) return failRedirect(req)

  const auth = container.resolve('authService') as AuthService
  let created: Awaited<ReturnType<AuthService['createSession']>>
  try {
    created = await auth.createSession(user, sessionExpiresAt)
  } catch (error) {
    if (isAuthSessionRejectedError(error)) return failRedirect(req)
    logger.warn('Login token exchange could not create a session', { loginTokenId: String(record.id) })
    reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_exchange_session_failed' })
    return failRedirect(req)
  }
  const roles = await auth.getUserRoles(user, tenantId)
  await auth.updateLastLoginAt(user)
  const token = signJwt({
    sub: String(user.id),
    sid: String(created.session.id),
    tenantId,
    orgId: organizationId,
    email: user.email,
    roles,
  }, undefined, sessionMaxAgeSeconds)

  const scope = { tenantId, organizationId }
  logger.info('Login token exchanged', {
    loginTokenId: String(record.id),
    userId: String(user.id),
    tenantId,
    sessionExpiresAt: sessionExpiresAt.toISOString(),
    embedded: record.embedded === true,
  })
  void emitAuthEvent('auth.login.success', { id: String(user.id), email: user.email, ...scope }, scope).catch(() => undefined)
  void emitAuthEvent('auth.login_token.exchanged', {
    id: String(record.id),
    userId: String(user.id),
    sessionId: String(created.session.id),
    ...scope,
  }, scope).catch(() => undefined)

  const res = hardenRedirect(buildSafeRedirectResponse(req, resolveRedirectTarget(req, queryRedirect, record.redirectPath), 303))
  const secure = process.env.NODE_ENV === 'production'
  res.cookies.set('auth_token', token, { httpOnly: true, path: '/', sameSite: 'lax', secure, maxAge: sessionMaxAgeSeconds })
  res.cookies.set('session_token', created.token, { httpOnly: true, path: '/', sameSite: 'lax', secure, maxAge: sessionMaxAgeSeconds })
  res.cookies.set(SELECTED_ORGANIZATION_COOKIE, '', { path: '/', maxAge: 0 })
  res.cookies.set(SELECTED_TENANT_COOKIE, '', { path: '/', maxAge: 0 })
  if (record.embedded) {
    res.cookies.set(EMBEDDED_MODE_COOKIE, '1', { ...buildEmbeddedModeCookieOptions(), maxAge: sessionMaxAgeSeconds })
  }
  return res
}

export async function GET(req: Request) {
  const url = new URL(req.url)
  return exchange(req, url.searchParams.get('token'), url.searchParams.get('redirect'))
}

export async function POST(req: Request) {
  const contentType = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/x-www-form-urlencoded') return failRedirect(req)
  const params = new URLSearchParams(await req.text())
  return exchange(req, params.get('token'), params.get('redirect'))
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Exchange a one-time login token for a staff session',
  methods: {
    GET: {
      summary: 'Exchange a login token (query string)',
      description:
        'Atomically consumes a single-use login token, issues the regular staff session cookies and redirects (303) to a sanitized same-origin path (`redirect` query parameter, else the path stored at issuance, else `/backend`). Invalid, expired or already-used tokens redirect to `/login` without detail. Requires `OM_LOGIN_TOKENS_ENABLED=true`.',
      responses: [
        { status: 303, description: 'Redirect into the app, or to /login when the token is rejected', mediaType: 'text/html' },
      ],
      errors: [{ status: 404, description: 'Feature disabled', mediaType: 'text/html' }],
    },
    POST: {
      summary: 'Exchange a login token (form post)',
      description: 'Same as GET but reads `token` and `redirect` from an `application/x-www-form-urlencoded` body so the token never appears in a URL.',
      responses: [
        { status: 303, description: 'Redirect into the app, or to /login when the token is rejected', mediaType: 'text/html' },
      ],
      errors: [{ status: 404, description: 'Feature disabled', mediaType: 'text/html' }],
    },
  },
}
