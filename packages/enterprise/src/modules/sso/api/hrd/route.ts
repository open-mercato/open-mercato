<<<<<<< HEAD
=======
import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  readPublicRequestText,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  enforceIpRateLimit,
  RATE_LIMIT_FALLBACK_KEY,
  rateLimitErrorSchema,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
>>>>>>> ca6fb5ea83 (fix(forms, checkout, attachments, sso): reject malformed anonymous input and redact forms runtime errors (#13973) (#14575))
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { ssoErrorResponse } from '../error-handler'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { HrdService } from '../../services/hrdService'
import { hrdRequestSchema } from '../../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isDomainOwnershipEnforced, isLegacyInitiationEnabled } from '../../lib/domain-ownership'
import { HRD_HANDOFF_COOKIE, HRD_HANDOFF_TTL_MS, issueHrdHandoff } from '../../lib/hrd-handoff'

const logger = createLogger('sso').child({ component: 'hrd' })

const ssoHrdIpRateLimitConfig = readEndpointRateLimitConfig('SSO_HRD', {
  points: 60,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'sso-hrd',
})

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request) {
  const rateLimitResponse = await enforceIpRateLimit(req, ssoHrdIpRateLimitConfig, {
    fallbackKey: RATE_LIMIT_FALLBACK_KEY,
    telemetryModule: 'sso',
    telemetryCode: 'sso.hrd_rate_limit_failed',
  })
  if (rateLimitResponse) return rateLimitResponse

  try {
<<<<<<< HEAD
    const body = await req.json()
=======
    const rawBody = await readPublicRequestText(req)
    const body = await readJsonSafe<unknown>(rawBody, null)
>>>>>>> ca6fb5ea83 (fix(forms, checkout, attachments, sso): reject malformed anonymous input and redact forms runtime errors (#13973) (#14575))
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
    logger.error('SSO HRD error', { err })
    try {
      getTelemetryRuntime()?.reportError(err, { module: 'sso', code: 'sso.hrd_failed' })
    } catch (telemetryError) {
      logger.warn('SSO HRD telemetry reporting failed', { err: telemetryError })
    }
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
<<<<<<< HEAD
        { status: 400, description: 'Invalid request' },
=======
        { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeErrorSchema },
        { status: 400, description: 'Invalid request', schema: z.object({ error: z.string() }) },
        { status: 429, description: 'Too many requests', schema: rateLimitErrorSchema },
>>>>>>> ca6fb5ea83 (fix(forms, checkout, attachments, sso): reject malformed anonymous input and redact forms runtime errors (#13973) (#14575))
      ],
    },
  },
}
