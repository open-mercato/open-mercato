import { NextResponse } from 'next/server'
import { z } from 'zod'
import { EnforcementAudience } from '../../../../../data/constants'
import type { MfaEnforcementPolicy } from '../../../../../data/entities'
import { portalMfaConfirmRequestSchema, portalMfaSetupRequestSchema } from '../../../../../data/validators'
import type { MfaEnforcementService } from '../../../../../services/MfaEnforcementService'
import { filterMethodsByPolicy, isMethodAllowedByPolicy } from '../../../../../services/PortalMfaGate'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../openapi'
import { securityApiError } from '../../../../i18n'
import { mapMfaError, readJsonRecord, readString } from '../../../../mfa/_shared'
import {
  buildPortalMfaRuntimeContext,
  enforcePortalReauth,
  listPortalActiveMethods,
  revokeOtherPortalSessions,
  type PortalMfaCustomerContext,
} from '../../_shared'
import {
  PORTAL_MFA_METHOD_NOT_ALLOWED_MESSAGE,
  completePortalMfaSignIn,
  loadPortalPendingEnrollment,
  mapPortalChallengeError,
  portalMfaChallengeGone,
  resolvePortalMfaEnrollmentContext,
  type PortalMfaEnrollmentContext,
  type PortalMfaPendingContext,
} from '../../_pending'

const paramsSchema = z.object({
  providername: z.string().min(1),
})

const setupResponseSchema = z.object({
  providerType: z.string(),
  setupId: z.string(),
  clientData: z.record(z.string(), z.unknown()),
})

const confirmResponseSchema = z.object({
  ok: z.literal(true),
  recoveryCodes: z.array(z.string()).optional(),
  user: z.object({
    id: z.string(),
    email: z.string(),
    displayName: z.string().nullable(),
    emailVerified: z.boolean(),
  }).optional(),
  resolvedFeatures: z.array(z.string()).optional(),
  redirect: z.string().optional(),
})

const pendingErrorSchema = securityErrorSchema.extend({
  ok: z.literal(false).optional(),
})

export const metadata = {
  POST: { requireAuth: false },
  PUT: { requireAuth: false },
}

type ProviderRouteContext = { params: Promise<{ providername: string }> }

type PortalPolicyScope = {
  mfaEnforcementService: Pick<MfaEnforcementService, 'resolveEffectivePolicy'>
  tenantId: string
  organizationId: string | null
}

async function resolvePortalPolicyForProvider(
  context: PortalPolicyScope,
  providerType: string,
): Promise<MfaEnforcementPolicy | null | NextResponse> {
  const policy = await context.mfaEnforcementService.resolveEffectivePolicy(
    context.tenantId,
    context.organizationId ?? undefined,
    EnforcementAudience.PORTAL,
  )
  if (isMethodAllowedByPolicy(providerType, policy)) return policy
  return securityApiError(403, PORTAL_MFA_METHOD_NOT_ALLOWED_MESSAGE)
}

async function mapProviderRouteError(enrollment: PortalMfaEnrollmentContext, error: unknown): Promise<NextResponse> {
  return enrollment.mode === 'pending' ? await mapPortalChallengeError(error) : await mapMfaError(error)
}

export async function POST(req: Request, routeContext: ProviderRouteContext) {
  const enrollment = await resolvePortalMfaEnrollmentContext(req, {
    mutation: true,
    requireManageFeature: true,
    allowGraceEnrollment: true,
  })
  if (enrollment instanceof NextResponse) return enrollment
  const { context } = enrollment

  const params = await routeContext.params
  const providerType = readString(params.providername)
  if (!providerType) return securityApiError(400, 'Invalid provider type.')

  const parsed = portalMfaSetupRequestSchema.safeParse(await readJsonRecord(req))
  if (!parsed.success) return securityApiError(400, 'Invalid payload', { issues: parsed.error.issues })
  const { reauth, ...setupPayload } = parsed.data

  try {
    if (enrollment.mode === 'customer') {
      const policyOrError = await resolvePortalPolicyForProvider(enrollment.context, providerType)
      if (policyOrError instanceof NextResponse) return policyOrError
      const reauthError = await enforcePortalReauth(enrollment.context, reauth, req)
      if (reauthError) return reauthError
    } else {
      const pendingEnrollment = await loadPortalPendingEnrollment(enrollment.context)
      if (pendingEnrollment instanceof NextResponse) return pendingEnrollment
      if (!isMethodAllowedByPolicy(providerType, pendingEnrollment.policy)) {
        return securityApiError(403, PORTAL_MFA_METHOD_NOT_ALLOWED_MESSAGE)
      }
    }

    const setup = await context.mfaService.setupMethod(context.principal, providerType, setupPayload, await buildPortalMfaRuntimeContext(context, req))
    return NextResponse.json({
      providerType,
      setupId: setup.setupId,
      clientData: setup.clientData,
    })
  } catch (error) {
    return await mapProviderRouteError(enrollment, error)
  }
}

async function confirmForCustomer(
  context: PortalMfaCustomerContext,
  req: Request,
  providerType: string,
  setupId: string,
  payload: Record<string, unknown>,
): Promise<NextResponse> {
  const policyOrError = await resolvePortalPolicyForProvider(context, providerType)
  if (policyOrError instanceof NextResponse) return policyOrError
  const runtimeContext = await buildPortalMfaRuntimeContext(context, req)
  const locked = await context.mfaVerificationService.runWithEnrollmentConfirmationLock(
    context.principal,
    context.tenantId,
    async () => {
      const existingMethods = await listPortalActiveMethods(context)
      const hadAllowedMethod = filterMethodsByPolicy(existingMethods, policyOrError).length > 0
      await context.mfaService.confirmMethod(context.principal, setupId, payload, providerType, runtimeContext)
      await context.mfaVerificationService.expirePendingEnrollmentChallenges(context.principal, {
        tenantId: context.tenantId,
        invalidatePendingSetups: !hadAllowedMethod,
      })
      return { firstMethod: existingMethods.length === 0 }
    },
    { mode: 'wait' },
  )
  if (!locked.acquired || !locked.value.firstMethod) {
    return NextResponse.json({ ok: true })
  }

  const recoveryCodes = await context.mfaService.generateRecoveryCodes(context.principal)
  await revokeOtherPortalSessions(context, req)
  return NextResponse.json({ ok: true, recoveryCodes })
}

async function confirmForPendingEnrollment(
  context: PortalMfaPendingContext,
  req: Request,
  providerType: string,
  setupId: string,
  payload: Record<string, unknown>,
): Promise<NextResponse> {
  const locked = await context.mfaVerificationService.runWithEnrollmentConfirmationLock(
    context.principal,
    context.tenantId,
    async () => {
      const pendingEnrollment = await loadPortalPendingEnrollment(context)
      if (pendingEnrollment instanceof NextResponse) return pendingEnrollment
      const { challenge, policy, existingMethods } = pendingEnrollment
      if (!isMethodAllowedByPolicy(providerType, policy)) {
        return securityApiError(403, PORTAL_MFA_METHOD_NOT_ALLOWED_MESSAGE)
      }

      const firstMethod = existingMethods.length === 0
      const runtimeContext = await buildPortalMfaRuntimeContext(context, req)

      const claimed = await context.mfaVerificationService.markChallengeVerified(challenge.id, context.principal, providerType)
      if (!claimed) return portalMfaChallengeGone()

      try {
        await context.mfaService.confirmMethod(context.principal, setupId, payload, providerType, runtimeContext)
      } catch (error) {
        try {
          await context.mfaVerificationService.releaseChallengeClaim(challenge.id, context.principal)
        } catch {
          // Rethrowing rolls back the enclosing transaction, releasing the claim.
        }
        throw error
      }

      await context.mfaVerificationService.expirePendingEnrollmentChallenges(context.principal, {
        tenantId: context.tenantId,
        excludeChallengeId: challenge.id,
        invalidatePendingSetups: true,
      })

      return { challenge, firstMethod }
    },
  )
  if (!locked.acquired) return portalMfaChallengeGone()
  if (locked.value instanceof NextResponse) return locked.value

  const { challenge, firstMethod } = locked.value
  const needsRecoveryCodes = firstMethod
    || (await context.mfaService.countRemainingRecoveryCodes(context.principal, context.tenantId)) === 0
  const recoveryCodes = needsRecoveryCodes ? await context.mfaService.generateRecoveryCodes(context.principal) : null

  if (firstMethod) {
    await context.resolver.getSessionService()?.revokeOtherUserSessions(context.claims.sub, null)
  }
  return completePortalMfaSignIn(context, challenge, req, recoveryCodes ? { recoveryCodes } : {})
}

export async function PUT(req: Request, routeContext: ProviderRouteContext) {
  const enrollment = await resolvePortalMfaEnrollmentContext(req, {
    mutation: true,
    requireManageFeature: true,
    allowGraceEnrollment: true,
  })
  if (enrollment instanceof NextResponse) return enrollment

  const params = await routeContext.params
  const providerType = readString(params.providername)
  if (!providerType) return securityApiError(400, 'Invalid provider type.')

  const body = await readJsonRecord(req)
  const parsed = portalMfaConfirmRequestSchema.safeParse(body)
  if (!parsed.success) return securityApiError(400, 'setupId is required.')
  const payload = parsed.data.payload
    ?? Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'setupId'))

  try {
    return enrollment.mode === 'customer'
      ? await confirmForCustomer(enrollment.context, req, providerType, parsed.data.setupId, payload)
      : await confirmForPendingEnrollment(enrollment.context, req, providerType, parsed.data.setupId, payload)
  } catch (error) {
    return await mapProviderRouteError(enrollment, error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA provider routes',
  methods: {
    POST: {
      summary: 'Begin portal MFA provider setup',
      description: 'Customer-authenticated with portal.security.mfa.manage; the body must carry `reauth` — `{ currentPassword }` for the first method, or a password, fresh TOTP or a passkey assertion prepared by POST /portal/mfa/reauth/prepare once the customer user has an active MFA method. During forced enrolment the route is pending-authenticated instead (`step: "enroll"` customer_mfa_pending cookie) and requires neither the feature nor `reauth`. In both modes the provider must be allowed by the effective portal enforcement policy (403 otherwise). A customer user without a password and without an active method gets 403 with `code: "password_required"` for password re-authentication.',
      pathParams: paramsSchema,
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaSetupRequestSchema,
      },
      responses: [{ status: 200, description: 'Provider setup created', schema: setupResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid provider type or payload', schema: securityErrorSchema },
        { status: 401, description: 'Customer authentication or an enrolment-step pending sign-in required', schema: securityErrorSchema },
        { status: 403, description: 'Cross-site request, missing feature, re-authentication required/failed, password required (`code: "password_required"`), or provider not allowed by the portal policy', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable', schema: securityErrorSchema },
        { status: 409, description: 'Provider already configured', schema: securityErrorSchema },
        { status: 410, description: 'Enrolment sign-in already used, expired, or invalidated', schema: pendingErrorSchema },
        { status: 429, description: 'Too many requests or failed re-authentication attempts', schema: securityErrorSchema },
      ],
    },
    PUT: {
      summary: 'Confirm portal MFA provider setup',
      description: 'Customer-authenticated, or pending-authenticated during forced enrolment (`step: "enroll"`). Recovery codes are generated and returned for the first active method (in forced enrolment also whenever the customer user has no unused recovery codes left); confirming the first method also revokes every other portal session of the customer user. In forced enrolment the enrolment challenge is claimed before the method is confirmed (a concurrent confirm gets 410 instead of leaving an orphaned method; only a failed method confirmation releases the claim), the pending cookie is cleared and the customer session is issued (`user`, `resolvedFeatures`, `redirect`).',
      pathParams: paramsSchema,
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaConfirmRequestSchema,
      },
      responses: [{ status: 200, description: 'Provider setup confirmed', schema: confirmResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid provider type or payload', schema: securityErrorSchema },
        { status: 401, description: 'Customer authentication or an enrolment-step pending sign-in required', schema: securityErrorSchema },
        { status: 403, description: 'Cross-site request, missing feature, or provider not allowed by the portal policy', schema: securityErrorSchema },
        { status: 404, description: 'Setup session not found or customer accounts module unavailable', schema: securityErrorSchema },
        { status: 410, description: 'Enrolment sign-in already used, expired, or invalidated', schema: pendingErrorSchema },
        { status: 429, description: 'Too many requests', schema: securityErrorSchema },
      ],
    },
  },
})
