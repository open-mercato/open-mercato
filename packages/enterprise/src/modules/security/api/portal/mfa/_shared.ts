import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { NextResponse } from 'next/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { signAudienceJwt, verifyAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import {
  getCustomerAuthFromRequest,
  type CustomerAuthContext,
} from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import {
  CUSTOMER_SESSION_COOKIE_NAME,
  readUniqueSessionCookieFromHeader,
} from '@open-mercato/shared/lib/auth/cookies'
import { EnforcementAudience, MfaChallengeStep, PrincipalType } from '../../../data/constants'
import type { UserMfaMethod } from '../../../data/entities'
import type { PortalMfaReauthInput } from '../../../data/validators'
import type { MfaPrincipal } from '../../../lib/mfa-principal'
import type { MfaProviderRuntimeContext } from '../../../lib/mfa-provider-interface'
import { resolvePortalWebAuthnRelyingParty } from '../../../lib/security-config'
import {
  createPortalMfaFailureLimiter,
  type PortalMfaFailureLimiter,
} from '../../../lib/portal-mfa-failure-limiter'
import {
  portalMfaEnrollmentIpRateLimitConfig,
  portalMfaEnrollmentPrincipalRateLimitConfig,
  portalMfaRateLimitIdentifier,
} from '../../../lib/portal-mfa-rate-limits'
import type { CustomerMfaPrincipalResolver } from '../../../services/CustomerMfaPrincipalResolver'
import type { MfaEnforcementService } from '../../../services/MfaEnforcementService'
import type { MfaService } from '../../../services/MfaService'
import type { MfaVerificationService } from '../../../services/MfaVerificationService'
import { securityApiError } from '../../i18n'

export const PORTAL_MFA_MANAGE_FEATURE = 'portal.security.mfa.manage'

export const PORTAL_MFA_UNAVAILABLE_MESSAGE = 'Portal MFA is not available.'
export const PORTAL_MFA_REAUTH_REQUIRED_MESSAGE = 'Re-authentication is required.'
export const PORTAL_MFA_REAUTH_FAILED_MESSAGE = 'Re-authentication failed.'
export const PORTAL_MFA_REAUTH_PASSWORD_REQUIRED_MESSAGE = 'Set a password for your account before adding a sign-in method.'
export const PORTAL_MFA_REAUTH_PASSWORD_REQUIRED_CODE = 'password_required'
export const PORTAL_MFA_TOO_MANY_FAILURES_MESSAGE = 'Too many failed attempts. Try again later.'

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

export type PortalMfaCustomerContext = {
  auth: CustomerAuthContext
  container: RequestContainer
  principal: MfaPrincipal
  tenantId: string
  organizationId: string
  resolver: CustomerMfaPrincipalResolver
  mfaService: MfaService
  mfaVerificationService: MfaVerificationService
  mfaEnforcementService: MfaEnforcementService
  failureLimiter: PortalMfaFailureLimiter
}

export type PortalMfaCustomerContextOptions = {
  mutation: boolean
  requireManageFeature: boolean
  allowGraceEnrollment?: boolean
}

function resolveOptional<T>(container: RequestContainer, key: string): T | null {
  try {
    return container.resolve<T>(key) ?? null
  } catch {
    return null
  }
}

type PortalDomainMappingResolver = {
  resolveByHostname(hostname: string): Promise<{ tenantId: string } | null>
}

export async function buildPortalMfaRuntimeContext(
  context: { container: RequestContainer; tenantId: string },
  req: Request,
): Promise<MfaProviderRuntimeContext> {
  const domainMappingService = resolveOptional<PortalDomainMappingResolver>(context.container, 'domainMappingService')
  const isTenantPortalHost = domainMappingService
    ? async (hostname: string) => (await domainMappingService.resolveByHostname(hostname))?.tenantId === context.tenantId
    : null
  const webauthn = await resolvePortalWebAuthnRelyingParty(req, isTenantPortalHost)
  return { request: req, audience: 'portal', ...(webauthn ? { webauthn } : {}) }
}

export type PortalMfaBaseContext = {
  container: RequestContainer
  resolver: CustomerMfaPrincipalResolver
  rbacService: NonNullable<ReturnType<CustomerMfaPrincipalResolver['getRbacService']>>
}

export async function resolvePortalMfaBaseContext(
  req: Request,
  mutation: boolean,
): Promise<PortalMfaBaseContext | NextResponse> {
  if (mutation && isCrossSiteBrowserRequest(req)) {
    return securityApiError(403, 'Forbidden')
  }

  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) {
    return securityApiError(404, PORTAL_MFA_UNAVAILABLE_MESSAGE)
  }

  const container = await createRequestContainer()
  const resolver = resolveOptional<CustomerMfaPrincipalResolver>(container, 'customerMfaPrincipalResolver')
  const rbacService = resolver?.getRbacService() ?? null
  if (!resolver || !resolver.isAvailable() || !rbacService) {
    return securityApiError(404, PORTAL_MFA_UNAVAILABLE_MESSAGE)
  }
  return { container, resolver, rbacService }
}

export async function buildPortalMfaCustomerContext(
  req: Request,
  options: PortalMfaCustomerContextOptions,
  base: PortalMfaBaseContext,
  auth: CustomerAuthContext | null,
): Promise<PortalMfaCustomerContext | NextResponse> {
  const { container, resolver, rbacService } = base
  if (!auth?.sub || !auth.tenantId || !auth.orgId) {
    return securityApiError(401, 'Unauthorized')
  }

  const principalUser = await resolver.resolve(auth.sub, { tenantId: auth.tenantId })
  if (!principalUser || principalUser.tenantId !== auth.tenantId) {
    return securityApiError(401, 'Unauthorized')
  }

  if (options.mutation) {
    const { error } = await checkAuthRateLimit({
      req,
      ipConfig: portalMfaEnrollmentIpRateLimitConfig,
      compoundConfig: portalMfaEnrollmentPrincipalRateLimitConfig,
      compoundIdentifier: portalMfaRateLimitIdentifier(auth.tenantId, auth.sub),
    })
    if (error) return error
  }

  const principal: MfaPrincipal = { type: PrincipalType.CUSTOMER_USER, id: auth.sub }
  const mfaEnforcementService = container.resolve<MfaEnforcementService>('mfaEnforcementService')

  if (options.requireManageFeature) {
    const allowed = await rbacService.userHasAllFeatures(
      auth.sub,
      [PORTAL_MFA_MANAGE_FEATURE],
      { tenantId: auth.tenantId, organizationId: auth.orgId },
    )
    if (!allowed) {
      if (!options.allowGraceEnrollment) return securityApiError(403, 'Forbidden')
      const compliance = await mfaEnforcementService.checkPrincipalCompliance(principal, {
        tenantId: auth.tenantId,
        organizationId: auth.orgId,
      })
      if (!compliance.enforced || compliance.compliant) return securityApiError(403, 'Forbidden')
    }
  }

  return {
    auth,
    container,
    principal,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    resolver,
    mfaService: container.resolve<MfaService>('mfaService'),
    mfaVerificationService: container.resolve<MfaVerificationService>('mfaVerificationService'),
    mfaEnforcementService,
    failureLimiter: createPortalMfaFailureLimiter(),
  }
}

export async function resolvePortalMfaCustomerContext(
  req: Request,
  options: PortalMfaCustomerContextOptions,
): Promise<PortalMfaCustomerContext | NextResponse> {
  const base = await resolvePortalMfaBaseContext(req, options.mutation)
  if (base instanceof NextResponse) return base
  const auth = await getCustomerAuthFromRequest(req)
  return buildPortalMfaCustomerContext(req, options, base, auth)
}

export type PortalMfaMethodOwner = {
  mfaService: Pick<MfaService, 'getUserMethods'>
  principal: MfaPrincipal
  tenantId: string
}

export async function listPortalActiveMethods(context: PortalMfaMethodOwner): Promise<UserMfaMethod[]> {
  const methods = await context.mfaService.getUserMethods(context.principal)
  return methods.filter((method) => method.tenantId === context.tenantId)
}

export function buildPortalCommandContext(context: PortalMfaCustomerContext, req: Request): CommandRuntimeContext {
  return {
    container: context.container,
    auth: {
      sub: context.auth.sub,
      tenantId: context.tenantId,
      orgId: context.organizationId,
      principalType: PrincipalType.CUSTOMER_USER,
    },
    organizationScope: null,
    selectedOrganizationId: context.organizationId,
    organizationIds: [context.organizationId],
    request: req,
  }
}

function failurePrincipal(context: PortalMfaCustomerContext) {
  return { tenantId: context.tenantId, customerUserId: context.auth.sub }
}

const PORTAL_MFA_REAUTH_AUDIENCE = 'customer_mfa_reauth'

function reauthChallengeScope(context: PortalMfaCustomerContext) {
  return {
    step: MfaChallengeStep.CHALLENGE,
    tenantId: context.tenantId,
    organizationId: context.organizationId,
    audience: EnforcementAudience.PORTAL,
  }
}

function reauthVerificationScope(context: PortalMfaCustomerContext) {
  return { userId: context.auth.sub, principalType: PrincipalType.CUSTOMER_USER }
}

export async function preparePortalPasskeyReauth(context: PortalMfaCustomerContext, req: Request) {
  if (await context.failureLimiter.isExhausted(failurePrincipal(context))) {
    return securityApiError(429, PORTAL_MFA_TOO_MANY_FAILURES_MESSAGE)
  }

  const sessionId = await resolveCurrentSessionId(context, req)
  if (!sessionId) return securityApiError(403, PORTAL_MFA_REAUTH_FAILED_MESSAGE)

  const { challengeId } = await context.mfaVerificationService.createChallenge(context.principal, reauthChallengeScope(context))
  const { clientData } = await context.mfaVerificationService.prepareChallenge(
    challengeId,
    'passkey',
    await buildPortalMfaRuntimeContext(context, req),
    reauthVerificationScope(context),
  )
  const challengeToken = signAudienceJwt(PORTAL_MFA_REAUTH_AUDIENCE, {
    challengeId,
    sub: context.auth.sub,
    tenantId: context.tenantId,
    organizationId: context.organizationId,
    sessionId,
  }, 120)

  return NextResponse.json({ clientData, challengeToken })
}

async function resolvePasskeyReauthChallenge(
  context: PortalMfaCustomerContext,
  req: Request,
  token: string,
): Promise<string | null> {
  const claims = verifyAudienceJwt(PORTAL_MFA_REAUTH_AUDIENCE, token)
  if (!claims || claims.sub !== context.auth.sub || claims.tenantId !== context.tenantId ||
      claims.organizationId !== context.organizationId || typeof claims.challengeId !== 'string') return null

  const sessionId = await resolveCurrentSessionId(context, req)
  return sessionId && sessionId === claims.sessionId ? claims.challengeId : null
}

async function verifyReauthFactor(
  context: PortalMfaCustomerContext,
  reauth: Extract<PortalMfaReauthInput, { methodType: string }>,
  req: Request,
): Promise<boolean> {
  try {
    const challengeId = reauth.methodType === 'passkey'
      ? await resolvePasskeyReauthChallenge(context, req, reauth.challengeToken)
      : (await context.mfaVerificationService.createChallenge(context.principal, reauthChallengeScope(context))).challengeId
    if (!challengeId) return false

    return await context.mfaVerificationService.verifyChallenge(
      challengeId,
      reauth.methodType,
      reauth.payload,
      await buildPortalMfaRuntimeContext(context, req),
      reauthVerificationScope(context),
    )
  } catch (error) {
    if (error instanceof Error && error.name === 'MfaVerificationServiceError') return false
    throw error
  }
}

type PasswordReauthOutcome = 'verified' | 'failed' | 'password_required'

async function verifyReauthPassword(
  context: PortalMfaCustomerContext,
  currentPassword: string,
): Promise<PasswordReauthOutcome> {
  const userService = context.resolver.getUserService()
  if (!userService) return 'failed'
  const user = await context.resolver.loadActiveUser(context.auth.sub, context.tenantId)
  if (!user) return 'failed'
  if (!user.passwordHash) {
    const methods = await listPortalActiveMethods(context)
    return methods.length === 0 ? 'password_required' : 'failed'
  }
  return (await userService.verifyPassword(user, currentPassword)) ? 'verified' : 'failed'
}

export async function enforcePortalReauth(
  context: PortalMfaCustomerContext,
  reauth: PortalMfaReauthInput | undefined,
  req: Request,
): Promise<NextResponse | null> {
  if (!reauth) return securityApiError(403, PORTAL_MFA_REAUTH_REQUIRED_MESSAGE)

  if (await context.failureLimiter.isExhausted(failurePrincipal(context))) {
    return securityApiError(429, PORTAL_MFA_TOO_MANY_FAILURES_MESSAGE)
  }

  if ('currentPassword' in reauth) {
    const outcome = await verifyReauthPassword(context, reauth.currentPassword)
    if (outcome === 'verified') return null
    if (outcome === 'password_required') {
      return securityApiError(403, PORTAL_MFA_REAUTH_PASSWORD_REQUIRED_MESSAGE, {
        code: PORTAL_MFA_REAUTH_PASSWORD_REQUIRED_CODE,
      })
    }
    await context.failureLimiter.recordFailure(failurePrincipal(context))
    return securityApiError(403, PORTAL_MFA_REAUTH_FAILED_MESSAGE)
  }

  const verified = await verifyReauthFactor(context, reauth, req)
  if (verified) return null

  await context.failureLimiter.recordFailure(failurePrincipal(context))
  return securityApiError(403, PORTAL_MFA_REAUTH_FAILED_MESSAGE)
}

async function resolveCurrentSessionId(context: PortalMfaCustomerContext, req: Request): Promise<string | null> {
  if (typeof context.auth.sid === 'string' && context.auth.sid.length > 0) return context.auth.sid
  const sessionRead = readUniqueSessionCookieFromHeader(req.headers.get('cookie'), CUSTOMER_SESSION_COOKIE_NAME, { decodeFallback: 'null' })
  const sessionService = context.resolver.getSessionService()
  if (sessionRead.status !== 'present' || !sessionService) return null
  try {
    const session = await sessionService.findByToken(sessionRead.value, context.tenantId)
    return session?.id ?? null
  } catch {
    return null
  }
}

export async function revokeOtherPortalSessions(context: PortalMfaCustomerContext, req: Request): Promise<void> {
  const sessionService = context.resolver.getSessionService()
  if (!sessionService) return
  const currentSessionId = await resolveCurrentSessionId(context, req)
  await sessionService.revokeOtherUserSessions(context.auth.sub, currentSessionId)
}
