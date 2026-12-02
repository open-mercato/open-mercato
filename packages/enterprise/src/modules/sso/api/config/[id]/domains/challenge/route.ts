import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { ssoDomainChallengeSchema } from '../../../../../data/validators'
import { SsoDomainProofService } from '../../../../../services/ssoDomainProofService'
import { resolveSsoAdminContext } from '../../../../admin-context'
import { checkSsoDomainRateLimit } from '../../../../domain-rate-limit'
import { handleSsoAdminApiError, ssoErrorResponse } from '../../../../error-handler'

type RouteContext = { params: Promise<{ id: string }> }

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['sso.config.manage'] },
}

export async function POST(req: Request, ctx: RouteContext) {
  try {
    const { id } = await ctx.params
    const { scope } = await resolveSsoAdminContext(req)
    const container = await createRequestContainer()
    const rateLimitError = await checkSsoDomainRateLimit(container, req, scope, id, 'challenge')
    if (rateLimitError) return rateLimitError

    const body = await req.json()
    const parsed = ssoDomainChallengeSchema.safeParse(body)
    if (!parsed.success) {
      return ssoErrorResponse('sso.errors.invalidRequest', 'Invalid request', 400, { details: parsed.error.flatten() })
    }

    const proofService = container.resolve<SsoDomainProofService>('ssoDomainProofService')
    const result = await proofService.issueChallenge(scope, id, parsed.data.domain, {
      expectedUpdatedAt: readOptimisticLockExpected(req),
    })

    return NextResponse.json(result)
  } catch (err) {
    return handleSsoAdminApiError(err, 'SSO Domain Challenge API')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'Issue SSO Domain Verification Challenge',
  methods: {
    POST: {
      summary: 'Generate or renew a DNS TXT ownership challenge for a configured domain',
      tags: ['SSO'],
      requestBody: { contentType: 'application/json', schema: ssoDomainChallengeSchema },
      responses: [{ status: 200, description: 'Challenge issued with DNS TXT instructions' }],
      errors: [
        { status: 400, description: 'Invalid domain' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Forbidden' },
        { status: 404, description: 'Config or domain not found' },
        { status: 409, description: 'Optimistic lock conflict' },
        { status: 429, description: 'Rate limit exceeded' },
      ],
    },
  },
}
