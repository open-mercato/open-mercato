import { NextResponse } from 'next/server'
import { z } from 'zod'
import { PrincipalType } from '../../../../data/constants'
import { portalMfaPrepareRequestSchema } from '../../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../openapi'
import { securityApiError } from '../../../i18n'
import { readJsonRecord } from '../../../mfa/_shared'
import { buildPortalMfaRuntimeContext } from '../_shared'
import {
  loadPortalPendingChallenge,
  mapPortalChallengeError,
  portalMfaSignInExpired,
  resolvePortalMfaPendingContext,
} from '../_pending'

const prepareResponseSchema = z.object({
  ok: z.literal(true),
  clientData: z.record(z.string(), z.unknown()).optional(),
})

const pendingErrorSchema = securityErrorSchema.extend({
  ok: z.literal(false),
})

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request) {
  const context = await resolvePortalMfaPendingContext(req, { mutation: true, step: 'challenge' })
  if (context instanceof NextResponse) return context

  const parsed = portalMfaPrepareRequestSchema.safeParse(await readJsonRecord(req))
  if (!parsed.success) return securityApiError(400, 'Invalid payload', { ok: false, issues: parsed.error.issues })
  if (parsed.data.challengeId !== context.claims.challengeId) return portalMfaSignInExpired()

  try {
    const challenge = await loadPortalPendingChallenge(context)
    if (challenge instanceof NextResponse) return challenge

    const prepared = await context.mfaVerificationService.prepareChallenge(
      parsed.data.challengeId,
      parsed.data.methodType,
      await buildPortalMfaRuntimeContext(context, req),
      { userId: context.claims.sub, principalType: PrincipalType.CUSTOMER_USER },
    )
    return NextResponse.json({ ok: true, ...(prepared.clientData ? { clientData: prepared.clientData } : {}) })
  } catch (error) {
    return await mapPortalChallengeError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA sign-in challenge routes',
  methods: {
    POST: {
      summary: 'Prepare a portal MFA sign-in challenge for a method',
      description: 'Pending-authenticated (`step: "challenge"` customer_mfa_pending cookie). Returns provider client data such as passkey assertion options; TOTP returns none.',
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaPrepareRequestSchema,
      },
      responses: [{ status: 200, description: 'Challenge prepared', schema: prepareResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid payload or unknown provider', schema: securityErrorSchema },
        { status: 401, description: 'Pending sign-in missing, expired, tampered, or not in the challenge step', schema: pendingErrorSchema },
        { status: 403, description: 'Cross-site request or method not allowed by the portal policy', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable or method not enrolled', schema: securityErrorSchema },
        { status: 410, description: 'Challenge already used, expired, exhausted, or invalidated', schema: pendingErrorSchema },
        { status: 429, description: 'Too many requests', schema: securityErrorSchema },
      ],
    },
  },
})
