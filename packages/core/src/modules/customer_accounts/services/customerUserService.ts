import type { FilterQuery } from '@mikro-orm/core'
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
import { lockCustomerForPasswordChange } from '../lib/lockCustomerForPasswordChange'

const MAX_FAILED_ATTEMPTS = 5
const LOCKOUT_DURATION_MS = 15 * 60 * 1000 // 15 minutes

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
    const lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS)
    await this.em.getKysely<CustomerUserLockoutDatabase>()
      .updateTable('customer_users')
      .set((eb) => ({
        failed_login_attempts: eb('failed_login_attempts', '+', 1),
        locked_until: eb
          .case()
          .when('failed_login_attempts', '>=', MAX_FAILED_ATTEMPTS - 1)
          .then(eb.fn<Date>('greatest', [eb.ref('locked_until'), eb.val(lockedUntil)]))
          .else(eb.ref('locked_until'))
          .end(),
      }))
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

  async softDelete(
    userId: string,
    scope?: { tenantId: string; organizationId: string | null },
<<<<<<< HEAD
=======
    options?: { deletedBy?: string | null; ownerTx?: EntityManager },
>>>>>>> b2d26e2d56 (fix(customer_accounts): enforce caller privilege ceiling on portal user delete and role updates (#13952) (#14419))
  ): Promise<void> {
    const where: Record<string, unknown> = { id: userId }
    if (scope) {
<<<<<<< HEAD
      where.tenantId = scope.tenantId
      where.organizationId = scope.organizationId
    }
    await this.em.nativeUpdate(CustomerUser, where, {
      deletedAt: new Date(),
      isActive: false,
    })
=======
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
>>>>>>> b2d26e2d56 (fix(customer_accounts): enforce caller privilege ceiling on portal user delete and role updates (#13952) (#14419))
  }

  async anonymize(
    userId: string,
    scope: { tenantId: string; organizationId?: string | null },
    ownerTx?: EntityManager,
  ): Promise<boolean> {
    const baseWhere: FilterQuery<CustomerUser> = { id: userId, tenantId: scope.tenantId }
    if (scope.organizationId) baseWhere.organizationId = scope.organizationId
    const now = new Date()

    const mutate = async (tx: EntityManager) => {
      const user = await findOneWithDecryption(
        tx,
        CustomerUser,
        baseWhere,
        undefined,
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

      const placeholderEmail = `erased+${user.id}@erased.invalid`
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
        undefined,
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
