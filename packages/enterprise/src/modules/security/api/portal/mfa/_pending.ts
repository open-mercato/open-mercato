import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { NextResponse } from 'next/server'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { buildPortalRootUrl } from '@open-mercato/core/modules/customer_accounts/lib/portalUrl'
import type { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import {
  applySecondFactorGateDecision,
  resolveCustomerSecondFactorGate,
} from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { issueCustomerSessionResponse } from '@open-mercato/core/modules/customer_accounts/lib/sessionIssuance'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { EnforcementAudience, PrincipalType } from '../../../data/constants'
import type { MfaChallenge, MfaEnforcementPolicy, UserMfaMethod } from '../../../data/entities'
import type { MfaPrincipal } from '../../../lib/mfa-principal'
import {
  createPortalMfaFailureLimiter,
  type PortalMfaFailureLimiter,
  type PortalMfaFailurePrincipal,
} from '../../../lib/portal-mfa-failure-limiter'
import {
  buildClearPortalMfaPendingCookie,
  readPortalMfaPendingFromRequest,
  type PortalMfaPendingClaims,
  type PortalMfaPendingStep,
} from '../../../lib/portal-mfa-pending'
import {
  portalMfaChallengeIpRateLimitConfig,
  portalMfaChallengePrincipalRateLimitConfig,
  portalMfaEnrollmentIpRateLimitConfig,
  portalMfaEnrollmentPrincipalRateLimitConfig,
  portalMfaRateLimitIdentifier,
} from '../../../lib/portal-mfa-rate-limits'
import { readSecurityModuleConfig } from '../../../lib/security-config'
import type { CustomerMfaPrincipalResolver } from '../../../services/CustomerMfaPrincipalResolver'
import type { MfaEnforcementService } from '../../../services/MfaEnforcementService'
import type { MfaService } from '../../../services/MfaService'
import type { MfaVerificationService } from '../../../services/MfaVerificationService'
import { filterMethodsByPolicy } from '../../../services/PortalMfaGate'
import { securityApiError } from '../../i18n'
import { mapMfaError } from '../../mfa/_shared'
import {
  buildPortalMfaCustomerContext,
  listPortalActiveMethods,
  resolvePortalMfaBaseContext,
  type PortalMfaBaseContext,
  type PortalMfaCustomerContext,
  type PortalMfaCustomerContextOptions,
} from './_shared'

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

const logger = createLogger('security').child({ component: 'portal-mfa' })

export const PORTAL_MFA_SIGN_IN_EXPIRED_MESSAGE = 'Your sign-in has expired. Please sign in again.'
export const PORTAL_MFA_CHALLENGE_GONE_MESSAGE = 'This sign-in attempt is no longer valid. Please sign in again.'
export const PORTAL_MFA_INVALID_CODE_MESSAGE = 'Invalid MFA verification code.'
export const PORTAL_MFA_INVALID_RECOVERY_CODE_MESSAGE = 'Invalid recovery code.'
export const PORTAL_MFA_METHOD_NOT_ALLOWED_MESSAGE = 'This MFA method is not allowed by the portal policy.'

const SPENT_CHALLENGE_SERVICE_MESSAGES = new Set([
  'MFA challenge not found',
  'MFA challenge already verified',
  'MFA challenge expired',
])

export type PortalMfaPendingContext = PortalMfaBaseContext & {
  claims: PortalMfaPendingClaims
  principal: MfaPrincipal
  tenantId: string
  organizationId: string | null
  sessionsRevokedAt?: Date | null
  mfaService: MfaService
  mfaVerificationService: MfaVerificationService
  mfaEnforcementService: MfaEnforcementService
  failureLimiter: PortalMfaFailureLimiter
}

export type PortalMfaPendingContextOptions = {
  mutation: boolean
  step?: PortalMfaPendingStep
}

export type PortalMfaEnrollmentContext =
  | { mode: 'customer'; context: PortalMfaCustomerContext }
  | { mode: 'pending'; context: PortalMfaPendingContext }

export function portalMfaSignInExpired(): Promise<NextResponse> {
  return securityApiError(401, PORTAL_MFA_SIGN_IN_EXPIRED_MESSAGE, { ok: false })
}

export function portalMfaChallengeGone(extra?: Record<string, unknown>): Promise<NextResponse> {
  return securityApiError(410, PORTAL_MFA_CHALLENGE_GONE_MESSAGE, { ok: false, ...(extra ?? {}) })
}

export function portalMfaFailurePrincipal(context: PortalMfaPendingContext): PortalMfaFailurePrincipal {
  return { tenantId: context.tenantId, customerUserId: context.claims.sub }
}

export async function buildPortalMfaPendingContext(
  req: Request,
  options: PortalMfaPendingContextOptions,
  base: PortalMfaBaseContext,
): Promise<PortalMfaPendingContext | NextResponse> {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) return portalMfaSignInExpired()
  const claims = readPortalMfaPendingFromRequest(req)
  if (!claims) return portalMfaSignInExpired()
  if (options.step && claims.step !== options.step) return portalMfaSignInExpired()

  if (options.mutation) {
    const enrollment = claims.step === 'enroll'
    const { error } = await checkAuthRateLimit({
      req,
      ipConfig: enrollment ? portalMfaEnrollmentIpRateLimitConfig : portalMfaChallengeIpRateLimitConfig,
      compoundConfig: enrollment ? portalMfaEnrollmentPrincipalRateLimitConfig : portalMfaChallengePrincipalRateLimitConfig,
      compoundIdentifier: portalMfaRateLimitIdentifier(claims.tenantId, claims.sub),
    })
    if (error) return error
  }

  const user = await base.resolver.loadActiveUser(claims.sub, claims.tenantId)
  if (!user || user.tenantId !== claims.tenantId) return portalMfaSignInExpired()

  const { container } = base
  return {
    ...base,
    claims,
    principal: { type: PrincipalType.CUSTOMER_USER, id: claims.sub },
    tenantId: claims.tenantId,
    organizationId: claims.orgId,
    sessionsRevokedAt: user.sessionsRevokedAt ?? null,
    mfaService: container.resolve<MfaService>('mfaService'),
    mfaVerificationService: container.resolve<MfaVerificationService>('mfaVerificationService'),
    mfaEnforcementService: container.resolve<MfaEnforcementService>('mfaEnforcementService'),
    failureLimiter: createPortalMfaFailureLimiter(),
  }
}

export async function resolvePortalMfaPendingContext(
  req: Request,
  options: PortalMfaPendingContextOptions,
): Promise<PortalMfaPendingContext | NextResponse> {
  const base = await resolvePortalMfaBaseContext(req, options.mutation)
  if (base instanceof NextResponse) return base
  return buildPortalMfaPendingContext(req, options, base)
}

export async function resolvePortalMfaEnrollmentContext(
  req: Request,
  options: PortalMfaCustomerContextOptions,
): Promise<PortalMfaEnrollmentContext | NextResponse> {
  const base = await resolvePortalMfaBaseContext(req, options.mutation)
  if (base instanceof NextResponse) return base

  const auth = await getCustomerAuthFromRequest(req)
  if (auth) {
    const context = await buildPortalMfaCustomerContext(req, options, base, auth)
    return context instanceof NextResponse ? context : { mode: 'customer', context }
  }

  const context = await buildPortalMfaPendingContext(req, { mutation: options.mutation, step: 'enroll' }, base)
  return context instanceof NextResponse ? context : { mode: 'pending', context }
}

export function portalMfaMaxAttempts(): number {
  return readSecurityModuleConfig().mfa.maxAttempts
}

export function isPortalChallengeSpent(challenge: MfaChallenge, now: Date = new Date()): boolean {
  if (challenge.verifiedAt) return true
  if (challenge.expiresAt.getTime() <= now.getTime()) return true
  return challenge.attempts >= portalMfaMaxAttempts()
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (value == null) return null
  const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isNaN(timestamp) ? null : timestamp
}

export function isPortalChallengeRevoked(
  challenge: Pick<MfaChallenge, 'createdAt'>,
  sessionsRevokedAt: Date | string | null | undefined,
): boolean {
  if (sessionsRevokedAt == null) return false
  const revokedAtMs = toTimestampMs(sessionsRevokedAt)
  const createdAtMs = toTimestampMs(challenge.createdAt)
  if (revokedAtMs === null || createdAtMs === null) return true
  return createdAtMs < revokedAtMs
}

export async function loadPortalPendingChallenge(
  context: PortalMfaPendingContext,
): Promise<MfaChallenge | NextResponse> {
  const challenge = await context.mfaVerificationService.getChallengeForPrincipal(
    context.claims.challengeId,
    context.principal,
    { tenantId: context.tenantId, organizationId: context.organizationId },
  )
  if (!challenge) return portalMfaChallengeGone()
  if (
    challenge.tenantId !== context.tenantId
    || (challenge.organizationId ?? null) !== context.organizationId
    || challenge.step !== context.claims.step
    || isPortalChallengeRevoked(challenge, context.sessionsRevokedAt)
  ) {
    return portalMfaSignInExpired()
  }
  if (isPortalChallengeSpent(challenge)) return portalMfaChallengeGone({ attemptsRemaining: 0 })
  return challenge
}

export type PortalMfaPendingEnrollmentState = {
  challenge: MfaChallenge
  policy: MfaEnforcementPolicy | null
  existingMethods: UserMfaMethod[]
}

export async function loadPortalPendingEnrollment(
  context: PortalMfaPendingContext,
): Promise<PortalMfaPendingEnrollmentState | NextResponse> {
  const challenge = await loadPortalPendingChallenge(context)
  if (challenge instanceof NextResponse) return challenge

  const policy = await context.mfaEnforcementService.resolveEffectivePolicy(
    context.tenantId,
    context.organizationId ?? undefined,
    EnforcementAudience.PORTAL,
  )
  const existingMethods = await listPortalActiveMethods(context)
  if (filterMethodsByPolicy(existingMethods, policy).length > 0) {
    await context.mfaVerificationService.expirePendingEnrollmentChallenges(context.principal, {
      tenantId: context.tenantId,
    })
    return portalMfaChallengeGone()
  }

  return { challenge, policy, existingMethods }
}

export async function readPortalAttemptsRemaining(context: PortalMfaPendingContext): Promise<number> {
  const challenge = await context.mfaVerificationService.getChallengeForPrincipal(
    context.claims.challengeId,
    context.principal,
    { tenantId: context.tenantId, organizationId: context.organizationId },
  )
  if (!challenge || isPortalChallengeSpent(challenge)) return 0
  return Math.max(0, portalMfaMaxAttempts() - challenge.attempts)
}

export async function mapPortalChallengeError(error: unknown): Promise<NextResponse> {
  if (
    error instanceof Error
    && error.name === 'MfaVerificationServiceError'
    && SPENT_CHALLENGE_SERVICE_MESSAGES.has(error.message)
  ) {
    return portalMfaChallengeGone({ attemptsRemaining: 0 })
  }
  return mapMfaError(error)
}

export function buildPortalDashboardRedirect(orgSlug: string | null): string {
  return `${buildPortalRootUrl('', orgSlug)}/dashboard`
}

export const PORTAL_MFA_SIGN_IN_OPERATION = 'customer-portal-mfa-sign-in'

async function continueToRequiredEnrollment(
  context: PortalMfaPendingContext,
  container: Pick<RequestContainer, 'resolve'>,
  user: CustomerUser,
  req: Request,
): Promise<NextResponse | null> {
  const gate = resolveCustomerSecondFactorGate(container)
  if (typeof gate?.evaluateContinuation !== 'function') return portalMfaSignInExpired()
  const decision = await gate.evaluateContinuation({
    user,
    tenantId: context.tenantId,
    organizationId: context.organizationId,
    flow: context.claims.flow,
    orgSlug: context.claims.orgSlug,
    request: req,
  })
  if (decision.action !== 'intercept') return null
  return applySecondFactorGateDecision(decision, NextResponse.json(decision.body, { status: decision.status }))
}

async function issuePortalMfaSession(
  context: PortalMfaPendingContext,
  container: Pick<RequestContainer, 'resolve'>,
  user: CustomerUser,
  req: Request,
  extraBody: Record<string, unknown>,
): Promise<NextResponse> {
  const resolver = container.resolve<CustomerMfaPrincipalResolver>('customerMfaPrincipalResolver')
  const customerSessionService = resolver.getSessionService()
  const customerRbacService = resolver.getRbacService()
  if (!customerSessionService || !customerRbacService) return portalMfaSignInExpired()

  if (context.claims.step === 'challenge') {
    const continuation = await continueToRequiredEnrollment(context, container, user, req)
    if (continuation) return continuation
  }

  const response = await issueCustomerSessionResponse({
    request: req,
    user,
    tenantId: context.tenantId,
    services: { customerSessionService, customerRbacService },
    extraBody: { ...extraBody, redirect: buildPortalDashboardRedirect(context.claims.orgSlug) },
    onEventError: (error) => logger.warn('Portal MFA sign-in event emission failed', { err: error }),
  })
  const clearCookie = buildClearPortalMfaPendingCookie()
  response.cookies.set(clearCookie.name, clearCookie.value, {
    httpOnly: true,
    path: clearCookie.path,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: clearCookie.maxAgeSeconds,
  })
  return response
}

export async function completePortalMfaSignIn(
  context: PortalMfaPendingContext,
  challenge: Pick<MfaChallenge, 'organizationId' | 'createdAt'>,
  req: Request,
  extraBody: Record<string, unknown> = {},
): Promise<NextResponse> {
  const user = await context.resolver.loadActiveUser(context.claims.sub, context.tenantId)
  if (!user || user.tenantId !== context.tenantId) return portalMfaSignInExpired()
  const challengeOrganizationId = challenge.organizationId ?? null
  if (challengeOrganizationId && user.organizationId !== challengeOrganizationId) return portalMfaSignInExpired()
  if (isPortalChallengeRevoked(challenge, user.sessionsRevokedAt)) return portalMfaSignInExpired()

  await context.failureLimiter.reset(portalMfaFailurePrincipal(context))

  return runWithDatabaseExecutionContext(
    { kind: 'tenant', tenantId: context.tenantId, source: 'public-token', operation: PORTAL_MFA_SIGN_IN_OPERATION },
    async () => {
      const tenantContainer = await createRequestContainer()
      try {
        return await issuePortalMfaSession(context, tenantContainer, user, req, extraBody)
      } finally {
        await tenantContainer.dispose?.()
      }
    },
  )
}
