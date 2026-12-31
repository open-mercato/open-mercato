<<<<<<< HEAD
import type { EntityManager } from '@mikro-orm/postgresql'
import { MfaChallenge, UserMfaMethod } from '../data/entities'
=======
import { LockMode, TransactionContext, type EntityManager } from '@mikro-orm/postgresql'
import { ZodError } from 'zod'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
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
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
import type { MfaProviderRegistry } from '../lib/mfa-provider-registry'
import { emitSecurityEvent } from '../events'
import type { MfaService } from './MfaService'
import type { MfaEnforcementService } from './MfaEnforcementService'
import type { MfaProviderRuntimeContext, MfaVerifyContext } from '../lib/mfa-provider-interface'
import type { SecurityModuleConfig } from '../lib/security-config'
import { readSecurityModuleConfig } from '../lib/security-config'
import { MFA_NO_METHODS_CONFIGURED_CODE } from '../lib/mfa-error-codes'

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

<<<<<<< HEAD
=======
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

>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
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

<<<<<<< HEAD
=======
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

>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
export class MfaVerificationService {
  constructor(
    private readonly em: EntityManager,
    private readonly mfaProviderRegistry: MfaProviderRegistry,
    private readonly mfaService: MfaService,
    private readonly mfaEnforcementService: MfaEnforcementService,
    private readonly securityConfig: SecurityModuleConfig = readSecurityModuleConfig(),
  ) {}

  async createChallenge(userId: string): Promise<ChallengeCreationResult> {
    const methods = await this.getActiveMethods(userId)
    if (methods.length === 0) {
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
      if (
        !challenge
        || (challenge.signInAttemptId && (
          (scope.tenantId !== undefined && scope.tenantId !== challenge.tenantId)
          || (scope.sessionId !== undefined && scope.sessionId !== challenge.signInAttemptId)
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
          signInAttemptId: scope.sessionId,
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
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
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
