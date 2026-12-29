import { NextResponse } from 'next/server'
import { z } from 'zod'
import { EnforcementAudience } from '../../../../data/constants'
import type { MfaProviderRegistry } from '../../../../lib/mfa-provider-registry'
import type { MfaProviderSetup } from '../../../../lib/mfa-provider-interface'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../openapi'
import { listPortalActiveMethods } from '../_shared'
import {
  loadPortalPendingChallenge,
  loadPortalPendingEnrollment,
  mapPortalChallengeError,
  resolvePortalMfaPendingContext,
} from '../_pending'

const challengeResponseSchema = z.object({
  challengeId: z.string(),
  step: z.enum(['challenge', 'enroll']),
  flow: z.enum(['password', 'magic_link', 'invitation']),
  availableMethods: z.array(z.object({
    type: z.string(),
    label: z.string(),
    icon: z.string(),
    components: z.object({
      setup: z.string().optional(),
      list: z.string().optional(),
      details: z.string().optional(),
      challenge: z.string().optional(),
    }).optional(),
  })),
  allowRecoveryCode: z.boolean(),
})

const pendingErrorSchema = securityErrorSchema.extend({
  ok: z.literal(false),
  attemptsRemaining: z.number().int().optional(),
})

export const metadata = {
  GET: { requireAuth: false },
}

type ProviderDisplaySource = Pick<MfaProviderSetup, 'type' | 'label' | 'icon' | 'components'>

function toProviderDisplay({ type, label, icon, components }: ProviderDisplaySource) {
  return {
    type,
    label,
    icon,
    ...(components ? { components } : {}),
  }
}

function lastUsedTimestamp(value: Date | null | undefined): number {
  return value ? new Date(value).getTime() : 0
}

async function getChallengeResponse(req: Request): Promise<NextResponse> {
  const context = await resolvePortalMfaPendingContext(req, { mutation: false })
  if (context instanceof NextResponse) return context

  try {
    if (context.claims.step === 'enroll') {
      const pendingEnrollment = await loadPortalPendingEnrollment(context)
      if (pendingEnrollment instanceof NextResponse) return pendingEnrollment
      const allowedMethods = pendingEnrollment.policy?.isEnforced && pendingEnrollment.policy.allowedMethods?.length
        ? pendingEnrollment.policy.allowedMethods
        : null
      const providers = context.mfaService.getProviderDisplays(EnforcementAudience.PORTAL, allowedMethods)
      return NextResponse.json({
        challengeId: context.claims.challengeId,
        step: context.claims.step,
        flow: context.claims.flow,
        availableMethods: providers.map(toProviderDisplay),
        allowRecoveryCode: false,
      })
    }

    const challenge = await loadPortalPendingChallenge(context)
    if (challenge instanceof NextResponse) return challenge

    const providerDisplays = context.container
      .resolve<MfaProviderRegistry>('mfaProviderRegistry')
      .listForAudience(EnforcementAudience.PORTAL)
      .map(toProviderDisplay)

    const methods = (await listPortalActiveMethods(context))
      .slice()
      .sort((left, right) => lastUsedTimestamp(right.lastUsedAt) - lastUsedTimestamp(left.lastUsedAt))
    const methodTypes = Array.from(new Set(methods.map((method) => method.type)))
    const availableMethods = methodTypes
      .map((type) => providerDisplays.find((provider) => provider.type === type) ?? null)
      .filter((provider): provider is (typeof providerDisplays)[number] => provider !== null)
    const recoveryCodesRemaining = await context.mfaService.countRemainingRecoveryCodes(
      context.principal,
      context.tenantId,
    )

    return NextResponse.json({
      challengeId: context.claims.challengeId,
      step: context.claims.step,
      flow: context.claims.flow,
      availableMethods,
      allowRecoveryCode: recoveryCodesRemaining > 0,
    })
  } catch (error) {
    return await mapPortalChallengeError(error)
  }
}

export async function GET(req: Request) {
  const response = await getChallengeResponse(req)
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA sign-in challenge routes',
  methods: {
    GET: {
      summary: 'Describe the pending portal MFA sign-in challenge',
      description: 'Pending-authenticated via the httpOnly customer_mfa_pending cookie issued by the portal sign-in routes. For `step: "challenge"` returns every enrolled portal method, including methods the portal policy no longer allows for enrolment (most recently used first) and whether a recovery code can be used; for `step: "enroll"` returns the providers the portal policy allows.',
      responses: [{ status: 200, description: 'Pending challenge details', schema: challengeResponseSchema }],
      errors: [
        { status: 401, description: 'Pending sign-in missing, expired, tampered, or no longer valid for this user', schema: pendingErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable', schema: securityErrorSchema },
        { status: 410, description: 'Challenge already used, expired, exhausted, or invalidated', schema: pendingErrorSchema },
      ],
    },
  },
})
