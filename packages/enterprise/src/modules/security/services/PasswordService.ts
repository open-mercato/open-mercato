import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import {
  lockUserBoundApiKeys,
  revokeUserBoundApiKeys,
  type ApiKeyRevocationLog,
} from '@open-mercato/core/modules/api_keys/lib/userBoundKeys'
import { LoginToken, PasswordReset, Session, User } from '@open-mercato/core/modules/auth/data/entities'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { validatePassword } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitSecurityEvent } from '../events'

export type PasswordPolicyValidation = {
  valid: boolean
  errors: string[]
}

export class PasswordServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly errors?: string[],
    public readonly field?: 'currentPassword' | 'newPassword',
  ) {
    super(message)
    this.name = 'PasswordServiceError'
  }
}

export class PasswordService {
  constructor(private em: EntityManager, private actionLog?: ApiKeyRevocationLog | null) {}

  validatePasswordPolicy(password: string): PasswordPolicyValidation {
    const validation = validatePassword(password)
    return {
      valid: validation.ok,
      errors: validation.violations,
    }
  }

  async verifyPassword(userId: string, password: string): Promise<boolean> {
    const user = await this.findUserById(userId)
    if (!user?.passwordHash) return false
    return getPasswordHasher().verify(password, user.passwordHash)
  }

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    currentSessionId?: string | null,
  ): Promise<void> {
    const eventPayload = await this.em.transactional(async (em) => {
      await lockUserBoundApiKeys(em, userId)
      const user = await findOneWithDecryption(
        em,
        User,
        { id: userId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        {},
      )
      if (!user) {
        throw new PasswordServiceError('User not found', 404)
      }
      if (!user.passwordHash) {
        throw new PasswordServiceError('Password authentication is not available for this user', 400)
      }

      const passwordHasher = getPasswordHasher()
      const currentPasswordValid = await passwordHasher.verify(currentPassword, user.passwordHash)
      if (!currentPasswordValid) {
        throw new PasswordServiceError('Current password is invalid', 400, undefined, 'currentPassword')
      }

      const policyValidation = this.validatePasswordPolicy(newPassword)
      if (!policyValidation.valid) {
        throw new PasswordServiceError(
          'Password does not meet the requirements',
          400,
          policyValidation.errors,
          'newPassword',
        )
      }

      const sameAsCurrent = await passwordHasher.verify(newPassword, user.passwordHash)
      if (sameAsCurrent) {
        throw new PasswordServiceError('New password must be different from current password', 400, undefined, 'newPassword')
      }

      const changedAt = new Date()
      user.passwordHash = await passwordHasher.hash(newPassword)
      await em.nativeDelete(Session, {
        user: userId,
        ...(currentSessionId ? { id: { $ne: currentSessionId } } : {}),
      })
      await em.nativeUpdate(PasswordReset, { user: userId, usedAt: null }, { usedAt: changedAt })
      await em.nativeDelete(LoginToken, { user: userId, usedAt: null })
      await em.flush()
      await revokeUserBoundApiKeys(em, { userId, actorUserId: userId, actionLog: this.actionLog })
      return {
        userId,
        tenantId: user.tenantId ?? null,
        organizationId: user.organizationId ?? null,
        changedAt: changedAt.toISOString(),
      }
    })
    await emitSecurityEvent('security.password.changed', eventPayload, organizationEventScope(eventPayload))
    await emitSecurityEvent('security.password.notification_requested', eventPayload)
  }

  private async findUserById(userId: string): Promise<User | null> {
    return findOneWithDecryption(
      this.em,
      User,
      { id: userId, deletedAt: null },
      undefined,
      {},
    )
  }
}

export default PasswordService
