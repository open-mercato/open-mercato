import { NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { ssoDomainReleaseSchema } from '../../../../../data/validators'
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
    const rateLimitError = await checkSsoDomainRateLimit(container, req, scope, id, 'release')
    if (rateLimitError) return rateLimitError

    const body = await req.json()
    const parsed = ssoDomainReleaseSchema.safeParse(body)
    if (!parsed.success) {
      return ssoErrorResponse('sso.errors.invalidRequest', 'Invalid request', 400, { details: parsed.error.flatten() })
    }

    const proofService = container.resolve<SsoDomainProofService>('ssoDomainProofService')
    const result = await proofService.releaseClaimBySuperAdmin(
      scope,
      id,
      parsed.data.domain,
      parsed.data.reason,
      { expectedUpdatedAt: readOptimisticLockExpected(req) },
    )

    return NextResponse.json(result)
  } catch (err) {
    return handleSsoAdminApiError(err, 'SSO Domain Release API')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'SSO',
  summary: 'Release Verified SSO Domain Claim (Super Admin)',
  methods: {
    POST: {
      summary: 'Audited platform-operator release of a verified SSO domain ownership claim',
      tags: ['SSO'],
      requestBody: { contentType: 'application/json', schema: ssoDomainReleaseSchema },
      responses: [{ status: 200, description: 'Domain claim released' }],
      errors: [
        { status: 400, description: 'Invalid input or missing reason' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Forbidden — super-admin authority required' },
        { status: 404, description: 'Config or active proof not found' },
        { status: 409, description: 'Optimistic lock conflict' },
        { status: 429, description: 'Rate limit exceeded' },
      ],
    },
  },
}
