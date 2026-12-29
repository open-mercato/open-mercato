<<<<<<< HEAD
import type { EntityManager } from '@mikro-orm/postgresql'
import { MfaChallenge, UserMfaMethod } from '../data/entities'
=======
import { LockMode, TransactionContext, type EntityManager } from '@mikro-orm/postgresql'
import { ZodError } from 'zod'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  EnforcementAudience,
  MfaChallenge,
  MfaChallengeFlow,
  MfaChallengeStep,
  type MfaEnforcementPolicy,
  MfaVerificationState,
  UserMfaMethod,
} from '../data/entities'
>>>>>>> 17f0e05f59 (fix(security): invalidate stale portal MFA setup challenges once an allowed factor is enrolled (#13944) (#14500))
import type { MfaProviderRegistry } from '../lib/mfa-provider-registry'
import { emitSecurityEvent } from '../events'
import type { MfaService } from './MfaService'
import type { MfaEnforcementService } from './MfaEnforcementService'
import type { MfaProviderRuntimeContext, MfaVerifyContext } from '../lib/mfa-provider-interface'
import type { SecurityModuleConfig } from '../lib/security-config'
import { readSecurityModuleConfig } from '../lib/security-config'
<<<<<<< HEAD
import { MFA_NO_METHODS_CONFIGURED_CODE } from '../lib/mfa-error-codes'
=======
import { persistSignInMfaReceipt, reportSignInMfaFailure, type SignInMfaIdentity } from '../lib/sign-in-mfa-receipt'
import { MFA_ENROLLMENT_REQUIRED_CODE, MFA_NO_METHODS_CONFIGURED_CODE } from '../lib/mfa-error-codes'
import {
  audienceForPrincipal,
  enrollmentLockKey,
  isCustomerPrincipal,
  normalizePrincipalType,
  principalFilter,
  toMfaPrincipal,
  type MfaPrincipal,
  type MfaPrincipalType,
} from '../lib/mfa-principal'
import { mfaVerificationLockKey } from '../lib/mfa-verification-lock'
>>>>>>> 17f0e05f59 (fix(security): invalidate stale portal MFA setup challenges once an allowed factor is enrolled (#13944) (#14500))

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

<<<<<<< HEAD
  async createChallenge(userId: string): Promise<ChallengeCreationResult> {
    const methods = await this.getActiveMethods(userId)
    if (methods.length === 0) {
=======
  async createChallenge(userId: string, signIn?: SignInMfaIdentity): Promise<ChallengeCreationResult>
  async createChallenge(
    principal: MfaPrincipal,
    options?: MfaChallengeCreationOptions,
  ): Promise<ChallengeCreationResult>
  async createChallenge(
    principalInput: string | MfaPrincipal,
    secondArg?: SignInMfaIdentity | MfaChallengeCreationOptions,
  ): Promise<ChallengeCreationResult> {
    const options: MfaChallengeCreationOptions = isSignInMfaIdentity(secondArg)
      ? { signIn: secondArg }
      : (secondArg ?? {})
    const signIn = options.signIn
    const principal = toMfaPrincipal(principalInput)
    const step = options.step ?? MfaChallengeStep.CHALLENGE
    if (step === MfaChallengeStep.ENROLL) {
      return this.createEnrollmentChallenge(principal, options)
    }

    const { eligibleMethods, hasActiveMethods, isEnforced } = await this.getChallengeMethods(principal, options)
    if (!hasActiveMethods) {
      throw new MfaVerificationServiceError(
        'No MFA methods configured',
        400,
        isEnforced && signIn ? MFA_ENROLLMENT_REQUIRED_CODE : MFA_NO_METHODS_CONFIGURED_CODE,
      )
    }

    if (eligibleMethods.length === 0) {
      throw new MfaVerificationServiceError('[internal] No configured MFA methods are allowed by the effective policy', 400)
    }

    const availableMethods = this.toAvailableMethods(eligibleMethods, principal)
    if (availableMethods.length === 0) {
      throw new MfaVerificationServiceError('No registered MFA providers are available for the configured methods', 400)
    }

    const persistOptions = {
      ...options,
      step,
      tenantId: eligibleMethods[0].tenantId,
      organizationId: options.organizationId !== undefined
        ? options.organizationId
        : eligibleMethods[0].organizationId ?? null,
    }
    if (signIn && !isCustomerPrincipal(principal) && signIn.tenantId === persistOptions.tenantId && signIn.userId === principal.id) {
      try {
        const challengeId = await this.em.transactional(async (em) => {
          const challenge = em.create(MfaChallenge, {
            ...principalFilter(principal),
            tenantId: persistOptions.tenantId,
            ...(persistOptions.organizationId !== undefined ? { organizationId: persistOptions.organizationId } : {}),
            ...(persistOptions.flow ? { flow: persistOptions.flow } : {}),
            step: persistOptions.step,
            signInAttemptId: signIn.attemptId,
            expiresAt: new Date(Date.now() + this.securityConfig.mfa.challengeTtlMs),
            attempts: 0,
            createdAt: new Date(),
          })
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

    const challengeId = await this.persistChallenge(principal, persistOptions)

    return {
      challengeId,
      availableMethods,
    }
  }

  private activeEm(): EntityManager {
    return (TransactionContext.getEntityManager(this.em.name) as EntityManager | undefined) ?? this.em
  }

  async markChallengeVerified(
    challengeId: string,
    principalInput: string | MfaPrincipal,
    methodType?: string | null,
  ): Promise<boolean> {
    const principal = toMfaPrincipal(principalInput)
    const filter = principalFilter(principal)
    const now = new Date()
    const rows = await this.activeEm().execute<Array<{ id: string }>>(
      'UPDATE mfa_challenges SET verified_at = ?, method_type = coalesce(?, method_type) WHERE id = ? AND user_id = ? AND principal_type = ? AND verified_at IS NULL AND expires_at > ? RETURNING id',
      [now, methodType ?? null, challengeId, filter.userId, filter.principalType, now],
    )
    return rows.length > 0
  }

  async expirePendingEnrollmentChallenges(
    principalInput: string | MfaPrincipal,
    options: {
      tenantId?: string
      excludeChallengeId?: string
      invalidatePendingSetups?: boolean
      excludeSetupId?: string
    } = {},
  ): Promise<number> {
    const principal = toMfaPrincipal(principalInput)
    const now = new Date()
    const em = this.activeEm()
    const expiredCount = await em.nativeUpdate(
      MfaChallenge,
      {
        ...principalFilter(principal),
        ...(options.tenantId ? { tenantId: options.tenantId } : {}),
        ...(options.excludeChallengeId ? { id: { $ne: options.excludeChallengeId } } : {}),
        step: MfaChallengeStep.ENROLL,
        verifiedAt: null,
        expiresAt: { $gt: now },
      },
      { expiresAt: now },
    )
    if (options.invalidatePendingSetups) {
      const excludedHashes = options.excludeSetupId ? lookupHashCandidates(options.excludeSetupId) : []
      await em.nativeUpdate(
        UserMfaMethod,
        {
          ...principalFilter(principal),
          ...(options.tenantId ? { tenantId: options.tenantId } : {}),
          isActive: false,
          deletedAt: null,
          ...(excludedHashes.length > 0
            ? {
                $or: [
                  { secretHash: { $nin: excludedHashes } },
                  { secretHash: null, secret: { $ne: options.excludeSetupId } },
                  { secretHash: null, secret: null },
                ],
              }
            : {}),
        },
        { deletedAt: now, updatedAt: now },
      )
    }
    return expiredCount
  }

  async runWithEnrollmentConfirmationLock<T>(
    principalInput: string | MfaPrincipal,
    tenantId: string,
    work: () => Promise<T>,
    options: { mode?: 'try' | 'wait' } = {},
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const principal = toMfaPrincipal(principalInput)
    const lockKey = `${enrollmentLockKey(principal)}:${tenantId}:confirm`
    const mode = options.mode ?? 'try'
    return this.em.transactional(async (transactionalEm) => {
      if (mode === 'wait') {
        await transactionalEm.execute(
          'select pg_advisory_xact_lock(hashtextextended(?::text, 0))',
          [lockKey],
        )
      } else {
        const [lock] = await transactionalEm.execute<Array<{ locked: boolean }>>(
          'select pg_try_advisory_xact_lock(hashtextextended(?::text, 0)) as locked',
          [lockKey],
        )
        if (!lock?.locked) return { acquired: false as const }
      }
      const value = await work()
      return { acquired: true as const, value }
    })
  }

  async releaseChallengeClaim(challengeId: string, principalInput: string | MfaPrincipal): Promise<void> {
    const principal = toMfaPrincipal(principalInput)
    const filter = principalFilter(principal)
    await this.activeEm().execute(
      'UPDATE mfa_challenges SET verified_at = NULL, method_type = NULL WHERE id = ? AND user_id = ? AND principal_type = ? AND verified_at IS NOT NULL',
      [challengeId, filter.userId, filter.principalType],
    )
  }

  async describeChallenge(challengeId: string, scope: MfaVerificationAuthScope): Promise<ChallengeCreationResult> {
    const challenge = await this.getValidChallenge(challengeId, scope)
    const principal = this.challengePrincipal(challenge)
    const { eligibleMethods } = await this.getChallengeMethods(principal)
    const availableMethods = this.toAvailableMethods(eligibleMethods, principal)
    if (availableMethods.length === 0) {
>>>>>>> 17f0e05f59 (fix(security): invalidate stale portal MFA setup challenges once an allowed factor is enrolled (#13944) (#14500))
      throw new MfaVerificationServiceError('No MFA methods configured', 400, MFA_NO_METHODS_CONFIGURED_CODE)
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

    const challenge = this.em.create(MfaChallenge, {
      userId,
      tenantId: methods[0].tenantId,
      expiresAt: new Date(Date.now() + this.securityConfig.mfa.challengeTtlMs),
      attempts: 0,
      createdAt: new Date(),
    })
    this.em.persist(challenge)
    await this.em.flush()

    return {
      challengeId: challenge.id,
      availableMethods,
    }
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
      challenge.verifiedAt = new Date()
      challenge.methodType = methodType
      method.lastUsedAt = new Date()
      await this.em.flush()
      await emitSecurityEvent('security.mfa.verified', {
        userId: challenge.userId,
        challengeId: challenge.id,
        methodType,
      })
      return true
    }

    await this.registerFailedAttempt(challenge)
    return false
  }

<<<<<<< HEAD
  async verifyRecoveryCode(userId: string, code: string): Promise<boolean> {
    return this.mfaService.verifyRecoveryCode(userId, code)
=======
  async verifyRecoveryCode(
    userId: string,
    code: string,
    scope?: Pick<MfaVerificationAuthScope, 'tenantId' | 'sessionId'>,
  ): Promise<boolean>
  async verifyRecoveryCode(
    principal: MfaPrincipal,
    code: string,
    scope?: Pick<MfaVerificationAuthScope, 'tenantId' | 'sessionId'>,
  ): Promise<boolean>
  async verifyRecoveryCode(
    principalInput: string | MfaPrincipal,
    code: string,
    scope?: Pick<MfaVerificationAuthScope, 'tenantId' | 'sessionId'>,
  ): Promise<boolean> {
    const principal = toMfaPrincipal(principalInput)
    const verified = await this.mfaService.verifyRecoveryCode(principal, code)
    if (isCustomerPrincipal(principal)) return verified
    const { tenantId, sessionId } = scope ?? {}
    if (!verified || !tenantId || !sessionId || !readSignInActivityConfig().enabled) return verified

    const verifiedAt = new Date()
    let challenge: MfaChallenge | null = null
    try {
      challenge = await this.em.transactional(async (em) => {
        const exactChallenge = await findOneWithDecryption(em, MfaChallenge, {
          tenantId,
          ...principalFilter(principal),
          signInAttemptId: sessionId,
        }, { refresh: true }, { tenantId })
        if (exactChallenge) exactChallenge.verifiedAt ??= verifiedAt
        return exactChallenge
      })
    } catch {
      reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
      try {
        await emitSecurityEvent(
          'security.mfa.verified',
          {
            userId: principal.id,
            principalType: principal.type,
            signInAttemptId: sessionId,
            methodType: 'recovery',
            verifiedAt: verifiedAt.toISOString(),
          },
          { tenantId, persistent: true },
        )
      } catch {
        reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
      }
      return verified
    }
    if (challenge) await this.recordVerifiedChallenge(challenge, 'recovery')
    return verified
  }

  private async recordVerifiedChallenge(challenge: MfaChallenge, methodType: string): Promise<void> {
    const { userId, tenantId, id: challengeId, signInAttemptId, verifiedAt } = challenge
    const principalType = normalizePrincipalType(challenge.principalType)
    const event = { userId, principalType, challengeId, methodType }
    if (!signInAttemptId || !verifiedAt) {
      await emitSecurityEvent('security.mfa.verified', event)
      return
    }

    let receiptFailed = false
    try {
      await this.em.transactional((em) => persistSignInMfaReceipt(
        em,
        { tenantId, userId, attemptId: signInAttemptId },
        { status: 'verified', challengeId, verifiedAt },
      ))
    } catch {
      receiptFailed = true
      reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
    }

    try {
      await emitSecurityEvent('security.mfa.verified', event, {
        tenantId,
        ...(receiptFailed ? { persistent: true } : {}),
      })
    } catch {
      reportSignInMfaFailure('security.sign_in_mfa_receipt_failed')
    }
  }

  async verifyRecoveryCodeForChallenge(
    challengeId: string,
    principalInput: string | MfaPrincipal,
    code: string,
  ): Promise<RecoveryChallengeResult> {
    const principal = toMfaPrincipal(principalInput)
    const filter = principalFilter(principal)
    const maxAttempts = this.securityConfig.mfa.maxAttempts
    const result = await this.em.transactional(async (transactionalEm): Promise<RecoveryChallengeResult> => {
      const now = new Date()
      const [challenge] = await transactionalEm.execute<Array<{ id: string; attempts: number }>>(
        'SELECT id, attempts FROM mfa_challenges WHERE id = ? AND user_id = ? AND principal_type = ? AND verified_at IS NULL AND expires_at > ? AND attempts < ? FOR UPDATE',
        [challengeId, filter.userId, filter.principalType, now, maxAttempts],
      )
      if (!challenge) return { status: 'gone' }

      if (!(await this.mfaService.claimRecoveryCode(principal, code, transactionalEm))) {
        const attempts = Number(challenge.attempts) + 1
        if (attempts >= maxAttempts) {
          await transactionalEm.execute(
            'UPDATE mfa_challenges SET attempts = ?, expires_at = ? WHERE id = ? AND user_id = ? AND principal_type = ?',
            [attempts, now, challengeId, filter.userId, filter.principalType],
          )
        } else {
          await transactionalEm.execute(
            'UPDATE mfa_challenges SET attempts = ? WHERE id = ? AND user_id = ? AND principal_type = ?',
            [attempts, challengeId, filter.userId, filter.principalType],
          )
        }
        return { status: 'invalid', attemptsRemaining: Math.max(0, maxAttempts - attempts) }
      }

      await transactionalEm.execute(
        'UPDATE mfa_challenges SET verified_at = ?, method_type = ? WHERE id = ? AND user_id = ? AND principal_type = ?',
        [now, RECOVERY_CODE_METHOD_TYPE, challengeId, filter.userId, filter.principalType],
      )
      return { status: 'verified' }
    })
    if (result.status === 'verified') {
      await this.mfaService.emitRecoveryCodeUsed(principal)
    }
    return result
  }

  async getChallengeForPrincipal(
    challengeId: string,
    principalInput: string | MfaPrincipal,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<MfaChallenge | null> {
    const principal = toMfaPrincipal(principalInput)
    return findOneWithDecryption(
      this.activeEm(),
      MfaChallenge,
      {
        id: challengeId,
        ...principalFilter(principal),
      },
      { refresh: true },
      scope ? { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId ?? null } : undefined,
    )
>>>>>>> 17f0e05f59 (fix(security): invalidate stale portal MFA setup challenges once an allowed factor is enrolled (#13944) (#14500))
  }

  private async getValidChallenge(
    challengeId: string,
    scope: MfaVerificationAuthScope,
  ): Promise<MfaChallenge> {
    const challenge = await this.em.findOne(MfaChallenge, {
      id: challengeId,
      userId: scope.userId,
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

  private async getActiveMethods(userId: string): Promise<UserMfaMethod[]> {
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
      return methods
    }

    return methods.filter((method) => policy.allowedMethods?.includes(method.type))
  }

  private async findMethod(userId: string, methodType: string): Promise<UserMfaMethod> {
    const method = await this.em.findOne(UserMfaMethod, {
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
    const method = await this.em.findOne(UserMfaMethod, {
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

export default MfaVerificationService
