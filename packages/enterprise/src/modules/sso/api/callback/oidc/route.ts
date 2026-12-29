import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  readPublicRequestBytes,
} from '@open-mercato/shared/lib/http/publicRequestBody'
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
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sso').child({ component: 'callback' })

export const metadata = {
  GET: { requireAuth: false },
  POST: { requireAuth: false },
}

function parseCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get('cookie') || ''
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))
  return m ? decodeURIComponent(m[1]) : null
}

async function handleCallback(req: Request): Promise<NextResponse> {
  try {
    const url = new URL(req.url)
    const callbackParams: Record<string, string> = {}
    url.searchParams.forEach((value, key) => {
      callbackParams[key] = value
    })

    if (req.method === 'POST') {
      const contentType = req.headers.get('content-type') || ''
      if (contentType.includes('application/x-www-form-urlencoded')) {
        const body = Buffer.from(await readPublicRequestBytes(req))
        const form = await new Response(body, {
          headers: { 'content-type': contentType },
        }).formData()
        form.forEach((value, key) => {
          callbackParams[key] = String(value)
        })
      }
    }

    const stateCookie = parseCookie(req, 'sso_state')
    if (!stateCookie) {
      return NextResponse.redirect(toAbsoluteUrl(req, '/login?error=sso_state_missing'))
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
    },
    POST: {
      summary: 'Handle OIDC callback (POST)',
      description: 'Some IdPs send the callback as a POST (form_post response mode). Handles the same flow as the GET variant.',
      tags: ['SSO'],
      responses: [
        { status: 302, description: 'Redirect to application with auth cookies set', mediaType: 'text/html' },
      ],
      errors: [{ status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeErrorSchema }],
    },
  },
}
