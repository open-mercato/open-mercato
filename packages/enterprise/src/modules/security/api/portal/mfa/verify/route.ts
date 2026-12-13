import { NextResponse } from 'next/server'
import { z } from 'zod'
import { PrincipalType } from '../../../../data/constants'
import { portalMfaVerifyRequestSchema } from '../../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../openapi'
import { securityApiError } from '../../../i18n'
import { readJsonRecord } from '../../../mfa/_shared'
import { buildPortalMfaRuntimeContext, PORTAL_MFA_TOO_MANY_FAILURES_MESSAGE } from '../_shared'
import {
  PORTAL_MFA_INVALID_CODE_MESSAGE,
  completePortalMfaSignIn,
  loadPortalPendingChallenge,
  mapPortalChallengeError,
  portalMfaChallengeGone,
  portalMfaFailurePrincipal,
  portalMfaSignInExpired,
  readPortalAttemptsRemaining,
  resolvePortalMfaPendingContext,
} from '../_pending'

const sessionResponseSchema = z.object({
  ok: z.literal(true),
  user: z.object({
    id: z.string(),
    email: z.string(),
    displayName: z.string().nullable(),
    emailVerified: z.boolean(),
  }),
  resolvedFeatures: z.array(z.string()),
  redirect: z.string(),
})

const enrollContinuationSchema = z.object({
  ok: z.literal(true),
  mfa_required: z.literal(true),
  mfa_step: z.literal('enroll'),
  challenge_id: z.string(),
  available_methods: z.array(z.object({ type: z.string(), label: z.string(), icon: z.string() })),
  redirect: z.string(),
})

const pendingErrorSchema = securityErrorSchema.extend({
  ok: z.literal(false),
  attemptsRemaining: z.number().int().optional(),
})

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request) {
  const context = await resolvePortalMfaPendingContext(req, { mutation: true, step: 'challenge' })
  if (context instanceof NextResponse) return context

  const parsed = portalMfaVerifyRequestSchema.safeParse(await readJsonRecord(req))
  if (!parsed.success) return securityApiError(400, 'Invalid payload', { ok: false, issues: parsed.error.issues })
  if (parsed.data.challengeId !== context.claims.challengeId) return portalMfaSignInExpired()

  const failurePrincipal = portalMfaFailurePrincipal(context)
  if (await context.failureLimiter.isExhausted(failurePrincipal)) {
    return securityApiError(429, PORTAL_MFA_TOO_MANY_FAILURES_MESSAGE, { ok: false })
  }

  try {
    const challenge = await loadPortalPendingChallenge(context)
    if (challenge instanceof NextResponse) return challenge

    const verified = await context.mfaVerificationService.verifyChallenge(
      parsed.data.challengeId,
      parsed.data.methodType,
      parsed.data.payload,
      await buildPortalMfaRuntimeContext(context, req),
      { userId: context.claims.sub, principalType: PrincipalType.CUSTOMER_USER },
    )
    if (!verified) {
      await context.failureLimiter.recordFailure(failurePrincipal)
      const attemptsRemaining = await readPortalAttemptsRemaining(context)
      if (attemptsRemaining <= 0) return portalMfaChallengeGone({ attemptsRemaining: 0 })
      return securityApiError(401, PORTAL_MFA_INVALID_CODE_MESSAGE, { ok: false, attemptsRemaining })
    }

    return await completePortalMfaSignIn(context, challenge, req)
  } catch (error) {
    return await mapPortalChallengeError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA sign-in challenge routes',
  methods: {
    POST: {
      summary: 'Verify the portal MFA sign-in challenge and start the customer session',
      description: 'Pending-authenticated (`step: "challenge"` customer_mfa_pending cookie). On success the challenge is consumed (single use), the pending cookie is cleared and the customer session cookies are issued — unless the effective portal policy is overdue and none of the enrolled methods is in its `allowedMethods`, in which case a `step: "enroll"` pending cookie and challenge replace the spent one and the body carries `mfa_step: "enroll"` with the setup-page `redirect`. Failures count against the challenge attempt cap and the per-principal failure limiter.',
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaVerifyRequestSchema,
      },
      responses: [{ status: 200, description: 'Second factor verified; customer session issued, or the forced-enrolment continuation when only methods outside an overdue portal policy are enrolled', schema: z.union([sessionResponseSchema, enrollContinuationSchema]) }],
      errors: [
        { status: 400, description: 'Invalid payload or unknown provider', schema: securityErrorSchema },
        { status: 401, description: 'Invalid code (with attemptsRemaining), or pending sign-in missing, expired, tampered, or no longer valid for this user', schema: pendingErrorSchema },
        { status: 403, description: 'Cross-site request or method not allowed by the portal policy', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable or method not enrolled', schema: securityErrorSchema },
        { status: 410, description: 'Challenge already used, expired, exhausted, or invalidated', schema: pendingErrorSchema },
        { status: 429, description: 'Too many requests or too many failed second-factor attempts', schema: pendingErrorSchema },
      ],
    },
  },
})
