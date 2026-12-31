import { NextResponse } from 'next/server'
import { z } from 'zod'
import { mfaChallengeIdSchema } from '../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../openapi'
import { securityApiError } from '../../i18n'
import { mapMfaError, resolveMfaRequestContext } from '../_shared'

const querySchema = z.object({
  challengeId: mfaChallengeIdSchema,
})

const responseSchema = z.object({
  ok: z.literal(true),
  challengeId: z.string(),
  availableMethods: z.array(z.object({
    type: z.string(),
    label: z.string(),
    icon: z.string(),
  })),
})

export const metadata = {
  GET: { requireAuth: true, rateLimit: { points: 20, duration: 60, keyPrefix: 'security_mfa_challenge' } },
}

export async function GET(req: Request) {
  const context = await resolveMfaRequestContext(req, { pendingMfaCompletion: true })
  if (context instanceof NextResponse) return context

  if (context.auth.mfa_pending !== true) {
    return securityApiError(403, 'MFA pending token is required.')
  }

  const query = querySchema.safeParse({ challengeId: new URL(req.url).searchParams.get('challengeId') })
  if (!query.success) {
    return securityApiError(400, 'Invalid query parameters')
  }

  try {
    const challenge = await context.mfaVerificationService.describeChallenge(query.data.challengeId, { userId: context.auth.sub })
    return NextResponse.json({
      ok: true,
      challengeId: challenge.challengeId,
      availableMethods: challenge.availableMethods,
    })
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'MFA challenge lookup',
  methods: {
    GET: {
      summary: 'Describe a pending login MFA challenge',
      description: 'Returns the methods available for an outstanding login MFA challenge. Requires the MFA-pending token issued by a login path (password or SSO).',
      query: querySchema,
      responses: [{ status: 200, description: 'Pending challenge methods', schema: responseSchema }],
      errors: [
        { status: 400, description: 'Missing or invalid challenge ID, or expired challenge', schema: securityErrorSchema },
        { status: 403, description: 'Pending MFA context required', schema: securityErrorSchema },
        { status: 404, description: 'Challenge not found', schema: securityErrorSchema },
      ],
    },
  },
})
