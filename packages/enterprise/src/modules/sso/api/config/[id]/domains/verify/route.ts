import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { SsoConfigService } from '../../../../../services/ssoConfigService'
import { ssoDomainVerifySchema } from '../../../../../data/validators'
import { resolveSsoAdminContext } from '../../../../admin-context'
import { handleSsoAdminApiError, ssoErrorResponse } from '../../../../error-handler'

type RouteContext = { params: Promise<{ id: string }> }

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: ['sso.config.manage'],
    rateLimit: { points: 10, duration: 60, keyPrefix: 'sso_domain_verify' },
  },
}

export async function POST(req: Request, ctx: RouteContext) {
  try {
    const { id } = await ctx.params
    const { scope } = await resolveSsoAdminContext(req)
    const parsed = ssoDomainVerifySchema.safeParse(await req.json().catch(() => null))
    if (!parsed.success) {
      return ssoErrorResponse('sso.errors.invalidRequest', 'Invalid request', 400, { details: parsed.error.flatten() })
    }
    const container = await createRequestContainer()
    const service = container.resolve<SsoConfigService>('ssoConfigService')
    const outcome = await service.verifyDomain(scope, id, parsed.data.domain, parsed.data.challengeVersion ?? null)
    return NextResponse.json(outcome)
  } catch (err) {
    return handleSsoAdminApiError(err, 'SSO Domain Verification API')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'SSO domain ownership verification',
  methods: {
    POST: {
      summary: 'Check the published DNS TXT record for a configured domain',
      description: 'Looks up the TXT record and, when it matches the current challenge, records the verified claim. A missing record, a mismatch or a DNS failure keeps the domain pending (`result`) so the check can be retried. Pass `challengeVersion` from the proof you published to reject a stale check after the challenge was rotated.',
      tags: ['SSO'],
      requestBody: { contentType: 'application/json', schema: ssoDomainVerifySchema },
      responses: [{ status: 200, description: 'Check result and current proof state' }],
      errors: [
        { status: 400, description: 'No challenge issued or invalid domain' },
        { status: 404, description: 'Config or domain not found' },
        { status: 409, description: 'Challenge changed, check already running, or the domain is verified elsewhere' },
      ],
    },
  },
}
