import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { toAbsoluteUrl } from '@open-mercato/shared/lib/url'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { SsoService } from '../../services/ssoService'
import { sanitizeReturnUrl } from '../../lib/return-url'
import { ssoInitiateSchema } from '../../data/validators'
import {
  isDomainOwnershipVerificationDisabled,
  isLegacyInitiationEnabled,
} from '../../lib/domain-ownership-policy'
import {
  decryptInitiationBinding,
  SSO_HRD_BINDING_COOKIE,
  type SsoInitiationBinding,
} from '../../lib/hrd-binding'
import { emitSsoEvent } from '../../events'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sso').child({ component: 'initiate' })

export const metadata = {
  GET: { requireAuth: false },
}

function parseCookie(req: Request, name: string): string | null {
  const cookie = req.headers.get('cookie') || ''
  const match = cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))
  return match ? decodeURIComponent(match[1]) : null
}

function clearLegacyBindingCookie(res: NextResponse): void {
  res.cookies.set(SSO_HRD_BINDING_COOKIE, '', {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure: process.env.NODE_ENV !== 'development',
    maxAge: 0,
  })
}

function redirectFailure(req: Request, errorCode: string, clearBindingCookie: boolean): NextResponse {
  const res = NextResponse.redirect(toAbsoluteUrl(req, `/login?error=${errorCode}`))
  if (clearBindingCookie) clearLegacyBindingCookie(res)
  return res
}

export async function GET(req: Request) {
  const legacyCookie = parseCookie(req, SSO_HRD_BINDING_COOKIE)
  const shouldClearLegacyCookie = legacyCookie !== null

  try {
    const url = new URL(req.url)
    const rawConfigId = url.searchParams.get('configId')
    const rawHandoff = url.searchParams.get('handoff')
    const rawTenantId = url.searchParams.get('tenantId')
    const rawReturnUrl = url.searchParams.get('returnUrl')

    const parsed = ssoInitiateSchema.safeParse({
      configId: rawConfigId ?? undefined,
      handoff: rawHandoff ?? undefined,
      tenantId: rawTenantId ?? undefined,
      returnUrl: rawReturnUrl ?? undefined,
    })

    const compatibilityMode = isDomainOwnershipVerificationDisabled()
    if (!parsed.success) {
      return redirectFailure(req, compatibilityMode ? 'sso_missing_config' : 'sso_failed', shouldClearLegacyCookie)
    }

    let serverTenantId: string | null = null
    try {
      const auth = await getAuthFromRequest(req)
      if (auth?.tenantId && typeof auth.tenantId === 'string') {
        serverTenantId = auth.tenantId
      }
    } catch {
      serverTenantId = null
    }

    const queryTenantId = parsed.data.tenantId ?? null
    if (serverTenantId && queryTenantId && serverTenantId !== queryTenantId) {
      return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
    }

    let resolvedConfigId: string | null = null
    let resolvedBinding: SsoInitiationBinding | null = null

    if (compatibilityMode) {
      if (parsed.data.handoff) {
        const binding = decryptInitiationBinding(parsed.data.handoff)
        if (!binding) {
          return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
        }
        if (parsed.data.configId && parsed.data.configId !== binding.configId) {
          return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
        }
        resolvedBinding = binding
        resolvedConfigId = binding.configId
      } else {
        resolvedConfigId = parsed.data.configId ?? null
      }
      if (!resolvedConfigId) {
        return redirectFailure(req, 'sso_missing_config', shouldClearLegacyCookie)
      }
    } else {
      if (rawHandoff !== null) {
        // Explicit handoff supplied: validate it strictly; never fall back to legacy cookie.
        const binding = parsed.data.handoff ? decryptInitiationBinding(parsed.data.handoff) : null
        if (!binding) {
          return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
        }
        if (parsed.data.configId && parsed.data.configId !== binding.configId) {
          return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
        }
        resolvedBinding = binding
        resolvedConfigId = binding.configId
      } else if (isLegacyInitiationEnabled() && parsed.data.configId && legacyCookie) {
        const binding = decryptInitiationBinding(legacyCookie)
        if (!binding || binding.configId !== parsed.data.configId) {
          return redirectFailure(req, 'sso_failed', true)
        }
        resolvedBinding = binding
        resolvedConfigId = binding.configId
      } else {
        return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
      }

      const bindingTenant = resolvedBinding.tenantId ?? resolvedBinding.requestedTenantId
      if (queryTenantId && bindingTenant && queryTenantId !== bindingTenant) {
        return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
      }
      if (serverTenantId && bindingTenant && serverTenantId !== bindingTenant) {
        return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
      }
    }

    const expectedTenantId =
      resolvedBinding?.tenantId ??
      resolvedBinding?.requestedTenantId ??
      queryTenantId ??
      serverTenantId ??
      null

    const returnUrl = sanitizeReturnUrl(rawReturnUrl)
    const redirectUri = toAbsoluteUrl(req, '/api/sso/callback/oidc')
    const container = await createRequestContainer()
    const ssoService = container.resolve<SsoService>('ssoService')

    const { redirectUrl, stateCookie } = await ssoService.initiateLogin(
      resolvedConfigId,
      returnUrl,
      redirectUri,
      {
        verifiedDomain: resolvedBinding?.domain ?? null,
        expectedTenantId,
        ownershipEnforced: !compatibilityMode,
      },
    )

    const res = NextResponse.redirect(redirectUrl)
    res.cookies.set('sso_state', stateCookie, {
      httpOnly: true,
      path: '/',
      sameSite: 'lax',
      secure: process.env.NODE_ENV !== 'development',
      maxAge: 300,
    })
    if (shouldClearLegacyCookie || isLegacyInitiationEnabled()) {
      clearLegacyBindingCookie(res)
    }
    return res
  } catch (err) {
    logger.error('SSO initiate error', { err })
    void emitSsoEvent('sso.login.failed', {
      reason: err instanceof Error ? err.message : 'initiate_failed',
    }).catch((eventError) => logger.error('SSO event emit failed', { err: eventError }))
    return redirectFailure(req, 'sso_failed', shouldClearLegacyCookie)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'Initiate SSO login',
  methods: {
    GET: {
      summary: 'Start SSO login flow',
      description:
        'Validates the verified HRD handoff binding (or legacy bridge cookie when OM_SSO_LEGACY_INITIATION=true), rechecks verified domain ownership and tenant scope, sets an encrypted sso_state cookie, and redirects to the IdP authorization endpoint.',
      tags: ['SSO'],
      responses: [
        { status: 302, description: 'Redirect to IdP authorization endpoint or back to /login on denial', mediaType: 'text/html' },
      ],
    },
  },
}
