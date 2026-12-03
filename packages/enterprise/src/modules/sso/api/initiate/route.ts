import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { toAbsoluteUrl } from '@open-mercato/shared/lib/url'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { SsoService } from '../../services/ssoService'
import { sanitizeReturnUrl } from '../../lib/return-url'
import { ssoInitiateSchema } from '../../data/validators'
import { emitSsoEvent } from '../../events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isDomainOwnershipEnforced, isLegacyInitiationEnabled } from '../../lib/domain-ownership'
import { HRD_HANDOFF_COOKIE, verifyHrdHandoff } from '../../lib/hrd-handoff'

const logger = createLogger('sso').child({ component: 'initiate' })

function parseCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get('cookie') || ''
  const match = cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))
  return match ? decodeURIComponent(match[1]) : null
}

export const metadata = {
  GET: { requireAuth: false },
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url)
    const configId = url.searchParams.get('configId')
    const rawReturnUrl = url.searchParams.get('returnUrl')

    const rawHandoff = url.searchParams.get('handoff')
    const parsed = ssoInitiateSchema.safeParse({
      configId,
      returnUrl: rawReturnUrl ?? undefined,
      handoff: rawHandoff ?? undefined,
    })
    if (!parsed.success || !parsed.data.configId) {
      return NextResponse.redirect(toAbsoluteUrl(req, '/login?error=sso_missing_config'))
    }

    let binding: { domain: string; tenantId: string | null } | null = null
    if (isDomainOwnershipEnforced()) {
      const legacyCookie = isLegacyInitiationEnabled() ? parseCookie(req, HRD_HANDOFF_COOKIE) : null
      const handoff = verifyHrdHandoff(rawHandoff !== null ? rawHandoff : legacyCookie)
      if (!handoff || handoff.configId !== parsed.data.configId) {
        const rejected = NextResponse.redirect(toAbsoluteUrl(req, '/login?error=sso_failed'))
        rejected.cookies.set(HRD_HANDOFF_COOKIE, '', { path: '/api/sso/initiate', maxAge: 0 })
        return rejected
      }
      binding = { domain: handoff.domain, tenantId: handoff.tenantId }
    }

    const returnUrl = sanitizeReturnUrl(rawReturnUrl)
    const redirectUri = toAbsoluteUrl(req, '/api/sso/callback/oidc')
    const container = await createRequestContainer()
    const ssoService = container.resolve<SsoService>('ssoService')

    const { redirectUrl, stateCookie } = binding
      ? await ssoService.initiateLogin(parsed.data.configId, returnUrl, redirectUri, binding)
      : await ssoService.initiateLogin(parsed.data.configId, returnUrl, redirectUri)

    const res = NextResponse.redirect(redirectUrl)
    res.cookies.set('sso_state', stateCookie, {
      httpOnly: true,
      path: '/',
      sameSite: 'lax',
      secure: process.env.NODE_ENV !== 'development',
      maxAge: 300,
    })
    res.cookies.set(HRD_HANDOFF_COOKIE, '', { path: '/api/sso/initiate', maxAge: 0 })
    return res
  } catch (err) {
    logger.error('SSO initiate error', { err })
    void emitSsoEvent('sso.login.failed', {
      reason: err instanceof Error ? err.message : 'initiate_failed',
    }).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))
    return NextResponse.redirect(toAbsoluteUrl(req, '/login?error=sso_failed'))
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'Initiate SSO login',
  methods: {
    GET: {
      summary: 'Start SSO login flow',
      description: 'Redirects the browser to the configured IdP authorization endpoint. Sets an encrypted sso_state cookie for CSRF protection. Under domain-ownership enforcement the request must carry the `handoff` returned by `POST /api/sso/hrd` (or, with `OM_SSO_LEGACY_INITIATION=true`, the HttpOnly binding cookie set by HRD); the configuration is re-checked for a current verified claim before redirecting.',
      tags: ['SSO'],
      responses: [
        { status: 302, description: 'Redirect to IdP authorization endpoint', mediaType: 'text/html' },
      ],
    },
  },
}
