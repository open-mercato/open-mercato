<<<<<<< HEAD
import type { EntityManager } from '@mikro-orm/postgresql'
import { compare, hash } from 'bcryptjs'
import { User } from '@open-mercato/core/modules/auth/data/entities'
=======
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { PasswordReset, Session, User } from '@open-mercato/core/modules/auth/data/entities'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
>>>>>>> 0df499da1b (fix(webhooks): scope outbound delivery and bound response reads (#12503))
import { validatePassword } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitSecurityEvent } from '../events'

const BCRYPT_COST = 10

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
  constructor(private em: EntityManager) {}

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
    return compare(password, user.passwordHash)
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const user = await this.findUserById(userId)
    if (!user) {
      throw new PasswordServiceError('User not found', 404)
    }
    if (!user.passwordHash) {
      throw new PasswordServiceError('Password authentication is not available for this user', 400)
    }

    const currentPasswordValid = await compare(currentPassword, user.passwordHash)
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

    const sameAsCurrent = await compare(newPassword, user.passwordHash)
    if (sameAsCurrent) {
      throw new PasswordServiceError('New password must be different from current password', 400, undefined, 'newPassword')
    }

<<<<<<< HEAD
    user.passwordHash = await hash(newPassword, BCRYPT_COST)
    await this.em.flush()
    const changedAt = new Date().toISOString()
    const eventPayload = {
      userId,
      tenantId: user.tenantId ?? null,
      organizationId: user.organizationId ?? null,
      changedAt,
    }
    await emitSecurityEvent('security.password.changed', eventPayload)
=======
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
      await em.flush()
      return {
        userId,
        tenantId: user.tenantId ?? null,
        organizationId: user.organizationId ?? null,
        changedAt: changedAt.toISOString(),
      }
    })
    await emitSecurityEvent('security.password.changed', eventPayload, organizationEventScope(eventPayload))
>>>>>>> 0df499da1b (fix(webhooks): scope outbound delivery and bound response reads (#12503))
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
