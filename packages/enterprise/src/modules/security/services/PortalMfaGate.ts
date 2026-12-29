import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type {
  CustomerAuthFlow,
  CustomerAuthSecondFactorGate,
  CustomerSecondFactorGateDecision,
  CustomerSecondFactorGateInput,
} from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import { buildPortalRootUrl } from '@open-mercato/core/modules/customer_accounts/lib/portalUrl'
import {
  EnforcementAudience,
  MfaChallengeFlow,
  MfaChallengeStep,
  PrincipalType,
} from '../data/constants'
import type { MfaEnforcementPolicy, UserMfaMethod } from '../data/entities'
import type { MfaPrincipal } from '../lib/mfa-principal'
import {
  buildPortalMfaPendingCookie,
  signPortalMfaPendingToken,
  type PortalMfaPendingStep,
} from '../lib/portal-mfa-pending'
import {
  emitMfaEmergencyBypassActiveWarning,
  readSecurityModuleConfig,
  requestMfaEmergencyBypassNotification,
  type SecurityModuleConfig,
} from '../lib/security-config'
import type { CustomerMfaPrincipalResolver } from './CustomerMfaPrincipalResolver'
import type { MfaEnforcementService } from './MfaEnforcementService'
import type { MfaService } from './MfaService'
import type { MfaVerificationService } from './MfaVerificationService'

type PortalMfaGateMfaService = Pick<MfaService, 'getUserMethods'>
type PortalMfaGateVerificationService = Pick<MfaVerificationService, 'createChallenge'>
type PortalMfaGateEnforcementService = Pick<MfaEnforcementService, 'resolveEffectivePolicy'>
type PortalMfaGatePrincipalResolver = Pick<CustomerMfaPrincipalResolver, 'resolve'>

const CHALLENGE_FLOW_BY_AUTH_FLOW: Record<CustomerAuthFlow, MfaChallengeFlow> = {
  password: MfaChallengeFlow.PASSWORD,
  magic_link: MfaChallengeFlow.MAGIC_LINK,
  invitation: MfaChallengeFlow.INVITATION,
}

const REDIRECT_SEGMENT_BY_STEP: Record<PortalMfaPendingStep, string> = {
  challenge: 'challenge',
  enroll: 'setup',
}

export function buildPortalMfaRedirect(orgSlug: string | null, step: PortalMfaPendingStep): string {
  return `${buildPortalRootUrl('', orgSlug)}/mfa/${REDIRECT_SEGMENT_BY_STEP[step]}`
}

export function isMethodAllowedByPolicy(methodType: string, policy: MfaEnforcementPolicy | null): boolean {
  if (!policy?.isEnforced || !policy.allowedMethods?.length) return true
  return policy.allowedMethods.includes(methodType)
}

export function filterMethodsByPolicy(
  methods: UserMfaMethod[],
  policy: MfaEnforcementPolicy | null,
): UserMfaMethod[] {
  return methods.filter((method) => isMethodAllowedByPolicy(method.type, policy))
}

function isEnrollmentRequired(policy: MfaEnforcementPolicy | null, now: Date): boolean {
  if (!policy?.isEnforced) return false
  const deadline = policy.enforcementDeadline ?? null
  if (!deadline) return true
  return new Date(deadline).getTime() <= now.getTime()
}

export type PortalMfaGateStep = PortalMfaPendingStep | 'pass'

export type PortalMfaGateEvaluationOptions = {
  factorVerified?: boolean
}

export function decidePortalMfaStep(
  methods: UserMfaMethod[],
  policy: MfaEnforcementPolicy | null,
  now: Date,
  options: PortalMfaGateEvaluationOptions = {},
): PortalMfaGateStep {
  if (!options.factorVerified && methods.length > 0) return 'challenge'
  if (!isEnrollmentRequired(policy, now)) return 'pass'
  if (filterMethodsByPolicy(methods, policy).length > 0) return 'pass'
  return 'enroll'
}

export class PortalMfaGate implements CustomerAuthSecondFactorGate {
  constructor(
    private readonly mfaService: PortalMfaGateMfaService,
    private readonly mfaVerificationService: PortalMfaGateVerificationService,
    private readonly mfaEnforcementService: PortalMfaGateEnforcementService,
    private readonly customerMfaPrincipalResolver: PortalMfaGatePrincipalResolver,
    private readonly securityConfig: SecurityModuleConfig = readSecurityModuleConfig(),
  ) {}

  evaluateContinuation(input: CustomerSecondFactorGateInput): Promise<CustomerSecondFactorGateDecision> {
    return this.evaluate(input, { factorVerified: true })
  }

  async evaluate(
    input: CustomerSecondFactorGateInput,
    options: PortalMfaGateEvaluationOptions = {},
  ): Promise<CustomerSecondFactorGateDecision> {
    if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) {
      throw new Error('[internal] portal MFA requires customer accounts')
    }
    const { user, tenantId, organizationId } = input
    if (this.securityConfig.mfa.emergencyBypass) {
      if (options.factorVerified) return { action: 'pass' }
      emitMfaEmergencyBypassActiveWarning('portal login MFA challenge bypassed', {
        customerUserId: user.id,
        principalType: PrincipalType.CUSTOMER_USER,
      })
      await requestMfaEmergencyBypassNotification({ tenantId, organizationId })
      return { action: 'pass' }
    }

    const principal: MfaPrincipal = { type: PrincipalType.CUSTOMER_USER, id: user.id }
    const resolvedPrincipal = await this.customerMfaPrincipalResolver.resolve(user.id, { tenantId })
    if (!resolvedPrincipal) {
      throw new Error('[internal] portal MFA gate could not resolve the customer principal')
    }

    const policy = await this.mfaEnforcementService.resolveEffectivePolicy(
      tenantId,
      organizationId,
      EnforcementAudience.PORTAL,
    )
    const methods = (await this.mfaService.getUserMethods(principal))
      .filter((method) => method.tenantId === tenantId)
    const step = decidePortalMfaStep(methods, policy, new Date(), options)
    if (step === 'pass') return { action: 'pass' }
    return this.intercept(input, principal, step)
  }

  private async intercept(
    input: CustomerSecondFactorGateInput,
    principal: MfaPrincipal,
    step: PortalMfaPendingStep,
  ): Promise<CustomerSecondFactorGateDecision> {
    const { tenantId, organizationId, orgSlug, flow, user } = input
    const challenge = await this.mfaVerificationService.createChallenge(principal, {
      flow: CHALLENGE_FLOW_BY_AUTH_FLOW[flow],
      step: step === 'enroll' ? MfaChallengeStep.ENROLL : MfaChallengeStep.CHALLENGE,
      tenantId,
      organizationId,
      audience: EnforcementAudience.PORTAL,
    })
    const token = signPortalMfaPendingToken({
      sub: user.id,
      tenantId,
      orgId: organizationId,
      challengeId: challenge.challengeId,
      step,
      flow,
      orgSlug,
    })
    return {
      action: 'intercept',
      status: 200,
      body: {
        ok: true,
        mfa_required: true,
        mfa_step: step,
        challenge_id: challenge.challengeId,
        available_methods: challenge.availableMethods.map((method) => ({
          type: method.type,
          label: method.label,
          icon: method.icon,
        })),
        redirect: buildPortalMfaRedirect(orgSlug, step),
      },
      cookies: [buildPortalMfaPendingCookie(token)],
    }
  }
}

export default PortalMfaGate
