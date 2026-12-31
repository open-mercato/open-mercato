import { NextResponse } from 'next/server'
import { z } from 'zod'
import { sudoChallengeVerifySchema } from '../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../openapi'
import { securityApiError } from '../../i18n'
import { mapSudoError, resolveSudoContext } from '../_shared'
import { checkSudoVerifyRateLimit, resetSudoVerifyRateLimit } from '../../../lib/sudo-verify-rate-limit'

const verifyResponseSchema = z.object({
  sudoToken: z.string(),
  expiresAt: z.string(),
})

export const metadata = {
  POST: { requireAuth: true },
}

export async function POST(req: Request) {
  const context = await resolveSudoContext(req, { validateSuperAdminSelection: false })
  if (context instanceof NextResponse) return context

  const rateLimitPrincipal = { tenantId: context.auth.tenantId, userId: context.auth.sub }
  const rateLimitError = await checkSudoVerifyRateLimit(rateLimitPrincipal)
  if (rateLimitError) return rateLimitError

  let body: unknown
  try {
    body = await req.json()
  } catch {
    body = {}
  }

  const parsed = sudoChallengeVerifySchema.safeParse(body)
  if (!parsed.success) {
    return securityApiError(400, 'Invalid payload', { issues: parsed.error.issues })
  }

  try {
    const result = await context.sudoChallengeService.verify(
      parsed.data.sessionId,
      parsed.data.methodType,
      parsed.data.payload,
      {
        expectedUserId: context.auth.sub,
        tenantId: context.auth.tenantId,
        organizationId: context.organizationId,
        targetIdentifier: parsed.data.targetIdentifier,
      },
      req,
    )
    await resetSudoVerifyRateLimit(rateLimitPrincipal)
    return NextResponse.json({
      sudoToken: result.sudoToken,
      expiresAt: result.expiresAt.toISOString(),
    })
  } catch (error) {
    return await mapSudoError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Sudo verification routes',
  methods: {
    POST: {
      summary: 'Verify a sudo challenge',
      requestBody: {
        contentType: 'application/json',
        schema: sudoChallengeVerifySchema,
      },
      responses: [
        { status: 200, description: 'Sudo token issued', schema: verifyResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized or verification failed', schema: securityErrorSchema },
        { status: 403, description: 'Forbidden', schema: securityErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: securityErrorSchema },
        { status: 429, description: 'Too many verification attempts', schema: securityErrorSchema },
      ],
    },
  },
})
