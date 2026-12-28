import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { LockMode, type EntityManager, type FilterQuery } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { MfaChallenge, MfaRecoveryCode, MfaVerificationState, PrincipalType, UserMfaMethod } from '../data/entities'
import { emitSecurityEvent } from '../events'
import { principalFilter, toMfaPrincipal, type MfaPrincipal } from '../lib/mfa-principal'
import { mfaVerificationLockKey } from '../lib/mfa-verification-lock'
import type { MfaEnforcementService } from './MfaEnforcementService'

export type MfaAdminAuthScope = {
  tenantId: string | null
  organizationId?: string | null
  isSuperAdmin?: boolean
  /**
   * Organizations the caller may see. `null`/omitted means unrestricted; an array
   * limits tenant-wide listings to users of those organizations.
   */
  allowedOrganizationIds?: string[] | null
}

type MfaMethodStatus = {
  type: string
  label?: string
  lastUsed?: Date
}

type UserMfaStatus = {
  enrolled: boolean
  methods: MfaMethodStatus[]
  recoveryCodesRemaining: number
  compliant: boolean
  enforced: boolean
  deadline: string | null
}

type BulkComplianceStatus = {
  userId: string
  email: string
  enrolled: boolean
  methodCount: number
  compliant: boolean
  enforced: boolean
  deadline: string | null
  lastLoginAt?: Date
}

export type ResetPrincipalMfaOptions = {
  reason: string
  actorId: string
  tenantId: string
  organizationId?: string | null
}

export type ResetPrincipalMfaResult = {
  methodCount: number
  recoveryCodesInvalidated: number
  challengesInvalidated: number
}

type ActorContext = {
  tenantId: string | null
  isSuperAdmin: boolean
}

export class MfaAdminServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message)
    this.name = 'MfaAdminServiceError'
  }
}

export class MfaAdminService {
  constructor(
    private readonly em: EntityManager,
    private readonly mfaEnforcementService: MfaEnforcementService,
  ) {}

  /**
   * @deprecated Since 0.6 — pass an {@link MfaAdminAuthScope} so the target user is
   *   loaded with tenant/organization scoping. The no-scope overload now treats the
   *   caller as a non-superadmin with unknown tenant and rejects every load with 404;
   *   it will be removed in a future release.
   */
  async resetUserMfa(adminId: string, userId: string, reason: string): Promise<void>
  async resetUserMfa(
    adminId: string,
    userId: string,
    reason: string,
    scope: MfaAdminAuthScope,
  ): Promise<void>
  async resetUserMfa(
    adminId: string,
    userId: string,
    reason: string,
    scope?: MfaAdminAuthScope,
  ): Promise<void> {
    if (!adminId.trim()) {
      throw new MfaAdminServiceError('Admin ID is required', 400)
    }
    if (!userId.trim()) {
      throw new MfaAdminServiceError('User ID is required', 400)
    }

    const normalizedReason = reason.trim()
    if (!normalizedReason) {
      throw new MfaAdminServiceError('Reset reason is required', 400)
    }

    const effectiveScope: MfaAdminAuthScope = scope ?? { tenantId: null, isSuperAdmin: false }
    const resetEvent = await this.runResetTransaction(async (em) => {
      const user = await this.loadUserForScope(em, userId, effectiveScope)
      if (!user) {
        throw new MfaAdminServiceError('User not found', 404)
      }

      if (user.tenantId && typeof em.execute === 'function') {
        await em.execute(
          'select pg_advisory_xact_lock(hashtextextended(?::text, 0))',
          [mfaVerificationLockKey(user.tenantId, user.id, PrincipalType.USER)],
        )
      }

      const staffPrincipal: MfaPrincipal = { type: PrincipalType.USER, id: userId }
      const activeMethods = await em.find(UserMfaMethod, {
        ...principalFilter(staffPrincipal),
        isActive: true,
        deletedAt: null,
      })
      const activeRecoveryCodes = await em.find(MfaRecoveryCode, {
        ...principalFilter(staffPrincipal),
        isUsed: false,
      })
      const verificationState = user.tenantId
        ? await findOneWithDecryption(em, MfaVerificationState, {
            ...principalFilter({ type: PrincipalType.USER, id: user.id }),
            tenantId: user.tenantId,
          }, { refresh: true }, { tenantId: user.tenantId })
        : null

      const now = new Date()
      for (const method of activeMethods) {
        method.isActive = false
        method.deletedAt = now
        method.updatedAt = now
      }
      for (const recoveryCode of activeRecoveryCodes) {
        recoveryCode.isUsed = true
        recoveryCode.usedAt = now
      }
      if (verificationState) em.remove(verificationState)
      await em.flush()

      return {
        adminId,
        targetUserId: userId,
        principalType: PrincipalType.USER,
        tenantId: user.tenantId,
        organizationId: user.organizationId ?? null,
        reason: normalizedReason,
        methodCount: activeMethods.length,
        recoveryCodesInvalidated: activeRecoveryCodes.length,
        resetAt: now.toISOString(),
      }
    })
    await emitSecurityEvent('security.mfa.reset', resetEvent, organizationEventScope(resetEvent))
  }

  async resetPrincipalMfa(
    principalInput: string | MfaPrincipal,
    options: ResetPrincipalMfaOptions,
  ): Promise<ResetPrincipalMfaResult> {
    const principal = toMfaPrincipal(principalInput)
    if (!options.actorId.trim()) {
      throw new MfaAdminServiceError('Admin ID is required', 400)
    }
    if (!principal.id.trim()) {
      throw new MfaAdminServiceError('User ID is required', 400)
    }
    if (!options.tenantId.trim()) {
      throw new MfaAdminServiceError('Tenant ID is required', 400)
    }
    const normalizedReason = options.reason.trim()
    if (!normalizedReason) {
      throw new MfaAdminServiceError('Reset reason is required', 400)
    }

    const now = new Date()
    const { methodCount, recoveryCodesInvalidated, challengesInvalidated } = await this.runResetTransaction(async (em) => {
      if (typeof em.execute === 'function') {
        await em.execute(
          'select pg_advisory_xact_lock(hashtextextended(?::text, 0))',
          [mfaVerificationLockKey(options.tenantId, principal.id, principal.type)],
        )
      }
      const deactivated = await this.deactivatePrincipalFactors(
        em,
        principal,
        { tenantId: options.tenantId, organizationId: options.organizationId ?? null },
        now,
      )
      const invalidatedChallenges = await em.nativeUpdate(
        MfaChallenge,
        {
          ...principalFilter(principal),
          tenantId: options.tenantId,
          verifiedAt: null,
          expiresAt: { $gt: now },
        },
        { expiresAt: now },
      )
      await this.resetVerificationState(em, principal, options.tenantId, now)
      return {
        ...deactivated,
        challengesInvalidated: invalidatedChallenges,
      }
    })

    await emitSecurityEvent('security.mfa.reset', {
      adminId: options.actorId,
      targetUserId: principal.id,
      principalType: principal.type,
      tenantId: options.tenantId,
      organizationId: options.organizationId ?? null,
      reason: normalizedReason,
      methodCount,
      recoveryCodesInvalidated,
      challengesInvalidated,
      resetAt: now.toISOString(),
    }, organizationEventScope(options))

    return { methodCount, recoveryCodesInvalidated, challengesInvalidated }
  }

  async getUserMfaStatus(userId: string, actor?: ActorContext): Promise<UserMfaStatus> {
    if (!userId.trim()) {
      throw new MfaAdminServiceError('User ID is required', 400)
    }

    const user = await this.findUserById(userId)
    if (!user) {
      throw new MfaAdminServiceError('User not found', 404)
    }
    this.assertActorOwnsUser(user, actor)

    const methods = await this.em.find(
      UserMfaMethod,
      {
        ...principalFilter({ type: PrincipalType.USER, id: userId }),
        isActive: true,
        deletedAt: null,
      },
      {
        orderBy: { createdAt: 'desc' },
      },
    )

    const recoveryCodesRemaining = await this.em.count(MfaRecoveryCode, {
      ...principalFilter({ type: PrincipalType.USER, id: userId }),
      isUsed: false,
    })

    const compliance = await this.mfaEnforcementService.checkUserCompliance(userId)

    return {
      enrolled: methods.length > 0,
      methods: methods.map((method) => ({
        type: method.type,
        ...(method.label ? { label: method.label } : {}),
        ...(method.lastUsedAt ? { lastUsed: method.lastUsedAt } : {}),
      })),
      recoveryCodesRemaining,
      compliant: compliance.compliant,
      enforced: compliance.enforced,
      deadline: compliance.deadline ? new Date(compliance.deadline).toISOString() : null,
    }
  }

  /**
   * @deprecated Since 0.6 — pass an {@link MfaAdminAuthScope} so the tenant list is
   *   enforced against the caller's actual scope rather than the caller-supplied
   *   tenantId. The no-scope overload now treats the caller as a non-superadmin
   *   with unknown tenant and rejects every request with 404; it will be removed
   *   in a future release.
   */
  async bulkComplianceCheck(tenantId: string): Promise<BulkComplianceStatus[]>
  async bulkComplianceCheck(
    tenantId: string,
    scope: MfaAdminAuthScope,
  ): Promise<BulkComplianceStatus[]>
  async bulkComplianceCheck(
    tenantId: string,
    scope?: MfaAdminAuthScope,
  ): Promise<BulkComplianceStatus[]> {
    if (!tenantId.trim()) {
      throw new MfaAdminServiceError('Tenant ID is required', 400)
    }

    const effectiveScope: MfaAdminAuthScope = scope ?? { tenantId: null, isSuperAdmin: false }
    const effectiveTenantId = this.resolveTenantForScope(tenantId, effectiveScope)
    if (!effectiveTenantId) {
      // Unified 404 for missing-scope, cross-tenant mismatch, and unknown tenant —
      // prevents existence enumeration and matches the resetUserMfa contract.
      throw new MfaAdminServiceError('Tenant not found', 404)
    }

    const allowedOrganizationIds = effectiveScope.isSuperAdmin ? null : effectiveScope.allowedOrganizationIds ?? null
    if (allowedOrganizationIds && allowedOrganizationIds.length === 0) return []

    const users = await findWithDecryption(
      this.em,
      User,
      {
        tenantId: effectiveTenantId,
        deletedAt: null,
        ...(allowedOrganizationIds ? { organizationId: { $in: allowedOrganizationIds } } : {}),
      },
      {
        orderBy: { createdAt: 'asc' },
      },
      { tenantId: effectiveTenantId, organizationId: null },
    )

    const userIds = users.map((user) => user.id)
    const activeMethods = userIds.length
      ? await this.em.find(UserMfaMethod, {
          principalType: PrincipalType.USER,
          userId: { $in: userIds },
          isActive: true,
          deletedAt: null,
        })
      : []
    const methodCountByUserId = new Map<string, number>()
    for (const method of activeMethods) {
      const currentCount = methodCountByUserId.get(method.userId) ?? 0
      methodCountByUserId.set(method.userId, currentCount + 1)
    }

    const complianceResults = await Promise.all(
      users.map((user) => this.mfaEnforcementService.checkUserCompliance(user.id)),
    )

    return users.map((user, index) => {
      const methodCount = methodCountByUserId.get(user.id) ?? 0
      const compliance = complianceResults[index]
      return {
        userId: user.id,
        email: user.email,
        enrolled: methodCount > 0,
        methodCount,
        compliant: compliance.compliant,
        enforced: compliance.enforced,
        deadline: compliance.deadline ? new Date(compliance.deadline).toISOString() : null,
        ...(user.lastLoginAt ? { lastLoginAt: user.lastLoginAt } : {}),
      }
    })
  }

  private async runResetTransaction<T>(work: (em: EntityManager) => Promise<T>): Promise<T> {
    if (typeof this.em.transactional === 'function') {
      return this.em.transactional((tx) => work(tx))
    }
    return work(this.em)
  }

  private async deactivatePrincipalFactors(
    em: EntityManager,
    principal: MfaPrincipal,
    scope: { tenantId: string; organizationId: string | null },
    now: Date,
  ): Promise<{ methodCount: number; recoveryCodesInvalidated: number }> {
    const activeMethods = await findWithDecryption(em, UserMfaMethod, {
      ...principalFilter(principal),
      tenantId: scope.tenantId,
      isActive: true,
      deletedAt: null,
    }, undefined, scope)
    const activeRecoveryCodes = await findWithDecryption(em, MfaRecoveryCode, {
      ...principalFilter(principal),
      tenantId: scope.tenantId,
      isUsed: false,
    }, undefined, scope)

    for (const method of activeMethods) {
      method.isActive = false
      method.deletedAt = now
      method.updatedAt = now
    }
    for (const recoveryCode of activeRecoveryCodes) {
      recoveryCode.isUsed = true
      recoveryCode.usedAt = now
    }
    await em.flush()

    return { methodCount: activeMethods.length, recoveryCodesInvalidated: activeRecoveryCodes.length }
  }

  private async resetVerificationState(
    em: EntityManager,
    principal: MfaPrincipal,
    tenantId: string | undefined,
    now: Date,
  ): Promise<void> {
    const tenantFilter = tenantId ? { tenantId } : {}
    await em.nativeUpdate(
      MfaVerificationState,
      {
        ...principalFilter(principal),
        ...tenantFilter,
      },
      {
        attempts: 0,
        lockedUntil: null,
        resetAt: now,
        updatedAt: now,
      },
    )
  }

  private assertActorOwnsUser(user: User, actor?: ActorContext): void {
    if (!actor || actor.isSuperAdmin) return
    if (!user.tenantId || user.tenantId !== actor.tenantId) {
      throw new MfaAdminServiceError('User not found', 404)
    }
  }

  private async findUserById(userId: string): Promise<User | null> {
    return findOneWithDecryption(
      this.em,
      User,
      { id: userId, deletedAt: null } as FilterQuery<User>,
      {},
      { tenantId: null, organizationId: null },
    )
  }

  private resolveTenantForScope(
    requestedTenantId: string,
    scope: MfaAdminAuthScope,
  ): string | null {
    if (scope.isSuperAdmin) {
      return requestedTenantId
    }
    if (!scope.tenantId) return null
    if (scope.tenantId !== requestedTenantId) return null
    return scope.tenantId
  }

  private async loadUserForScope(
    em: EntityManager,
    userId: string,
    scope: MfaAdminAuthScope,
  ): Promise<User | null> {
    const options = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const
    if (scope.isSuperAdmin) {
      return findOneWithDecryption(
        em,
        User,
        { id: userId, deletedAt: null },
        options,
        { tenantId: null, organizationId: null },
      )
    }

    if (!scope.tenantId) return null

    const user = await findOneWithDecryption(
      em,
      User,
      { id: userId, tenantId: scope.tenantId, deletedAt: null },
      options,
      { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
    )
    if (!user) return null

    if (scope.allowedOrganizationIds !== undefined) {
      if (scope.allowedOrganizationIds === null) return user
      if (!user.organizationId || !scope.allowedOrganizationIds.includes(user.organizationId)) {
        return null
      }
      return user
    }

    if (
      scope.organizationId !== undefined
      && scope.organizationId !== null
      && user.organizationId !== null
      && user.organizationId !== scope.organizationId
    ) {
      return null
    }
    return user
  }
}

export default MfaAdminService
