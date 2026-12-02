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

export function filterMethodsByPolicy(
  methods: UserMfaMethod[],
  policy: MfaEnforcementPolicy | null,
): UserMfaMethod[] {
  if (!policy?.isEnforced || !policy.allowedMethods?.length) return methods
  const allowed = policy.allowedMethods
  return methods.filter((method) => allowed.includes(method.type))
}

function isEnrollmentRequired(policy: MfaEnforcementPolicy | null, now: Date): boolean {
  if (!policy?.isEnforced) return false
  const deadline = policy.enforcementDeadline ?? null
  if (!deadline) return true
  return new Date(deadline).getTime() <= now.getTime()
}

export class PortalMfaGate implements CustomerAuthSecondFactorGate {
  constructor(
    private readonly mfaService: PortalMfaGateMfaService,
    private readonly mfaVerificationService: PortalMfaGateVerificationService,
    private readonly mfaEnforcementService: PortalMfaGateEnforcementService,
    private readonly customerMfaPrincipalResolver: PortalMfaGatePrincipalResolver,
    private readonly securityConfig: SecurityModuleConfig = readSecurityModuleConfig(),
  ) {}

  async evaluate(input: CustomerSecondFactorGateInput): Promise<CustomerSecondFactorGateDecision> {
    const { user, tenantId, organizationId } = input
    if (this.securityConfig.mfa.emergencyBypass) {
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
    const enrolledMethods = filterMethodsByPolicy(methods, policy)

    if (enrolledMethods.length > 0) {
      return this.intercept(input, principal, 'challenge')
    }
    if (isEnrollmentRequired(policy, new Date())) {
      return this.intercept(input, principal, 'enroll')
    }
    return { action: 'pass' }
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
