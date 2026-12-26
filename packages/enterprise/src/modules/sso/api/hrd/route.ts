import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { ssoErrorResponse } from '../error-handler'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { HrdService } from '../../services/hrdService'
import { hrdRequestSchema } from '../../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isDomainOwnershipEnforced, isLegacyInitiationEnabled } from '../../lib/domain-ownership'
import { HRD_HANDOFF_COOKIE, HRD_HANDOFF_TTL_MS, issueHrdHandoff } from '../../lib/hrd-handoff'

const logger = createLogger('sso').child({ component: 'hrd' })

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request) {
  try {
    const body = await readPublicRequestJson(req)
    const parsed = hrdRequestSchema.safeParse(body)

    if (!parsed.success) {
      return ssoErrorResponse('sso.errors.invalidRequest', 'Invalid request', 400)
    }

    const container = await createRequestContainer()
    const hrdService = container.resolve<HrdService>('hrdService')

    if (!isDomainOwnershipEnforced()) {
      const config = await hrdService.findActiveConfigByEmailDomain(parsed.data.email)
      if (!config) {
        return NextResponse.json({ hasSso: false })
      }
      return NextResponse.json({
        hasSso: true,
        configId: config.id,
        protocol: config.protocol,
      })
    }

    const tenantId = parsed.data.tenantId ?? null
    const match = await hrdService.findVerifiedConfigByEmailDomain(parsed.data.email, tenantId)
    if (!match) {
      return NextResponse.json({ hasSso: false })
    }

    const handoff = issueHrdHandoff({ configId: match.config.id, domain: match.domain, tenantId })
    const res = NextResponse.json({
      hasSso: true,
      configId: match.config.id,
      protocol: match.config.protocol,
      handoff,
    })
    if (isLegacyInitiationEnabled()) {
      res.cookies.set(HRD_HANDOFF_COOKIE, handoff, {
        httpOnly: true,
        path: '/api/sso/initiate',
        sameSite: 'lax',
        secure: process.env.NODE_ENV !== 'development',
        maxAge: Math.floor(HRD_HANDOFF_TTL_MS / 1000),
      })
    }
    return res
  } catch (err) {
    if (err instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ error: 'payload_too_large' }, { status: 413 })
    logger.error('SSO HRD error', { err })
    return ssoErrorResponse('sso.errors.internal', 'Internal server error', 500)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'Home Realm Discovery',
  methods: {
    POST: {
      summary: 'Check if email domain has SSO configured',
      description: 'Given an email address (and the optional tenant selected on the login page), determines whether an active SSO configuration owns a DNS-verified claim for the email domain. On a match the response carries a short-lived signed `handoff` that `GET /api/sso/initiate` requires. Unverified, ambiguous, out-of-scope and unknown domains all answer `hasSso: false`. With `OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION=true` the pre-verification behavior applies.',
      tags: ['SSO'],
      requestBody: {
        contentType: 'application/json',
        schema: hrdRequestSchema,
      },
      responses: [
        { status: 200, description: 'HRD result' },
      ],
      errors: [
        { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeErrorSchema },
        { status: 400, description: 'Invalid request' },
      ],
    },
  },
}
