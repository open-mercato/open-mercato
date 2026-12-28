import { LockMode, UniqueConstraintViolationException, type FilterQuery } from '@mikro-orm/core'
import { EntityManager } from '@mikro-orm/postgresql'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  CustomerUser,
  CustomerUserAcl,
  CustomerUserEmailVerification,
  CustomerUserInvitation,
  CustomerUserPasswordReset,
  CustomerUserRole,
  CustomerUserSession,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { isPublicExamplePortalCredential } from '../lib/exampleAccounts'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { CustomerSessionService } from './customerSessionService'
import { CustomerTokenService } from './customerTokenService'
import { DELETION_CLEANUP_LEASE_MS, erasedEmailForCustomerUser } from '../lib/deletionCleanup'
import { lockCustomerForPasswordChange } from '../lib/lockCustomerForPasswordChange'

const MAX_FAILED_ATTEMPTS = 5
const LOCKOUT_DURATION_MS = 15 * 60 * 1000 // 15 minutes
const POSTGRES_UNIQUE_VIOLATION = '23505'

const CUSTOMER_EMAIL_CHANGE_ERROR_MARKER = Symbol.for('@open-mercato/CustomerEmailChangeError')

export type CustomerEmailChangeErrorReason =
  | 'not_found'
  | 'user_anonymized'
  | 'email_unchanged'
  | 'email_taken'

export type CustomerEmailChangeErrorCode =
  | 'customer_accounts.user_not_found'
  | 'customer_accounts.user_anonymized'
  | 'customer_accounts.email_unchanged'
  | 'customer_accounts.email_taken'

export class CustomerEmailChangeError extends Error {
  readonly [CUSTOMER_EMAIL_CHANGE_ERROR_MARKER] = true
  readonly reason: CustomerEmailChangeErrorReason
  readonly status: 400 | 404 | 409
  readonly code: CustomerEmailChangeErrorCode

  constructor(
    reason: CustomerEmailChangeErrorReason,
    status: 400 | 404 | 409,
    code: CustomerEmailChangeErrorCode,
  ) {
    super(code)
    this.name = 'CustomerEmailChangeError'
    this.reason = reason
    this.status = status
    this.code = code
  }
}

export function isCustomerEmailChangeError(error: unknown): error is CustomerEmailChangeError {
  return !!error
    && typeof error === 'object'
    && (error as Record<symbol, unknown>)[CUSTOMER_EMAIL_CHANGE_ERROR_MARKER] === true
}

function isUniqueConstraintViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintViolationException) return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown; cause?: unknown }
  if (candidate.name === 'UniqueConstraintViolationException') return true
  if (candidate.code === POSTGRES_UNIQUE_VIOLATION) return true
  const cause = candidate.cause as { code?: unknown } | undefined
  return !!cause && typeof cause === 'object' && cause.code === POSTGRES_UNIQUE_VIOLATION
}

export type ChangeCustomerUserEmailResult = {
  user: CustomerUser
  previousEmail: string
  newEmail: string
  verificationToken: string
  updatedAt: Date
}

const logger = createLogger('customer_accounts').child({ component: 'customer-user-service' })

type CustomerUserLockoutDatabase = {
  customer_users: {
    id: string
    failed_login_attempts: number
    locked_until: Date | null
  }
}

export class CustomerUserService {
  constructor(private em: EntityManager) {}

  async createUser(
    email: string,
    password: string | null,
    displayName: string,
    scope: { tenantId: string; organizationId: string },
  ): Promise<CustomerUser> {
    const passwordHash = password === null ? null : await getPasswordHasher().hash(password)
    const emailHash = hashForLookup(email)
    const user = this.em.create(CustomerUser, {
      email: email.toLowerCase().trim(),
      emailHash,
      passwordHash,
      displayName,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      isActive: true,
      failedLoginAttempts: 0,
      createdAt: new Date(),
    } as any)
    return user as CustomerUser
  }

  async findByEmail(email: string, tenantId: string): Promise<CustomerUser | null> {
    return runWithSealedReadsKept(() => findOneWithDecryption(
      this.em,
      CustomerUser,
      {
        emailHash: { $in: lookupHashCandidates(email) },
        tenantId,
        deletedAt: null,
      } as any,
      undefined,
      { tenantId },
    ))
  }

  async findById(
    id: string,
    tenantId: string,
    organizationId?: string | null,
  ): Promise<CustomerUser | null> {
    const where: Record<string, unknown> = { id, tenantId, deletedAt: null }
    if (organizationId !== undefined) where.organizationId = organizationId
    return findOneWithDecryption(
      this.em,
      CustomerUser,
      where as any,
      undefined,
      { tenantId, organizationId },
    )
  }

  async verifyPassword(user: CustomerUser, password: string): Promise<boolean> {
    if (!user.passwordHash || isPublicExamplePortalCredential(user.email, password)) return false
    return getPasswordHasher().verify(password, user.passwordHash)
  }

  /**
   * After a successful portal login, replace a hash made with an outdated algorithm or
   * parameters (`OM_PASSWORD_HASH`) with a fresh one. Best effort: a failure is logged and
   * reported, never thrown, so it can not fail the login. The update is a compare-and-swap on
   * the old hash, so a concurrent password change wins.
   */
  async rehashPasswordIfNeeded(user: CustomerUser, password: string): Promise<boolean> {
    const storedHash = user.passwordHash ?? null
    if (!storedHash) return false
    const hasher = getPasswordHasher()
    try {
      if (!hasher.needsRehash(storedHash)) return false
      const nextHash = await hasher.hash(password)
      const affected = await this.em.nativeUpdate(
        CustomerUser,
        {
          id: user.id,
          tenantId: user.tenantId,
          organizationId: user.organizationId,
          passwordHash: storedHash,
        },
        { passwordHash: nextHash },
      )
      if (affected === 0) return false
      return true
    } catch (error) {
      logger.warn('Password rehash after login failed', { userId: user.id, err: error })
      getTelemetryRuntime()?.reportError(error, {
        module: 'customer_accounts',
        code: 'customer_accounts.password_rehash_failed',
        attributes: { userId: user.id },
      })
      return false
    }
  }

  async updateLastLoginAt(user: CustomerUser): Promise<void> {
    const now = new Date()
    await this.em.nativeUpdate(CustomerUser, { id: user.id }, { lastLoginAt: now })
    user.lastLoginAt = now
  }

  checkLockout(user: CustomerUser): boolean {
    if (!user.lockedUntil) return false
    if (user.lockedUntil.getTime() > Date.now()) return true
    return false
  }

  async incrementFailedAttempts(user: CustomerUser): Promise<void> {
    const now = new Date()
    const lockedUntil = new Date(now.getTime() + LOCKOUT_DURATION_MS)
    await this.em.getKysely<CustomerUserLockoutDatabase>()
      .updateTable('customer_users')
      .set((eb) => {
        const lockExpired = eb.and([
          eb('locked_until', 'is not', null),
          eb('locked_until', '<=', now),
        ])
        return {
          failed_login_attempts: eb
            .case()
            .when(lockExpired)
            .then(1)
            .else(eb('failed_login_attempts', '+', 1))
            .end(),
          locked_until: eb
            .case()
            .when(lockExpired)
            .then(eb.val<Date | null>(null))
            .when('failed_login_attempts', '>=', MAX_FAILED_ATTEMPTS - 1)
            .then(eb.fn<Date>('greatest', [eb.ref('locked_until'), eb.val(lockedUntil)]))
            .else(eb.ref('locked_until'))
            .end(),
        }
      })
      .where('id', '=', user.id)
      .execute()
  }

  async resetFailedAttemptsUnlessLocked(user: CustomerUser): Promise<boolean> {
    const now = new Date()
    const row = await this.em.getKysely<CustomerUserLockoutDatabase>()
      .updateTable('customer_users')
      .set({ failed_login_attempts: 0, locked_until: null })
      .where('id', '=', user.id)
      .where((eb) => eb.or([eb('locked_until', 'is', null), eb('locked_until', '<=', now)]))
      .returning('id')
      .executeTakeFirst()
    return row !== undefined
  }

  async resetFailedAttempts(user: CustomerUser): Promise<void> {
    await this.em.nativeUpdate(CustomerUser, { id: user.id }, {
      failedLoginAttempts: 0,
      lockedUntil: null,
    })
  }

  /**
   * Sets a new password and retires the user's unused password reset links. Pass the caller's
   * transactional `em` so the lock and both writes commit together. The user row is locked
   * (`FOR UPDATE`) and written before the reset rows are deleted: every customer credential flow
   * locks the user row first, so concurrent password changes, reset confirmations, email
   * verifications and link issuance serialize on it instead of deadlocking over reset rows, and a
   * link issued concurrently is either visible to the delete or issued after the change commits.
   */
  async updatePassword(user: CustomerUser, newPassword: string, em?: EntityManager): Promise<void> {
    const passwordHash = await getPasswordHasher().hash(newPassword)
    const target = em ?? this.em
    if (!await lockCustomerForPasswordChange(target, user)) {
      throw new Error('[internal] Customer password owner not found')
    }
    const updated = await target.nativeUpdate(CustomerUser, {
      id: user.id,
      tenantId: user.tenantId,
      organizationId: user.organizationId,
    }, { passwordHash })
    if (updated !== 1) throw new Error('[internal] Customer password update failed')
    await target.nativeDelete(CustomerUserPasswordReset, { user: user.id, usedAt: null })
    user.passwordHash = passwordHash
  }

  // `display_name` is encrypted at rest. `nativeUpdate` issues raw SQL and fires none of the
  // flush hooks the tenant-encryption subscriber depends on, so writing it that way persists
  // plaintext PII into a ciphertext column (#3837). Assign it on the managed entity and flush
  // so `beforeUpdate` encrypts the value on its way to the database.
  async updateProfile(user: CustomerUser, data: { displayName?: string }): Promise<void> {
    if (data.displayName === undefined) return
    const managed = await findOneWithDecryption(
      this.em,
      CustomerUser,
      { id: user.id, tenantId: user.tenantId, organizationId: user.organizationId, deletedAt: null } as any,
      undefined,
      { tenantId: user.tenantId, organizationId: user.organizationId },
    )
    if (!managed) return
    managed.displayName = data.displayName
    await this.em.flush()
    user.displayName = data.displayName
  }

  /**
   * Staff-initiated GDPR Art. 16 sign-in email correction.
   *
   * Atomically updates the managed user entity (so the tenant encryption subscriber encrypts
   * `email` on flush and the tenant partial unique index enforces uniqueness), clears
   * `emailVerifiedAt`, revokes every session, deletes all unused verification / magic-link /
   * password-reset tokens, and issues a fresh verification token for the new address.
   */
  async changeEmail(
    userId: string,
    scope: { tenantId: string; organizationId?: string | null },
    email: string,
    options?: {
      customerSessionService?: CustomerSessionService
      customerTokenService?: CustomerTokenService
      ownerTx?: EntityManager
    },
  ): Promise<ChangeCustomerUserEmailResult> {
    const normalizedEmail = email.toLowerCase().trim()
    const newHashCandidates = lookupHashCandidates(normalizedEmail)
    const newEmailHash = hashForLookup(normalizedEmail)
    const baseWhere: FilterQuery<CustomerUser> = { id: userId, tenantId: scope.tenantId }
    if (scope.organizationId) baseWhere.organizationId = scope.organizationId

    const mutate = async (tx: EntityManager): Promise<ChangeCustomerUserEmailResult> => {
      const user = await findOneWithDecryption(
        tx,
        CustomerUser,
        baseWhere,
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        { tenantId: scope.tenantId, organizationId: scope.organizationId ?? undefined },
      )
      if (!user) {
        throw new CustomerEmailChangeError('not_found', 404, 'customer_accounts.user_not_found')
      }
      if (user.anonymizedAt) {
        throw new CustomerEmailChangeError('user_anonymized', 409, 'customer_accounts.user_anonymized')
      }
      if (user.deletedAt) {
        throw new CustomerEmailChangeError('not_found', 404, 'customer_accounts.user_not_found')
      }

      const previousEmail = typeof user.email === 'string' ? user.email.toLowerCase().trim() : ''
      if (
        previousEmail === normalizedEmail
        || (typeof user.emailHash === 'string' && newHashCandidates.includes(user.emailHash))
      ) {
        throw new CustomerEmailChangeError('email_unchanged', 400, 'customer_accounts.email_unchanged')
      }

      const conflicting = await tx.findOne(
        CustomerUser,
        {
          tenantId: scope.tenantId,
          emailHash: { $in: newHashCandidates },
          deletedAt: null,
          id: { $ne: user.id },
        } as FilterQuery<CustomerUser>,
        { fields: ['id'] },
      )
      if (conflicting) {
        throw new CustomerEmailChangeError('email_taken', 409, 'customer_accounts.email_taken')
      }

      const now = new Date()
      user.email = normalizedEmail
      user.emailHash = newEmailHash
      user.emailVerifiedAt = null
      user.sessionsRevokedAt = now
      user.updatedAt = now
      await tx.flush()

      const sessionService = options?.customerSessionService ?? new CustomerSessionService(tx)
      await sessionService.revokeAllUserSessions(user.id, tx)

      await tx.nativeDelete(CustomerUserEmailVerification, {
        user: user.id as any,
        usedAt: null,
      })
      await tx.nativeDelete(CustomerUserPasswordReset, {
        user: user.id as any,
        usedAt: null,
      })

      const tokenService = options?.customerTokenService ?? new CustomerTokenService(tx)
      const verificationToken = await tokenService.createEmailVerification(user.id, user.tenantId, now, tx)

      return {
        user,
        previousEmail,
        newEmail: normalizedEmail,
        verificationToken,
        updatedAt: now,
      }
    }

    try {
      return options?.ownerTx
        ? await mutate(options.ownerTx)
        : await this.em.fork().transactional(mutate)
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new CustomerEmailChangeError('email_taken', 409, 'customer_accounts.email_taken')
      }
      throw error
    }
  }

  async softDelete(
    userId: string,
    scope?: { tenantId: string; organizationId: string | null },
    options?: { deletedBy?: string | null; ownerTx?: EntityManager },
  ): Promise<void> {
    const deletionCleanup = { deletedBy: options?.deletedBy ?? null }
    if (scope) {
      await this.anonymize(userId, scope, options?.ownerTx, { deletionCleanup })
      return
    }
    const existing = await (options?.ownerTx ?? this.em).findOne(
      CustomerUser,
      { id: userId },
      { fields: ['id', 'tenantId', 'organizationId'] },
    )
    if (!existing) return
    await this.anonymize(
      userId,
      {
        tenantId: existing.tenantId,
        organizationId: existing.organizationId,
      },
      options?.ownerTx,
      { deletionCleanup },
    )
  }

  async anonymize(
    userId: string,
    scope: { tenantId: string; organizationId?: string | null },
    ownerTx?: EntityManager,
    options?: { deletionCleanup?: { deletedBy?: string | null } },
  ): Promise<boolean> {
    const baseWhere: FilterQuery<CustomerUser> = { id: userId, tenantId: scope.tenantId }
    if (scope.organizationId) baseWhere.organizationId = scope.organizationId
    const now = new Date()

    const mutate = async (tx: EntityManager) => {
      const user = await findOneWithDecryption(
        tx,
        CustomerUser,
        baseWhere,
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        { tenantId: scope.tenantId, organizationId: scope.organizationId ?? undefined },
      )
      if (!user) return false

      const emailHashes = Array.from(new Set([
        ...(typeof user.email === 'string' ? lookupHashCandidates(user.email) : []),
        ...(typeof user.emailHash === 'string' && user.emailHash.length > 0 ? [user.emailHash] : []),
      ]))
      await tx.nativeDelete(CustomerUserSession, { user: user.id })
      await tx.nativeDelete(CustomerUserEmailVerification, { user: user.id })
      await tx.nativeDelete(CustomerUserPasswordReset, { user: user.id })
      await tx.nativeDelete(CustomerUserRole, { user: user.id })
      await tx.nativeDelete(CustomerUserAcl, { user: user.id, tenantId: scope.tenantId })
      if (emailHashes.length > 0) {
        const invWhere: FilterQuery<CustomerUserInvitation> = {
          tenantId: scope.tenantId,
          emailHash: { $in: emailHashes },
          ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        }
        await tx.nativeDelete(CustomerUserInvitation, invWhere)
      }

      const placeholderEmail = erasedEmailForCustomerUser(user.id)
      user.email = placeholderEmail
      user.emailHash = hashForLookup(placeholderEmail)
      user.passwordHash = null
      user.personEntityId = null
      user.displayName = 'Anonymized user'
      user.isActive = false
      user.deletedAt = user.deletedAt ?? now
      user.sessionsRevokedAt = now
      user.anonymizedAt = now
      user.failedLoginAttempts = 0
      user.lockedUntil = null
      if (options?.deletionCleanup) {
        user.deletionCleanupPendingAt = user.deletionCleanupPendingAt ?? now
        user.deletionCleanupDeletedBy = options.deletionCleanup.deletedBy ?? user.deletionCleanupDeletedBy ?? null
        user.deletionCleanupNextAttemptAt = new Date(now.getTime() + DELETION_CLEANUP_LEASE_MS)
        user.deletionCleanupAttempts = 0
      }
      await tx.flush()
      return true
    }
    return ownerTx ? mutate(ownerTx) : this.em.fork().transactional(mutate)
  }

  async hardDelete(
    userId: string,
    scope: { tenantId: string; organizationId?: string | null },
    ownerTx?: EntityManager,
  ): Promise<boolean> {
    const baseWhere: FilterQuery<CustomerUser> = { id: userId, tenantId: scope.tenantId }
    if (scope.organizationId) baseWhere.organizationId = scope.organizationId

    const mutate = async (tx: EntityManager) => {
      const user = await findOneWithDecryption(
        tx,
        CustomerUser,
        baseWhere,
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        { tenantId: scope.tenantId, organizationId: scope.organizationId ?? undefined },
      )
      if (!user) return false

      const emailHashes = typeof user.email === 'string' ? lookupHashCandidates(user.email) : []
      await tx.nativeDelete(CustomerUserSession, { user: user.id })
      await tx.nativeDelete(CustomerUserEmailVerification, { user: user.id })
      await tx.nativeDelete(CustomerUserPasswordReset, { user: user.id })
      await tx.nativeDelete(CustomerUserRole, { user: user.id })
      await tx.nativeDelete(CustomerUserAcl, { user: user.id, tenantId: scope.tenantId })
      if (emailHashes.length > 0) {
        const invWhere: FilterQuery<CustomerUserInvitation> = {
          tenantId: scope.tenantId,
          emailHash: { $in: emailHashes },
          ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        }
        await tx.nativeDelete(CustomerUserInvitation, invWhere)
      }
      await tx.nativeDelete(CustomerUser, baseWhere)
      return true
    }
    return ownerTx ? mutate(ownerTx) : this.em.fork().transactional(mutate)
  }
}
