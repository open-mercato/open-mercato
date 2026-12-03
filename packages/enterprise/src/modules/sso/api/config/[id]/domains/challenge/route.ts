import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { SsoConfigService } from '../../../../../services/ssoConfigService'
import { ssoDomainChallengeSchema } from '../../../../../data/validators'
import { resolveSsoAdminContext } from '../../../../admin-context'
import { handleSsoAdminApiError, ssoErrorResponse } from '../../../../error-handler'

type RouteContext = { params: Promise<{ id: string }> }

export const metadata = {
  POST: {
    requireAuth: true,
    requireFeatures: ['sso.config.manage'],
    rateLimit: { points: 20, duration: 60, keyPrefix: 'sso_domain_challenge' },
  },
}

export async function POST(req: Request, ctx: RouteContext) {
  try {
    const { id } = await ctx.params
    const { scope } = await resolveSsoAdminContext(req)
    const parsed = ssoDomainChallengeSchema.safeParse(await req.json().catch(() => null))
    if (!parsed.success) {
      return ssoErrorResponse('sso.errors.invalidRequest', 'Invalid request', 400, { details: parsed.error.flatten() })
    }
    const container = await createRequestContainer()
    const service = container.resolve<SsoConfigService>('ssoConfigService')
    const verification = await service.issueDomainChallenge(scope, id, parsed.data.domain)
    return NextResponse.json({ verification })
  } catch (err) {
    return handleSsoAdminApiError(err, 'SSO Domain Verification API')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'SSO domain ownership challenge',
  methods: {
    POST: {
      summary: 'Issue (or rotate) the DNS TXT challenge for a configured domain',
      description: 'Returns the TXT record name and value the domain owner must publish. Re-issuing rotates the value and invalidates the previous one. A verified domain is returned unchanged.',
      tags: ['SSO'],
      requestBody: { contentType: 'application/json', schema: ssoDomainChallengeSchema },
      responses: [{ status: 200, description: 'Current proof state including the TXT record to publish' }],
      errors: [
        { status: 400, description: 'Invalid domain' },
        { status: 404, description: 'Config or domain not found' },
      ],
    },
  },
}
