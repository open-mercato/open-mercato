import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { MfaChallenge, UserMfaMethod } from '../data/entities'
import type { MfaProviderRegistry } from '../lib/mfa-provider-registry'
import { emitSecurityEvent } from '../events'
import type { MfaService } from './MfaService'
import type { MfaEnforcementService } from './MfaEnforcementService'
import type { MfaProviderRuntimeContext, MfaVerifyContext } from '../lib/mfa-provider-interface'
import type { SecurityModuleConfig } from '../lib/security-config'
import { readSignInActivityConfig } from '../lib/sign-in-activity-config'
import { readSecurityModuleConfig } from '../lib/security-config'
import { persistSignInMfaReceipt, reportSignInMfaFailure, type SignInMfaIdentity } from '../lib/sign-in-mfa-receipt'
import { MFA_ENROLLMENT_REQUIRED_CODE, MFA_NO_METHODS_CONFIGURED_CODE } from '../lib/mfa-error-codes'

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
  tenantId?: string | null
  sessionId?: string | null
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

class SignInReceiptWriteError extends Error {}

export class MfaVerificationService {
  constructor(
    private readonly em: EntityManager,
    private readonly mfaProviderRegistry: MfaProviderRegistry,
    private readonly mfaService: MfaService,
    private readonly mfaEnforcementService: MfaEnforcementService,
    private readonly securityConfig: SecurityModuleConfig = readSecurityModuleConfig(),
  ) {}

  async createChallenge(userId: string, signIn?: SignInMfaIdentity): Promise<ChallengeCreationResult> {
    const { methods, isEnforced } = await this.getActiveMethods(userId)
    if (methods.length === 0) {
      throw new MfaVerificationServiceError(
        'No MFA methods configured',
        400,
        isEnforced && signIn ? MFA_ENROLLMENT_REQUIRED_CODE : MFA_NO_METHODS_CONFIGURED_CODE,
      )
    }

    const availableMethods = methods
      .map((method) => {
        const provider = this.mfaProviderRegistry.get(method.type)
        if (!provider) return null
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

    const challengeData = {
      userId,
      tenantId: methods[0].tenantId,
      expiresAt: new Date(Date.now() + this.securityConfig.mfa.challengeTtlMs),
      attempts: 0,
      createdAt: new Date(),
    }
    if (signIn && signIn.tenantId === challengeData.tenantId && signIn.userId === userId) {
      try {
        const challengeId = await this.em.transactional(async (em) => {
          const challenge = em.create(MfaChallenge, { ...challengeData, signInAttemptId: signIn.attemptId })
          em.persist(challenge)
          await em.flush()
          await withSignInReceiptWrite(() => persistSignInMfaReceipt(em, signIn, {
            status: 'pending', challengeId: challenge.id,
          }))
          return challenge.id
        })
        return { challengeId, availableMethods }
      } catch (error) {
        if (!(error instanceof SignInReceiptWriteError)) throw error
        reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
      }
    } else if (signIn) {
      reportSignInMfaFailure('security.sign_in_mfa_claims_invalid')
    }

    const challenge = this.em.create(MfaChallenge, challengeData)
    this.em.persist(challenge)
    await this.em.flush()
    return { challengeId: challenge.id, availableMethods }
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
    await this.assertMethodAllowedByPolicy(challenge.userId, methodType)
    const provider = this.mfaProviderRegistry.get(methodType)
    if (!provider) {
      throw new MfaVerificationServiceError(`MFA provider '${methodType}' is not registered`, 400)
    }

    const method = await this.findMethod(challenge.userId, methodType)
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

    await this.assertMethodAllowedByPolicy(challenge.userId, methodType)

    if (challenge.methodType && challenge.methodType !== methodType) {
      await this.registerFailedAttempt(challenge)
      return false
    }

    const provider = this.mfaProviderRegistry.get(methodType)
    if (!provider) {
      throw new MfaVerificationServiceError(`MFA provider '${methodType}' is not registered`, 400)
    }

    const method = challenge.methodId
      ? await this.findMethodById(challenge.userId, challenge.methodId)
      : await this.findMethod(challenge.userId, methodType)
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
      const verifiedAt = new Date()
      const attemptId = challenge.signInAttemptId
      const markVerified = async (em: EntityManager) => {
        challenge.verifiedAt = verifiedAt
        challenge.methodType = methodType
        method.lastUsedAt = verifiedAt
        await em.flush()
      }
      let retryAuditReceipt = false
      if (attemptId) {
        try {
          await this.em.transactional(async (em) => {
            await withSignInReceiptWrite(() => persistSignInMfaReceipt(em, {
              tenantId: challenge.tenantId,
              userId: challenge.userId,
              attemptId,
            }, { status: 'verified', challengeId: challenge.id, verifiedAt }))
            await markVerified(em)
          })
        } catch (error) {
          if (!(error instanceof SignInReceiptWriteError)) throw error
          reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
          retryAuditReceipt = true
          await markVerified(this.em)
        }
      } else {
        await markVerified(this.em)
      }
      const event = { userId: challenge.userId, challengeId: challenge.id, methodType }
      if (attemptId) {
        try {
          await emitSecurityEvent('security.mfa.verified', event, {
            tenantId: challenge.tenantId,
            ...(retryAuditReceipt ? { persistent: true } : {}),
          })
        } catch {
          reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
        }
      } else {
        await emitSecurityEvent('security.mfa.verified', event)
      }
      return true
    }

    await this.registerFailedAttempt(challenge)
    return false
  }

  async verifyRecoveryCode(
    userId: string,
    code: string,
    scope?: Pick<MfaVerificationAuthScope, 'tenantId' | 'sessionId'>,
  ): Promise<boolean> {
    const verified = await this.mfaService.verifyRecoveryCode(userId, code)
    const { tenantId, sessionId } = scope ?? {}
    if (!verified || !tenantId || !sessionId || !readSignInActivityConfig().enabled) return verified

    try {
      await this.em.transactional(async (em) => {
        const challenge = await findOneWithDecryption(em, MfaChallenge, {
          tenantId, userId, signInAttemptId: sessionId,
        }, undefined, { tenantId })
        if (!challenge) return
        await persistSignInMfaReceipt(em, { tenantId, userId, attemptId: sessionId }, {
          status: 'verified', challengeId: challenge.id, verifiedAt: new Date(),
        })
      })
    } catch {
      reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
    }
    return verified
  }

  private async getValidChallenge(
    challengeId: string,
    scope: MfaVerificationAuthScope,
  ): Promise<MfaChallenge> {
    const challenge = await this.em.findOne(MfaChallenge, {
      id: challengeId,
      userId: scope.userId,
    })
    if (
      !challenge
      || (challenge.signInAttemptId && (
        (scope.tenantId !== undefined && scope.tenantId !== challenge.tenantId)
        || (scope.sessionId !== undefined && scope.sessionId !== challenge.signInAttemptId)
      ))
    ) {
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

  private async assertMethodAllowedByPolicy(userId: string, methodType: string): Promise<void> {
    const policy = await this.mfaEnforcementService.getEffectivePolicyForUser(userId)
    if (!policy?.isEnforced || !policy.allowedMethods?.length) {
      return
    }
    if (!policy.allowedMethods.includes(methodType)) {
      throw new MfaVerificationServiceError(`MFA method '${methodType}' is not allowed by the enforcement policy`, 403)
    }
  }

  private async registerFailedAttempt(challenge: MfaChallenge): Promise<void> {
    const maxAttempts = this.securityConfig.mfa.maxAttempts
    const rows = await this.em.getConnection().execute<Array<{ attempts: number }>>(
      'UPDATE mfa_challenges SET attempts = attempts + 1 WHERE id = ? AND verified_at IS NULL AND attempts < ? RETURNING attempts',
      [challenge.id, maxAttempts],
    )
    const updatedAttempts = rows.length > 0 ? Number(rows[0].attempts) : maxAttempts
    challenge.attempts = updatedAttempts
    if (updatedAttempts >= maxAttempts) {
      const now = new Date()
      await this.em.getConnection().execute(
        'UPDATE mfa_challenges SET expires_at = ? WHERE id = ?',
        [now, challenge.id],
      )
      challenge.expiresAt = now
    }
  }

  private async getActiveMethods(userId: string): Promise<{ methods: UserMfaMethod[]; isEnforced: boolean }> {
    const methods = await this.em.find(
      UserMfaMethod,
      {
        userId,
        isActive: true,
        deletedAt: null,
      },
      {
        orderBy: { createdAt: 'asc' },
      },
    )

    const policy = await this.mfaEnforcementService.getEffectivePolicyForUser(userId)
    if (!policy?.isEnforced || !policy.allowedMethods?.length) {
      return { methods, isEnforced: policy?.isEnforced ?? false }
    }

    return { methods: methods.filter((method) => policy.allowedMethods?.includes(method.type)), isEnforced: true }
  }

  private async findMethod(userId: string, methodType: string): Promise<UserMfaMethod> {
    const method = await findOneWithDecryption(this.em, UserMfaMethod, {
      userId,
      type: methodType,
      isActive: true,
      deletedAt: null,
    })
    if (!method) {
      throw new MfaVerificationServiceError(`MFA method '${methodType}' not found`, 404)
    }
    return method
  }

  private async findMethodById(userId: string, methodId: string): Promise<UserMfaMethod> {
    const method = await findOneWithDecryption(this.em, UserMfaMethod, {
      id: methodId,
      userId,
      isActive: true,
      deletedAt: null,
    })
    if (!method) {
      throw new MfaVerificationServiceError(`MFA method '${methodId}' not found`, 404)
    }
    return method
  }
}

async function withSignInReceiptWrite<Result>(write: () => Promise<Result>): Promise<Result> {
  try {
    return await write()
  } catch {
    throw new SignInReceiptWriteError('[internal] Sign-in MFA receipt write failed')
  }
}

export default MfaVerificationService
