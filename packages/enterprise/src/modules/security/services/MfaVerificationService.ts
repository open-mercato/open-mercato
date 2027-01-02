import { LockMode, TransactionContext, type EntityManager } from '@mikro-orm/postgresql'
import { ZodError } from 'zod'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { deriveStaffSignInAttemptId } from '@open-mercato/shared/lib/events/staff-sign-in'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  EnforcementAudience,
  MfaChallenge,
  MfaChallengeFlow,
  MfaChallengeStep,
  type MfaEnforcementPolicy,
  MfaVerificationState,
  UserMfaMethod,
} from '../data/entities'
import type { MfaProviderRegistry } from '../lib/mfa-provider-registry'
import { emitSecurityEvent } from '../events'
import type { MfaService } from './MfaService'
import type { MfaEnforcementService } from './MfaEnforcementService'
import {
  mfaProviderSupportsAudience,
  type MfaMethodRecord,
  type MfaProviderRuntimeContext,
  type MfaVerifyContext,
} from '../lib/mfa-provider-interface'
import type { SecurityModuleConfig } from '../lib/security-config'
import { readSignInActivityConfig } from '../lib/sign-in-activity-config'
import { readSecurityModuleConfig } from '../lib/security-config'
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

export const RECOVERY_CODE_METHOD_TYPE = 'recovery_code'

export type RecoveryChallengeResult =
  | { status: 'verified' }
  | { status: 'invalid'; attemptsRemaining: number }
  | { status: 'gone' }

export type StaffRecoveryChallengeScope = {
  challengeId?: string | null
  tenantId?: string | null
  sessionId?: string | null
}

export type StaffRecoveryChallengeResult =
  | { status: 'verified' }
  | { status: 'invalid'; attemptsRemaining: number }
  | { status: 'gone' }
  | { status: 'locked' }

export type MfaVerificationAuthScope = {
  userId: string
  tenantId?: string | null
  sessionId?: string | null
  principalType?: MfaPrincipalType
}

export type MfaChallengeCreationOptions = {
  flow?: MfaChallengeFlow | null
  step?: MfaChallengeStep
  tenantId?: string
  organizationId?: string | null
  audience?: EnforcementAudience
  signIn?: SignInMfaIdentity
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

class SignInReceiptWriteError extends Error {}

const verificationLogger = createLogger('security').child({ component: 'mfa-verification' })

function reportPostCommitMfaEventFailure(
  error: unknown,
  code:
    | 'security.mfa_verification_locked_event_failed'
    | 'security.mfa_recovery_used_event_failed'
    | 'security.mfa_verified_event_failed',
  message: string,
): void {
  try {
    verificationLogger.warn(message, { err: error, code })
  } catch {
    // Never let a logger fault fail a committed MFA state transition.
  }
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'security', code })
  } catch {
    // Degrade gracefully when telemetry reporting fails.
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
      throw new MfaVerificationServiceError('No MFA methods configured', 400, MFA_NO_METHODS_CONFIGURED_CODE)
    }
    return { challengeId: challenge.id, availableMethods }
  }

  private toAvailableMethods(methods: UserMfaMethod[], principal: MfaPrincipal): AvailableMethod[] {
    return methods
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
    const initialChallenge = await this.getValidChallenge(challengeId, scope)
    const principalType = normalizePrincipalType(initialChallenge.principalType)
    await this.assertMethodAllowedByPolicy(this.challengePolicyContext(initialChallenge), methodType)
    const result = await this.em.transactional(async (transactionalEm) => {
      const initialPrincipal = this.challengePrincipal(initialChallenge)
      const [lock] = await transactionalEm.execute<Array<{ locked: boolean }>>(
        'select pg_try_advisory_xact_lock(hashtextextended(?::text, 0)) as locked',
        [mfaVerificationLockKey(initialChallenge.tenantId, initialPrincipal.id, initialPrincipal.type)],
      )
      if (!lock?.locked) return { verified: false }

      const challenge = await this.getValidChallenge(challengeId, scope, transactionalEm, LockMode.PESSIMISTIC_WRITE)
      const principal = this.challengePrincipal(challenge)
      const now = new Date()
      const state = await this.getVerificationState(transactionalEm, challenge, now)
      if (state.lockedUntil && state.lockedUntil > now) return { verified: false }
      if (challenge.attempts >= this.securityConfig.mfa.maxAttempts) return { verified: false }
      if (state.resetAt <= now) {
        state.attempts = 0
        state.lockedUntil = null
        state.resetAt = new Date(now.getTime() + this.securityConfig.mfa.challengeTtlMs)
      }

      if (challenge.methodType && challenge.methodType !== methodType) {
        return this.registerFailedAttempt(challenge, state, now)
      }
      const provider = this.mfaProviderRegistry.get(methodType)
      if (!provider) {
        throw new MfaVerificationServiceError(`MFA provider '${methodType}' is not registered`, 400)
      }
      const method = await findOneWithDecryption(transactionalEm, UserMfaMethod, {
        ...(challenge.methodId ? { id: challenge.methodId } : { type: methodType }),
        ...principalFilter(principal),
        tenantId: challenge.tenantId,
        isActive: true,
        deletedAt: null,
      }, { refresh: true }, { tenantId: challenge.tenantId })
      if (!method || method.type !== methodType) {
        throw new MfaVerificationServiceError('MFA method not found', 404)
      }
      const context: MfaVerifyContext | undefined = challenge.providerChallenge
        ? { challenge: challenge.providerChallenge }
        : undefined
      const providerMethod: MfaMethodRecord = {
        id: method.id,
        type: method.type,
        userId: method.userId,
        tenantId: method.tenantId,
        organizationId: method.organizationId ?? null,
        secret: method.secret ?? null,
        providerMetadata: structuredClone(method.providerMetadata),
      }
      let verified: boolean
      try {
        verified = await provider.verify(challenge.userId, providerMethod, payload, context, runtimeContext)
      } catch (error) {
        if (!(error instanceof ZodError)) throw error
        return { ...this.registerFailedAttempt(challenge, state, now), validationError: error }
      }
      if (!verified) return this.registerFailedAttempt(challenge, state, now)

      challenge.verifiedAt = now
      challenge.methodType = methodType
      method.providerMetadata = providerMethod.providerMetadata
      method.lastUsedAt = now
      state.attempts = 0
      state.lockedUntil = null
      state.resetAt = new Date(now.getTime() + this.securityConfig.mfa.challengeTtlMs)
      return { verified: true, challenge }
    })

    if ('lockedUntil' in result && result.lockedUntil) {
      await emitSecurityEvent('security.mfa.verification_locked', {
        userId: scope.userId,
        principalType,
        tenantId: initialChallenge.tenantId,
        lockedUntil: result.lockedUntil.toISOString(),
      })
    }
    if ('challenge' in result && result.challenge) {
      await this.recordVerifiedChallenge(result.challenge, methodType)
    }
    if ('validationError' in result) throw result.validationError
    return result.verified
  }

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
    const attemptId = deriveStaffSignInAttemptId(sessionId)
    let challenge: MfaChallenge | null = null
    try {
      challenge = await this.em.transactional(async (em) => {
        const exactChallenge = await findOneWithDecryption(em, MfaChallenge, {
          tenantId,
          ...principalFilter(principal),
          signInAttemptId: attemptId,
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
            signInAttemptId: attemptId,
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

  async verifyStaffRecoveryChallenge(
    userId: string,
    code: string,
    scope: StaffRecoveryChallengeScope = {},
  ): Promise<StaffRecoveryChallengeResult> {
    const principal = toMfaPrincipal(userId)
    let lockTenantId = scope.tenantId ?? null
    if (!lockTenantId) {
      const initialChallenge = await this.findStaffRecoveryChallenge(this.em, principal, scope)
      if (!initialChallenge) return { status: 'gone' }
      lockTenantId = initialChallenge.tenantId
    }

    const maxAttempts = this.securityConfig.mfa.maxAttempts
    const outcome = await this.em.transactional(async (transactionalEm) => {
      const [lock] = await transactionalEm.execute<Array<{ locked: boolean }>>(
        'select pg_try_advisory_xact_lock(hashtextextended(?::text, 0)) as locked',
        [mfaVerificationLockKey(lockTenantId, principal.id, principal.type)],
      )
      if (!lock?.locked) return { status: 'locked' as const }

      const txNow = new Date()
      const challenge = await this.findStaffRecoveryChallenge(
        transactionalEm,
        principal,
        scope,
        LockMode.PESSIMISTIC_WRITE,
      )
      if (
        !challenge
        || challenge.step !== MfaChallengeStep.CHALLENGE
        || challenge.verifiedAt
        || challenge.expiresAt.getTime() <= txNow.getTime()
        || challenge.attempts >= maxAttempts
      ) {
        return { status: 'gone' as const }
      }

      const state = await this.getVerificationState(transactionalEm, challenge, txNow)
      if (state.lockedUntil && state.lockedUntil > txNow) {
        return { status: 'locked' as const }
      }
      if (state.resetAt <= txNow) {
        state.attempts = 0
        state.lockedUntil = null
        state.resetAt = new Date(txNow.getTime() + this.securityConfig.mfa.challengeTtlMs)
      }

      const claimed = await this.mfaService.claimRecoveryCode(principal, code, transactionalEm, challenge.tenantId)
      if (!claimed) {
        const failure = this.registerFailedAttempt(challenge, state, txNow)
        if (failure.lockedUntil) {
          challenge.expiresAt = txNow
        }
        const attemptsRemaining = Math.max(
          0,
          Math.min(maxAttempts - challenge.attempts, maxAttempts - state.attempts),
        )
        return {
          status: 'invalid' as const,
          attemptsRemaining,
          lockedUntil: failure.lockedUntil,
          tenantId: challenge.tenantId,
        }
      }

      challenge.verifiedAt = txNow
      challenge.methodType = RECOVERY_CODE_METHOD_TYPE
      state.attempts = 0
      state.lockedUntil = null
      state.resetAt = new Date(txNow.getTime() + this.securityConfig.mfa.challengeTtlMs)
      return { status: 'verified' as const, challenge }
    })

    if (outcome.status === 'invalid' && outcome.lockedUntil) {
      try {
        await emitSecurityEvent('security.mfa.verification_locked', {
          userId: principal.id,
          principalType: principal.type,
          tenantId: outcome.tenantId,
          lockedUntil: outcome.lockedUntil.toISOString(),
        })
      } catch (error) {
        reportPostCommitMfaEventFailure(
          error,
          'security.mfa_verification_locked_event_failed',
          'Failed to emit security.mfa.verification_locked after committing staff recovery lockout',
        )
      }
    }

    if (outcome.status === 'verified') {
      try {
        await this.mfaService.emitRecoveryCodeUsed(principal)
      } catch (error) {
        reportPostCommitMfaEventFailure(
          error,
          'security.mfa_recovery_used_event_failed',
          'Failed to emit security.recovery.used after committing staff recovery verification',
        )
      }
      try {
        await this.recordVerifiedChallenge(outcome.challenge, 'recovery')
      } catch (error) {
        reportPostCommitMfaEventFailure(
          error,
          'security.mfa_verified_event_failed',
          'Failed to record verified challenge event after committing staff recovery verification',
        )
      }
      return { status: 'verified' }
    }

    if (outcome.status === 'invalid') {
      return { status: 'invalid', attemptsRemaining: outcome.attemptsRemaining }
    }

    return { status: outcome.status }
  }

  private async findStaffRecoveryChallenge(
    em: EntityManager,
    principal: MfaPrincipal,
    scope: StaffRecoveryChallengeScope,
    lockMode?: LockMode.PESSIMISTIC_WRITE,
  ): Promise<MfaChallenge | null> {
    const decryptScope = scope.tenantId ? { tenantId: scope.tenantId } : undefined
    if (scope.challengeId) {
      const challenge = await findOneWithDecryption(
        em,
        MfaChallenge,
        {
          id: scope.challengeId,
          ...principalFilter(principal),
          ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
        },
        { refresh: true, lockMode },
        decryptScope,
      )
      const expectedAttemptId = scope.sessionId ? deriveStaffSignInAttemptId(scope.sessionId) : scope.sessionId
      if (
        !challenge
        || (challenge.signInAttemptId && (
          (scope.tenantId !== undefined && scope.tenantId !== challenge.tenantId)
          || (scope.sessionId !== undefined && challenge.signInAttemptId !== expectedAttemptId && challenge.signInAttemptId !== scope.sessionId)
        ))
      ) {
        return null
      }
      return challenge
    }

    if (scope.sessionId && scope.tenantId) {
      const exact = await findOneWithDecryption(
        em,
        MfaChallenge,
        {
          tenantId: scope.tenantId,
          ...principalFilter(principal),
          signInAttemptId: deriveStaffSignInAttemptId(scope.sessionId),
        },
        { refresh: true, lockMode },
        decryptScope,
      )
      if (exact) return exact
    }

    return findOneWithDecryption(
      em,
      MfaChallenge,
      {
        ...principalFilter(principal),
        ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
        signInAttemptId: null,
        step: MfaChallengeStep.CHALLENGE,
      },
      { refresh: true, orderBy: { createdAt: 'desc' }, lockMode },
      decryptScope,
    )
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
  }

  private async getValidChallenge(
    challengeId: string,
    scope: MfaVerificationAuthScope,
    em: EntityManager = this.em,
    lockMode?: LockMode.PESSIMISTIC_WRITE,
  ): Promise<MfaChallenge> {
    const challenge = await findOneWithDecryption(em, MfaChallenge, {
      id: challengeId,
      userId: scope.userId,
      principalType: normalizePrincipalType(scope.principalType),
    }, { refresh: true, lockMode })
    const expectedAttemptId = scope.sessionId ? deriveStaffSignInAttemptId(scope.sessionId) : scope.sessionId
    if (
      !challenge
      || (challenge.signInAttemptId && (
        (scope.tenantId !== undefined && scope.tenantId !== challenge.tenantId)
        || (scope.sessionId !== undefined && challenge.signInAttemptId !== expectedAttemptId && challenge.signInAttemptId !== scope.sessionId)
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

  private async assertMethodAllowedByPolicy(context: PolicyContext, methodType: string): Promise<void> {
    if (isCustomerPrincipal(context.principal)) return
    const policy = await this.resolvePolicy(context)
    if (!policy?.isEnforced || !policy.allowedMethods?.length) {
      return
    }
    if (!policy.allowedMethods.includes(methodType)) {
      throw new MfaVerificationServiceError(`MFA method '${methodType}' is not allowed by the enforcement policy`, 403)
    }
  }

  private registerFailedAttempt(
    challenge: MfaChallenge,
    state: MfaVerificationState,
    now: Date,
  ): { verified: false; lockedUntil?: Date } {
    challenge.attempts += 1
    state.attempts += 1
    if (challenge.attempts >= this.securityConfig.mfa.maxAttempts) {
      challenge.expiresAt = now
    }
    if (state.attempts >= this.securityConfig.mfa.maxAttempts) {
      state.lockedUntil = new Date(now.getTime() + this.securityConfig.mfa.challengeTtlMs)
      state.resetAt = state.lockedUntil
      return { verified: false, lockedUntil: state.lockedUntil }
    }
    return { verified: false }
  }

  private async getVerificationState(
    em: EntityManager,
    challenge: MfaChallenge,
    now: Date,
  ): Promise<MfaVerificationState> {
    const state = await findOneWithDecryption(em, MfaVerificationState, {
      ...principalFilter(this.challengePrincipal(challenge)),
      tenantId: challenge.tenantId,
    }, { refresh: true }, { tenantId: challenge.tenantId })
    if (state) return state
    const created = em.create(MfaVerificationState, {
      ...principalFilter(this.challengePrincipal(challenge)),
      tenantId: challenge.tenantId,
      attempts: 0,
      resetAt: new Date(now.getTime() + this.securityConfig.mfa.challengeTtlMs),
      updatedAt: now,
    })
    em.persist(created)
    return created
  }

  private async getChallengeMethods(
    principal: MfaPrincipal,
    options: MfaChallengeCreationOptions = {},
  ): Promise<{ eligibleMethods: UserMfaMethod[]; hasActiveMethods: boolean; isEnforced: boolean }> {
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
    if (isCustomerPrincipal(principal)) return { eligibleMethods: methods, hasActiveMethods: methods.length > 0, isEnforced: false }

    const policy = await this.resolvePolicy({
      principal,
      tenantId: options.tenantId ?? methods[0]?.tenantId ?? null,
      organizationId: options.organizationId ?? methods[0]?.organizationId ?? null,
      audience: options.audience,
    })
    const allowedMethods = policy?.isEnforced ? policy.allowedMethods : null
    const eligibleMethods = allowedMethods?.length
      ? methods.filter((method) => allowedMethods.includes(method.type))
      : methods
    return { eligibleMethods, hasActiveMethods: methods.length > 0, isEnforced: policy?.isEnforced ?? false }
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

}

function isSignInMfaIdentity(value: unknown): value is SignInMfaIdentity {
  return Boolean(value && typeof value === 'object' && 'attemptId' in value && 'userId' in value && 'tenantId' in value)
}

async function withSignInReceiptWrite<Result>(write: () => Promise<Result>): Promise<Result> {
  try {
    return await write()
  } catch {
    throw new SignInReceiptWriteError('[internal] Sign-in MFA receipt write failed')
  }
}

export default MfaVerificationService
