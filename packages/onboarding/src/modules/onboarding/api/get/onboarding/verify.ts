import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { onboardingVerifySchema } from '@open-mercato/onboarding/modules/onboarding/data/validators'
import { screenOnboardingJurisdiction } from '@open-mercato/onboarding/modules/onboarding/lib/jurisdiction-screening'
import {
  redirectToLogin,
  redirectToPreparing,
  redirectToVerify,
  redirectWithStatus,
} from '@open-mercato/onboarding/modules/onboarding/lib/verify-redirects'
import { resolveVerifyRedirectBaseUrl } from '@open-mercato/onboarding/modules/onboarding/lib/verify-base-url'
import { resolveOnboardingVerifyTokenState } from '@open-mercato/onboarding/modules/onboarding/lib/verify-provisioning'
import { runOnboardingIdentity } from '../../../lib/tenant-continuation'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'

export const metadata = {
  path: '/onboarding/onboarding/verify',
  GET: {
    requireAuth: false,
  },
}

export function GET(req: Request) {
  return runOnboardingIdentity(() => handleGet(req))
}

async function handleGet(req: Request) {
  if (parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') !== true) {
    return NextResponse.json({ ok: false, error: 'Self-service onboarding is disabled.' }, { status: 404 })
  }
  const url = new URL(req.url)
  const baseUrlResult = resolveVerifyRedirectBaseUrl(req)
  if (!baseUrlResult.ok) {
    if (baseUrlResult.redirectOrigin) {
      return redirectWithStatus(baseUrlResult.redirectOrigin, baseUrlResult.status)
    }
    return NextResponse.json(
      { ok: false, error: baseUrlResult.message },
      { status: baseUrlResult.httpStatus },
    )
  }
  const baseUrl = baseUrlResult.baseUrl
  const token = url.searchParams.get('token') ?? ''
  const parsed = onboardingVerifySchema.safeParse({ token })
  if (!parsed.success) {
    return redirectWithStatus(baseUrl, 'invalid')
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const resolution = await resolveOnboardingVerifyTokenState(em, parsed.data.token)

  switch (resolution.kind) {
    case 'invalid':
      return redirectWithStatus(baseUrl, 'invalid')
    case 'preparing':
      if (!resolution.tenantId) return redirectToVerify(baseUrl, parsed.data.token)
      return redirectToPreparing(baseUrl, resolution.tenantId, resolution.requestId)
    case 'login':
      return redirectToLogin(baseUrl, resolution.tenantId)
    case 'pending': {
      const screening = await screenOnboardingJurisdiction({
        email: resolution.request.email,
        phase: 'verify',
      })
      if (!screening.allowed) {
        return new NextResponse(screening.message, {
          status: screening.status,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            ...screening.headers,
          },
        })
      }
      return redirectToVerify(baseUrl, parsed.data.token)
    }
  }
}

export default GET

const onboardingTag = 'Onboarding'

const onboardingVerifyQuerySchema = z.object({
  token: onboardingVerifySchema.shape.token,
})

const onboardingVerifyDoc: OpenApiMethodDoc = {
  summary: 'Verify onboarding token',
  description: 'Validates the onboarding verification link token. Pending requests redirect to `/onboarding/verify` where the verified email owner confirms their details and chooses a password; already-provisioned or processing requests redirect to workspace preparation or tenant login.',
  tags: [onboardingTag],
  query: onboardingVerifyQuerySchema,
  responses: [
    { status: 307, description: 'Redirect to onboarding verification confirmation, preparation, login, or status error' },
  ],
  errors: [
    { status: 403, description: 'Pending verification blocked by operator jurisdiction screening policy (plain-text English notice)' },
    { status: 503, description: 'Jurisdiction screening policy is misconfigured or unavailable (plain-text English notice)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: onboardingTag,
  summary: 'Onboarding verification redirect',
  methods: {
    GET: onboardingVerifyDoc,
  },
}
