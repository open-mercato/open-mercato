import { NextResponse } from 'next/server'
import { z } from 'zod'
import { mfaChallengeIdSchema } from '../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../openapi'
import { securityApiError } from '../../i18n'
import { issueVerifiedMfaToken, mapMfaError, readJsonRecord, readString, resolveMfaRequestContext, setAuthCookie } from '../_shared'

const MFA_CHALLENGE_GONE_MESSAGE = 'This sign-in attempt is no longer valid. Please sign in again.'
const MFA_TOO_MANY_FAILURES_MESSAGE = 'Too many failed attempts. Try again later.'

const requestSchema = z.object({
  code: z.string().trim().min(1),
  challengeId: mfaChallengeIdSchema.optional(),
})

const responseSchema = z.object({
  ok: z.literal(true),
  token: z.string(),
  redirect: z.string(),
})

const recoveryErrorSchema = securityErrorSchema.extend({
  attemptsRemaining: z.number().int().optional(),
})

export const metadata = {
  POST: { requireAuth: true, rateLimit: { points: 10, duration: 60, keyPrefix: 'security_mfa_recovery' } },
}

export async function POST(req: Request) {
  const context = await resolveMfaRequestContext(req)
  if (context instanceof NextResponse) return context

  if (context.auth.mfa_pending !== true) {
    return securityApiError(403, 'MFA pending token is required.')
  }

  const body = await readJsonRecord(req)
  const code = readString(body.code)
  if (!code) {
    return securityApiError(400, 'code is required.')
  }

  let bodyChallengeId: string | null = null
  if (body.challengeId !== undefined) {
    const parsedChallengeId = mfaChallengeIdSchema.safeParse(body.challengeId)
    if (!parsedChallengeId.success) {
      return securityApiError(400, 'Invalid payload')
    }
    bodyChallengeId = parsedChallengeId.data
  }

  let tokenChallengeId: string | null = null
  if (context.auth.mfa_challenge_id !== undefined) {
    const parsedTokenChallengeId = mfaChallengeIdSchema.safeParse(context.auth.mfa_challenge_id)
    if (!parsedTokenChallengeId.success) {
      return securityApiError(410, MFA_CHALLENGE_GONE_MESSAGE, { attemptsRemaining: 0 })
    }
    tokenChallengeId = parsedTokenChallengeId.data
  }
  if (tokenChallengeId && bodyChallengeId && tokenChallengeId !== bodyChallengeId) {
    return securityApiError(410, MFA_CHALLENGE_GONE_MESSAGE, { attemptsRemaining: 0 })
  }

  const challengeId = tokenChallengeId ?? bodyChallengeId
  const actorTenantId = typeof context.auth.actorTenantId === 'string'
    ? context.auth.actorTenantId
    : (context.auth.tenantId ?? null)

  try {
<<<<<<< HEAD
    const verified = await context.mfaVerificationService.verifyRecoveryCode(context.auth.sub, code)
    if (!verified) {
      return securityApiError(401, 'Invalid recovery code.')
=======
    const result = await context.mfaVerificationService.verifyStaffRecoveryChallenge(context.auth.sub, code, {
      challengeId,
      tenantId: actorTenantId,
      sessionId: typeof context.auth.sid === 'string' ? context.auth.sid : null,
    })
    if (result.status === 'gone') {
      return securityApiError(410, MFA_CHALLENGE_GONE_MESSAGE, { attemptsRemaining: 0 })
    }
    if (result.status === 'locked') {
      return securityApiError(429, MFA_TOO_MANY_FAILURES_MESSAGE, { attemptsRemaining: 0 })
    }
    if (result.status === 'invalid') {
      if (result.attemptsRemaining <= 0) {
        return securityApiError(410, MFA_CHALLENGE_GONE_MESSAGE, { attemptsRemaining: 0 })
      }
      return securityApiError(401, 'Invalid recovery code.', { attemptsRemaining: result.attemptsRemaining })
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
    }

    const methods = await context.mfaService.getUserMethods(context.auth.sub)
    const token = issueVerifiedMfaToken(context.auth, methods.map((method) => method.type))
    const response = NextResponse.json({ ok: true, token, redirect: '/backend' })
    setAuthCookie(response, token)
    return response
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'MFA recovery routes',
  methods: {
    POST: {
      summary: 'Verify MFA recovery code during login flow',
      requestBody: {
        contentType: 'application/json',
        schema: requestSchema,
      },
      responses: [{ status: 200, description: 'Recovery challenge verified', schema: responseSchema }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: securityErrorSchema },
        { status: 401, description: 'Invalid recovery code', schema: recoveryErrorSchema },
        { status: 403, description: 'Pending MFA context required', schema: securityErrorSchema },
        { status: 410, description: 'Challenge already used, expired, or exhausted', schema: recoveryErrorSchema },
        { status: 429, description: 'Too many failed verification attempts', schema: recoveryErrorSchema },
      ],
    },
  },
})
