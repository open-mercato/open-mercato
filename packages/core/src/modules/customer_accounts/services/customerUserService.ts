import { EntityManager } from '@mikro-orm/postgresql'
import { hash, compare } from 'bcryptjs'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const BCRYPT_COST = 10
const MAX_FAILED_ATTEMPTS = 5
const LOCKOUT_DURATION_MS = 15 * 60 * 1000 // 15 minutes

export class CustomerUserService {
  constructor(private em: EntityManager) {}

  async createUser(
    email: string,
    password: string,
    displayName: string,
    scope: { tenantId: string; organizationId: string },
  ): Promise<CustomerUser> {
    const passwordHash = await hash(password, BCRYPT_COST)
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
    return findOneWithDecryption(
      this.em,
      CustomerUser,
      {
        emailHash: { $in: lookupHashCandidates(email) },
        tenantId,
        deletedAt: null,
      } as any,
      undefined,
      { tenantId },
    )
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
    if (!user.passwordHash) return false
    return compare(password, user.passwordHash)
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
    const newCount = (user.failedLoginAttempts || 0) + 1
    const updates: Record<string, unknown> = { failedLoginAttempts: newCount }
    if (newCount >= MAX_FAILED_ATTEMPTS) {
      updates.lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS)
    }
    await this.em.nativeUpdate(CustomerUser, { id: user.id }, updates)
    user.failedLoginAttempts = newCount
    if (updates.lockedUntil) user.lockedUntil = updates.lockedUntil as Date
  }

  async resetFailedAttempts(user: CustomerUser): Promise<void> {
    await this.em.nativeUpdate(CustomerUser, { id: user.id }, {
      failedLoginAttempts: 0,
      lockedUntil: null,
    })
    user.failedLoginAttempts = 0
    user.lockedUntil = null
  }

  async updatePassword(user: CustomerUser, newPassword: string, em?: EntityManager): Promise<void> {
    const passwordHash = await hash(newPassword, BCRYPT_COST)
    await (em ?? this.em).nativeUpdate(CustomerUser, {
      id: user.id,
      tenantId: user.tenantId,
      organizationId: user.organizationId,
    }, { passwordHash })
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
  ): Promise<void> {
    const where: Record<string, unknown> = { id: userId }
    if (scope) {
      where.tenantId = scope.tenantId
      where.organizationId = scope.organizationId
    }
<<<<<<< HEAD
    await this.em.nativeUpdate(CustomerUser, where, {
      deletedAt: new Date(),
      isActive: false,
    })
=======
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
>>>>>>> 1fd1fd7464 (fix(customer_accounts): re-verify password session proof under row lock on portal login (#14644) (#14712))
  }
}
