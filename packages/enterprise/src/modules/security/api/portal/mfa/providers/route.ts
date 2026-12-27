import { NextResponse } from 'next/server'
import { z } from 'zod'
import { EnforcementAudience } from '../../../../data/constants'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../openapi'
import { mapMfaError } from '../../../mfa/_shared'
import { loadPortalPendingEnrollment, mapPortalChallengeError, resolvePortalMfaEnrollmentContext } from '../_pending'

const providersResponseSchema = z.object({
  providers: z.array(z.object({
    type: z.string(),
    label: z.string(),
    icon: z.string(),
    allowMultiple: z.boolean(),
    components: z.object({
      setup: z.string().optional(),
      list: z.string().optional(),
      details: z.string().optional(),
      challenge: z.string().optional(),
    }).optional(),
  })),
  policy: z.object({
    enforced: z.boolean(),
    allowedMethods: z.array(z.string()).nullable(),
    deadline: z.string().nullable(),
  }),
})

const pendingErrorSchema = securityErrorSchema.extend({
  ok: z.literal(false).optional(),
})

export const metadata = {
  GET: { requireAuth: false },
}

export async function GET(req: Request) {
  const enrollment = await resolvePortalMfaEnrollmentContext(req, {
    mutation: false,
    requireManageFeature: true,
    allowGraceEnrollment: true,
  })
  if (enrollment instanceof NextResponse) return enrollment
  const { context } = enrollment
  const organizationId = context.organizationId ?? undefined

  try {
    let policy
    if (enrollment.mode === 'pending') {
      const pendingEnrollment = await loadPortalPendingEnrollment(enrollment.context)
      if (pendingEnrollment instanceof NextResponse) return pendingEnrollment
      policy = pendingEnrollment.policy
    } else {
      policy = await context.mfaEnforcementService.resolveEffectivePolicy(
        context.tenantId,
        organizationId,
        EnforcementAudience.PORTAL,
      )
    }
    const enforced = policy?.isEnforced === true
    const allowedMethods = enforced && policy?.allowedMethods?.length ? policy.allowedMethods : null
    const providers = context.mfaService.getProviderDisplays(EnforcementAudience.PORTAL, allowedMethods)
    return NextResponse.json({
      providers,
      policy: {
        enforced,
        allowedMethods,
        deadline: enforced && policy?.enforcementDeadline ? new Date(policy.enforcementDeadline).toISOString() : null,
      },
    })
  } catch (error) {
    return enrollment.mode === 'pending' ? await mapPortalChallengeError(error) : await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA provider routes',
  methods: {
    GET: {
      summary: 'List MFA providers available to the signed-in customer user',
      description: 'Customer-authenticated with the portal.security.mfa.manage customer feature, or pending-authenticated during forced enrolment (`step: "enroll"` customer_mfa_pending cookie, no feature required). Returns the providers allowed for the portal audience and the effective portal enforcement policy.',
      responses: [{ status: 200, description: 'Available portal MFA providers and policy', schema: providersResponseSchema }],
      errors: [
        { status: 401, description: 'Customer authentication or an enrolment-step pending sign-in required', schema: securityErrorSchema },
        { status: 403, description: 'Missing portal.security.mfa.manage', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable', schema: securityErrorSchema },
        { status: 410, description: 'Enrolment sign-in already used, expired, or invalidated', schema: pendingErrorSchema },
      ],
    },
  },
})
