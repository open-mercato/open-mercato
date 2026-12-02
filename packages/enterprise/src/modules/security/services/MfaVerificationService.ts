import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  EnforcementAudience,
  MfaChallenge,
  MfaChallengeFlow,
  MfaChallengeStep,
  type MfaEnforcementPolicy,
  UserMfaMethod,
} from '../data/entities'
import type { MfaProviderRegistry } from '../lib/mfa-provider-registry'
import { emitSecurityEvent } from '../events'
import type { MfaService } from './MfaService'
import type { MfaEnforcementService } from './MfaEnforcementService'
import {
  mfaProviderSupportsAudience,
  type MfaProviderRuntimeContext,
  type MfaVerifyContext,
} from '../lib/mfa-provider-interface'
import type { SecurityModuleConfig } from '../lib/security-config'
import { readSecurityModuleConfig } from '../lib/security-config'
import { MFA_NO_METHODS_CONFIGURED_CODE } from '../lib/mfa-error-codes'
import {
  audienceForPrincipal,
  isCustomerPrincipal,
  normalizePrincipalType,
  principalFilter,
  toMfaPrincipal,
  type MfaPrincipal,
  type MfaPrincipalType,
} from '../lib/mfa-principal'

type AvailableMethod = {
  type: string
  label: string
  icon: string
  components?: {
    list?: string
    details?: string
    challenge?: string
  }
}

type ChallengeCreationResult = {
  challengeId: string
  availableMethods: AvailableMethod[]
}

export type MfaVerificationAuthScope = {
  userId: string
  principalType?: MfaPrincipalType
}

export type MfaChallengeCreationOptions = {
  flow?: MfaChallengeFlow | null
  step?: MfaChallengeStep
  tenantId?: string
  organizationId?: string | null
  audience?: EnforcementAudience
}

type PolicyContext = {
  principal: MfaPrincipal
  tenantId?: string | null
  organizationId?: string | null
  audience?: EnforcementAudience
}

export class MfaVerificationServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code?: string,
  ) {
    super(message)
    this.name = 'MfaVerificationServiceError'
  }
}

export class MfaVerificationService {
  constructor(
    private readonly em: EntityManager,
    private readonly mfaProviderRegistry: MfaProviderRegistry,
    private readonly mfaService: MfaService,
    private readonly mfaEnforcementService: MfaEnforcementService,
    private readonly securityConfig: SecurityModuleConfig = readSecurityModuleConfig(),
  ) {}

  async createChallenge(userId: string): Promise<ChallengeCreationResult>
  async createChallenge(
    principal: MfaPrincipal,
    options?: MfaChallengeCreationOptions,
  ): Promise<ChallengeCreationResult>
  async createChallenge(
    principalInput: string | MfaPrincipal,
    options: MfaChallengeCreationOptions = {},
  ): Promise<ChallengeCreationResult> {
    const principal = toMfaPrincipal(principalInput)
    const step = options.step ?? MfaChallengeStep.CHALLENGE
    if (step === MfaChallengeStep.ENROLL) {
      return this.createEnrollmentChallenge(principal, options)
    }

    const methods = await this.getActiveMethods(principal, options)
    if (methods.length === 0) {
      throw new MfaVerificationServiceError('No MFA methods configured', 400, MFA_NO_METHODS_CONFIGURED_CODE)
    }

    const availableMethods = methods
      .map((method) => {
        const provider = this.mfaProviderRegistry.get(method.type)
        if (!provider || !mfaProviderSupportsAudience(provider, audienceForPrincipal(principal))) return null
        return {
          type: provider.type,
          label: provider.label,
          icon: provider.icon,
          ...(provider.components ? { components: provider.components } : {}),
        }
      })
      .filter((item): item is AvailableMethod => item !== null)
    if (availableMethods.length === 0) {
      throw new MfaVerificationServiceError('No registered MFA providers are available for the configured methods', 400)
    }

    const challengeId = await this.persistChallenge(principal, {
      ...options,
      step,
      tenantId: methods[0].tenantId,
      organizationId: options.organizationId !== undefined
        ? options.organizationId
        : methods[0].organizationId ?? null,
    })

    return {
      challengeId,
      availableMethods,
    }
  }

  async markChallengeVerified(
    challengeId: string,
    principalInput: string | MfaPrincipal,
    methodType?: string | null,
  ): Promise<boolean> {
    const principal = toMfaPrincipal(principalInput)
    const filter = principalFilter(principal)
    const rows = await this.em.getConnection().execute<Array<{ id: string }>>(
      'UPDATE mfa_challenges SET verified_at = ?, method_type = coalesce(?, method_type) WHERE id = ? AND user_id = ? AND principal_type = ? AND verified_at IS NULL RETURNING id',
      [new Date(), methodType ?? null, challengeId, filter.userId, filter.principalType],
    )
    return rows.length > 0
  }

  /**
   * @deprecated Since 0.6 — pass an {@link MfaVerificationAuthScope} bound to the
   *   authenticated user (`auth.sub`). The no-scope overload now treats the caller as
   *   unknown and rejects every challenge lookup with 404; it will be removed in a
   *   future release.
   */
  async prepareChallenge(
    challengeId: string,
    methodType: string,
    context?: MfaProviderRuntimeContext,
  ): Promise<{ clientData?: Record<string, unknown> }>
  async prepareChallenge(
    challengeId: string,
    methodType: string,
    context: MfaProviderRuntimeContext | undefined,
    scope: MfaVerificationAuthScope,
  ): Promise<{ clientData?: Record<string, unknown> }>
  async prepareChallenge(
    challengeId: string,
    methodType: string,
    context?: MfaProviderRuntimeContext,
    scope?: MfaVerificationAuthScope,
  ): Promise<{ clientData?: Record<string, unknown> }> {
    if (!scope) {
      throw new MfaVerificationServiceError('MFA challenge not found', 404)
    }
    const challenge = await this.getValidChallenge(challengeId, scope)
    const principal = this.challengePrincipal(challenge)
    await this.assertMethodAllowedByPolicy(this.challengePolicyContext(challenge), methodType)
    const provider = this.mfaProviderRegistry.get(methodType)
    if (!provider) {
      throw new MfaVerificationServiceError(`MFA provider '${methodType}' is not registered`, 400)
    }

    const method = await this.findMethod(principal, methodType)
    const result = await provider.prepareChallenge(challenge.userId, {
      id: method.id,
      type: method.type,
      userId: method.userId,
      tenantId: method.tenantId,
      organizationId: method.organizationId ?? null,
      secret: method.secret ?? null,
      providerMetadata: method.providerMetadata,
    }, context)

    challenge.methodType = methodType
    challenge.methodId = method.id
    challenge.providerChallenge = result.verifyContext?.challenge ?? null
    await this.em.flush()
    return result
  }

  /**
   * @deprecated Since 0.6 — pass an {@link MfaVerificationAuthScope} bound to the
   *   authenticated user (`auth.sub`). The no-scope overload now treats the caller as
   *   unknown and rejects every challenge lookup with 404; it will be removed in a
   *   future release.
   */
  async verifyChallenge(
    challengeId: string,
    methodType: string,
    payload: unknown,
    runtimeContext?: MfaProviderRuntimeContext,
  ): Promise<boolean>
  async verifyChallenge(
    challengeId: string,
    methodType: string,
    payload: unknown,
    runtimeContext: MfaProviderRuntimeContext | undefined,
    scope: MfaVerificationAuthScope,
  ): Promise<boolean>
  async verifyChallenge(
    challengeId: string,
    methodType: string,
    payload: unknown,
    runtimeContext?: MfaProviderRuntimeContext,
    scope?: MfaVerificationAuthScope,
  ): Promise<boolean> {
    if (!scope) {
      throw new MfaVerificationServiceError('MFA challenge not found', 404)
    }
    const challenge = await this.getValidChallenge(challengeId, scope)
    if (challenge.attempts >= this.securityConfig.mfa.maxAttempts) {
      return false
    }

    const principal = this.challengePrincipal(challenge)
    await this.assertMethodAllowedByPolicy(this.challengePolicyContext(challenge), methodType)

    if (challenge.methodType && challenge.methodType !== methodType) {
      await this.registerFailedAttempt(challenge)
      return false
    }

    const provider = this.mfaProviderRegistry.get(methodType)
    if (!provider) {
      throw new MfaVerificationServiceError(`MFA provider '${methodType}' is not registered`, 400)
    }

    const method = challenge.methodId
      ? await this.findMethodById(principal, challenge.methodId)
      : await this.findMethod(principal, methodType)
    const context: MfaVerifyContext | undefined = challenge.providerChallenge
      ? { challenge: challenge.providerChallenge }
      : undefined
    const verified = await provider.verify(challenge.userId, {
      id: method.id,
      type: method.type,
      userId: method.userId,
      tenantId: method.tenantId,
      organizationId: method.organizationId ?? null,
      secret: method.secret ?? null,
      providerMetadata: method.providerMetadata,
    }, payload, context, runtimeContext)

    if (verified) {
      const claimed = await this.markChallengeVerified(challenge.id, principal, methodType)
      if (!claimed) {
        throw new MfaVerificationServiceError('MFA challenge already verified', 400)
      }
      challenge.verifiedAt = new Date()
      challenge.methodType = methodType
      method.lastUsedAt = new Date()
      await this.em.flush()
      await emitSecurityEvent('security.mfa.verified', {
        userId: challenge.userId,
        principalType: principal.type,
        challengeId: challenge.id,
        methodType,
      })
      return true
    }

    await this.registerFailedAttempt(challenge)
    return false
  }

  async verifyRecoveryCode(userId: string, code: string): Promise<boolean>
  async verifyRecoveryCode(principal: MfaPrincipal, code: string): Promise<boolean>
  async verifyRecoveryCode(principalInput: string | MfaPrincipal, code: string): Promise<boolean> {
    return this.mfaService.verifyRecoveryCode(toMfaPrincipal(principalInput), code)
  }

  async getChallengeForPrincipal(
    challengeId: string,
    principalInput: string | MfaPrincipal,
  ): Promise<MfaChallenge | null> {
    const principal = toMfaPrincipal(principalInput)
    return this.em.findOne(MfaChallenge, {
      id: challengeId,
      ...principalFilter(principal),
    })
  }

  private async getValidChallenge(
    challengeId: string,
    scope: MfaVerificationAuthScope,
  ): Promise<MfaChallenge> {
    const challenge = await this.getChallengeForPrincipal(challengeId, {
      type: normalizePrincipalType(scope.principalType),
      id: scope.userId,
    })
    if (!challenge) {
      throw new MfaVerificationServiceError('MFA challenge not found', 404)
    }
    if (challenge.verifiedAt) {
      throw new MfaVerificationServiceError('MFA challenge already verified', 400)
    }
    if (challenge.expiresAt.getTime() <= Date.now()) {
      throw new MfaVerificationServiceError('MFA challenge expired', 400)
    }
    return challenge
  }

  private async assertMethodAllowedByPolicy(context: PolicyContext, methodType: string): Promise<void> {
    const policy = await this.resolvePolicy(context)
    if (!policy?.isEnforced || !policy.allowedMethods?.length) {
      return
    }
    if (!policy.allowedMethods.includes(methodType)) {
      throw new MfaVerificationServiceError(`MFA method '${methodType}' is not allowed by the enforcement policy`, 403)
    }
  }

  private async registerFailedAttempt(challenge: MfaChallenge): Promise<void> {
    const maxAttempts = this.securityConfig.mfa.maxAttempts
    const principalType = normalizePrincipalType(challenge.principalType)
    const rows = await this.em.getConnection().execute<Array<{ attempts: number }>>(
      'UPDATE mfa_challenges SET attempts = attempts + 1 WHERE id = ? AND principal_type = ? AND verified_at IS NULL AND attempts < ? RETURNING attempts',
      [challenge.id, principalType, maxAttempts],
    )
    const updatedAttempts = rows.length > 0 ? Number(rows[0].attempts) : maxAttempts
    challenge.attempts = updatedAttempts
    if (updatedAttempts >= maxAttempts) {
      const now = new Date()
      await this.em.getConnection().execute(
        'UPDATE mfa_challenges SET expires_at = ? WHERE id = ? AND principal_type = ?',
        [now, challenge.id, principalType],
      )
      challenge.expiresAt = now
    }
  }

  private async getActiveMethods(
    principal: MfaPrincipal,
    options: MfaChallengeCreationOptions = {},
  ): Promise<UserMfaMethod[]> {
    const methods = await this.em.find(
      UserMfaMethod,
      {
        ...principalFilter(principal),
        ...(options.tenantId ? { tenantId: options.tenantId } : {}),
        isActive: true,
        deletedAt: null,
      },
      {
        orderBy: { createdAt: 'asc' },
      },
    )

    const policy = await this.resolvePolicy({
      principal,
      tenantId: options.tenantId ?? methods[0]?.tenantId ?? null,
      organizationId: options.organizationId ?? methods[0]?.organizationId ?? null,
      audience: options.audience,
    })
    if (!policy?.isEnforced || !policy.allowedMethods?.length) {
      return methods
    }

    return methods.filter((method) => policy.allowedMethods?.includes(method.type))
  }

  private async createEnrollmentChallenge(
    principal: MfaPrincipal,
    options: MfaChallengeCreationOptions,
  ): Promise<ChallengeCreationResult> {
    if (!options.tenantId) {
      throw new MfaVerificationServiceError('Tenant is required for an MFA enrolment challenge', 400)
    }
    const policy = await this.resolvePolicy({
      principal,
      tenantId: options.tenantId,
      organizationId: options.organizationId ?? null,
      audience: options.audience,
    })
    const allowedMethods = policy?.isEnforced ? policy.allowedMethods ?? null : null
    const availableMethods = this.mfaProviderRegistry.listAvailable(allowedMethods, audienceForPrincipal(principal)).map((provider) => ({
      type: provider.type,
      label: provider.label,
      icon: provider.icon,
      ...(provider.components ? { components: provider.components } : {}),
    }))
    const challengeId = await this.persistChallenge(principal, {
      ...options,
      step: MfaChallengeStep.ENROLL,
      tenantId: options.tenantId,
    })
    return { challengeId, availableMethods }
  }

  private async persistChallenge(
    principal: MfaPrincipal,
    options: MfaChallengeCreationOptions & { tenantId: string; step: MfaChallengeStep },
  ): Promise<string> {
    const challenge = this.em.create(MfaChallenge, {
      ...principalFilter(principal),
      tenantId: options.tenantId,
      ...(options.organizationId !== undefined ? { organizationId: options.organizationId } : {}),
      ...(options.flow ? { flow: options.flow } : {}),
      step: options.step,
      expiresAt: new Date(Date.now() + this.securityConfig.mfa.challengeTtlMs),
      attempts: 0,
      createdAt: new Date(),
    })
    this.em.persist(challenge)
    await this.em.flush()
    return challenge.id
  }

  private challengePrincipal(challenge: MfaChallenge): MfaPrincipal {
    return { type: normalizePrincipalType(challenge.principalType), id: challenge.userId }
  }

  private challengePolicyContext(challenge: MfaChallenge): PolicyContext {
    return {
      principal: this.challengePrincipal(challenge),
      tenantId: challenge.tenantId,
      organizationId: challenge.organizationId ?? null,
    }
  }

  private async resolvePolicy(context: PolicyContext): Promise<MfaEnforcementPolicy | null> {
    const audience = context.audience ?? audienceForPrincipal(context.principal)
    if (audience === EnforcementAudience.BACKOFFICE && !isCustomerPrincipal(context.principal)) {
      return this.mfaEnforcementService.getEffectivePolicyForUser(context.principal.id)
    }
    if (!context.tenantId) return null
    return this.mfaEnforcementService.resolveEffectivePolicy(
      context.tenantId,
      context.organizationId ?? undefined,
      audience,
    )
  }

  private async findMethod(principal: MfaPrincipal, methodType: string): Promise<UserMfaMethod> {
    const method = await findOneWithDecryption(this.em, UserMfaMethod, {
      ...principalFilter(principal),
      type: methodType,
      isActive: true,
      deletedAt: null,
    })
    if (!method) {
      throw new MfaVerificationServiceError(`MFA method '${methodType}' not found`, 404)
    }
    return method
  }

  private async findMethodById(principal: MfaPrincipal, methodId: string): Promise<UserMfaMethod> {
    const method = await findOneWithDecryption(this.em, UserMfaMethod, {
      id: methodId,
      ...principalFilter(principal),
      isActive: true,
      deletedAt: null,
    })
    if (!method) {
      throw new MfaVerificationServiceError(`MFA method '${methodId}' not found`, 404)
    }
    return method
  }
}

export default MfaVerificationService
