import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { verifyJwt } from '@open-mercato/shared/lib/auth/jwt'
import { buildSafeRedirectResponse } from '@open-mercato/core/modules/auth/lib/requestRedirect'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

type AuthTokenClaims = {
  userId: string | null
  sessionId: string | null
  tenantId: string | null
  organizationId: string | null
}

const emptyAuthTokenClaims: AuthTokenClaims = Object.freeze({
  userId: null,
  sessionId: null,
  tenantId: null,
  organizationId: null,
})

function parseCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get('cookie') || ''
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))
  if (!m) return null
  try {
    return decodeURIComponent(m[1])
  } catch {
    return null
  }
}

function readStringClaim(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function extractAuthTokenClaims(token: string | null): AuthTokenClaims {
  if (!token) return emptyAuthTokenClaims
  try {
    const payload = verifyJwt(token) as Record<string, unknown> | null
    if (!payload || payload.type === 'customer') return emptyAuthTokenClaims
    return {
      userId: readStringClaim(payload, 'sub'),
      sessionId: readStringClaim(payload, 'sid'),
      tenantId: readStringClaim(payload, 'tenantId'),
      organizationId: readStringClaim(payload, 'orgId'),
    }
  } catch {
    return emptyAuthTokenClaims
  }
}

export async function POST(req: Request) {
  const sessToken = parseCookie(req, 'session_token')
  const authorization = (req.headers.get('authorization') || '').trim()
  const bearerToken = authorization.toLowerCase().startsWith('bearer ')
    ? authorization.slice(7).trim()
    : null
  const authToken = bearerToken || parseCookie(req, 'auth_token')
  if (!sessToken && !authToken) return buildSafeRedirectResponse(req, '/login', 303)
  const accessClaims = extractAuthTokenClaims(authToken)
  let refreshClaims: AuthTokenClaims | null = null
  let sessionRevoked = false
  if (sessToken || accessClaims.sessionId) {
    try {
      const c = await createRequestContainer()
      const auth = c.resolve<AuthService>('authService')
      if (!accessClaims.userId && sessToken) {
        try {
          const refreshSession = await auth.refreshFromSessionToken(sessToken)
          if (refreshSession) {
            refreshClaims = {
              userId: refreshSession.user.id,
              sessionId: refreshSession.session.id,
              tenantId: refreshSession.user.tenantId ?? null,
              organizationId: refreshSession.user.organizationId ?? null,
            }
          }
        } catch (error) {
          getTelemetryRuntime()?.reportError(error, { module: 'auth', code: 'auth.logout_identity_failed' })
        }
      }
      if (accessClaims.sessionId) {
        await auth.deleteSessionById(accessClaims.sessionId)
      }
      if (sessToken && refreshClaims) {
        sessionRevoked = await auth.deleteSessionByTokenWithResult(sessToken)
      } else {
        if (sessToken) await auth.deleteSessionByToken(sessToken)
        sessionRevoked = true
      }
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'auth', code: 'auth.logout_revoke_failed' })
    }
  }
<<<<<<< HEAD
  if (claims.userId) {
=======
  const claims = refreshClaims ?? accessClaims
  if (claims.userId && (!refreshClaims || sessionRevoked)) {
    const scope = { tenantId: claims.tenantId, organizationId: claims.organizationId }
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
    void emitAuthEvent('auth.logout', {
      id: claims.userId,
      tenantId: claims.tenantId,
      organizationId: claims.organizationId,
      sessionId: claims.sessionId,
      sessionRevoked,
      at: new Date().toISOString(),
    }, { persistent: true }).catch(() => undefined)
  }
  const res = buildSafeRedirectResponse(req, '/login', 303)
  res.cookies.set('auth_token', '', { path: '/', maxAge: 0 })
  res.cookies.set('session_token', '', { path: '/', maxAge: 0 })
  res.cookies.set('om_selected_org', '', { path: '/', maxAge: 0 })
  res.cookies.set('om_selected_tenant', '', { path: '/', maxAge: 0 })
  return res
}

export const metadata = {
  POST: { requireAuth: false },
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Log out current session',
  methods: {
    POST: {
      summary: 'Invalidate session and redirect',
      description: 'Revokes the session identified by the staff bearer JWT (preferred) or `auth_token` cookie sid claim and the `session_token` cookie, clears both cookies together with the organization-scope cookies (`om_selected_org`, `om_selected_tenant`), and redirects the browser to the login page. A valid access token is not required, so a logout submitted after the access token expired still revokes the remember-me refresh session. A request that carries neither bearer credentials nor a session cookie is only redirected.',
      responses: [
        { status: 303, description: 'See Other: navigate to login with GET after logout', mediaType: 'text/html' },
      ],
    },
  },
}
