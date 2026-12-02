import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { ssoDomainVerifySchema } from '../../../../../data/validators'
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
    const rateLimitError = await checkSsoDomainRateLimit(container, req, scope, id, 'verify')
    if (rateLimitError) return rateLimitError

    const body = await req.json()
    const parsed = ssoDomainVerifySchema.safeParse(body)
    if (!parsed.success) {
      return ssoErrorResponse('sso.errors.invalidRequest', 'Invalid request', 400, { details: parsed.error.flatten() })
    }

    const proofService = container.resolve<SsoDomainProofService>('ssoDomainProofService')
    const result = await proofService.verifyChallenge(scope, id, parsed.data.domain, {
      expectedUpdatedAt: readOptimisticLockExpected(req),
    })

    return NextResponse.json(result)
  } catch (err) {
    return handleSsoAdminApiError(err, 'SSO Domain Verify API')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'Verify SSO Domain DNS TXT Proof',
  methods: {
    POST: {
      summary: 'Check the published DNS TXT record and atomically record verified ownership on match',
      tags: ['SSO'],
      requestBody: { contentType: 'application/json', schema: ssoDomainVerifySchema },
      responses: [{ status: 200, description: 'Verification check result and current proof state' }],
      errors: [
        { status: 400, description: 'Invalid domain or missing challenge' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Forbidden' },
        { status: 404, description: 'Config or domain not found' },
        { status: 409, description: 'Conflict — domain already verified, stale proof, or check in progress' },
        { status: 429, description: 'Rate limit exceeded' },
      ],
    },
  },
}
