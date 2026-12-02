import { NextResponse } from 'next/server'
import { ssoErrorResponse } from '../error-handler'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { HrdService } from '../../services/hrdService'
import { hrdRequestSchema } from '../../data/validators'
import {
  isDomainOwnershipVerificationDisabled,
  isLegacyInitiationEnabled,
} from '../../lib/domain-ownership-policy'
import {
  createInitiationBinding,
  encryptInitiationBinding,
  SSO_HRD_BINDING_COOKIE,
} from '../../lib/hrd-binding'
import { normalizeDomain } from '../../lib/domains'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('sso').child({ component: 'hrd' })

export const metadata = {
  POST: { requireAuth: false },
}

function clearLegacyBindingCookie(res: NextResponse): void {
  if (!isLegacyInitiationEnabled()) return
  res.cookies.set(SSO_HRD_BINDING_COOKIE, '', {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure: process.env.NODE_ENV !== 'development',
    maxAge: 0,
  })
}

export async function POST(req: Request) {
  try {
    const body = await req.json()
    const parsed = hrdRequestSchema.safeParse(body)

    if (!parsed.success) {
      return ssoErrorResponse('sso.errors.invalidRequest', 'Invalid request', 400)
    }

    const requestedTenantId =
      typeof parsed.data.tenantId === 'string' && parsed.data.tenantId.trim()
        ? parsed.data.tenantId.trim()
        : null

    let serverTenantId: string | null = null
    try {
      const auth = await getAuthFromRequest(req)
      if (auth?.tenantId && typeof auth.tenantId === 'string') {
        serverTenantId = auth.tenantId
      }
    } catch {
      serverTenantId = null
    }

    if (serverTenantId && requestedTenantId && requestedTenantId !== serverTenantId) {
      const res = NextResponse.json({ hasSso: false })
      clearLegacyBindingCookie(res)
      return res
    }

    const effectiveTenantId = requestedTenantId ?? serverTenantId
    const container = await createRequestContainer()
    const hrdService = container.resolve<HrdService>('hrdService')
    const config = await hrdService.findActiveConfigByEmailDomain(parsed.data.email, {
      tenantId: effectiveTenantId,
    })

    if (!config) {
      const res = NextResponse.json({ hasSso: false })
      clearLegacyBindingCookie(res)
      return res
    }

    const domain = normalizeDomain(parsed.data.email.split('@')[1] ?? '')
    const binding = createInitiationBinding({
      configId: config.id,
      domain,
      tenantId: config.tenantId ?? effectiveTenantId ?? null,
      requestedTenantId: effectiveTenantId,
    })
    const initiationToken = encryptInitiationBinding(binding)

    const res = NextResponse.json({
      hasSso: true,
      configId: config.id,
      protocol: config.protocol,
      initiationToken,
    })

    if (!isDomainOwnershipVerificationDisabled() && isLegacyInitiationEnabled()) {
      res.cookies.set(SSO_HRD_BINDING_COOKIE, initiationToken, {
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        secure: process.env.NODE_ENV !== 'development',
        maxAge: 300,
      })
    }

    return res
  } catch (err) {
    logger.error('SSO HRD error', { err })
    return ssoErrorResponse('sso.errors.internal', 'Internal server error', 500)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'Home Realm Discovery',
  methods: {
    POST: {
      summary: 'Check if email domain has verified SSO configured',
      description:
        'Given an email address and optional tenant scope, determines if an active SSO configuration with verified domain ownership is eligible. Returns an initiation token bound to the resolved configuration, domain, and tenant scope.',
      tags: ['SSO'],
      requestBody: {
        contentType: 'application/json',
        schema: hrdRequestSchema,
      },
      responses: [
        { status: 200, description: 'HRD result' },
      ],
      errors: [
        { status: 400, description: 'Invalid request' },
      ],
    },
  },
}
