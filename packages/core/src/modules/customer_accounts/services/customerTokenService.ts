import { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'
import {
  CustomerUser,
  CustomerUserEmailVerification,
  CustomerUserPasswordReset,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'
import { EMAIL_VERIFICATION_TTL_MS } from '../lib/pendingSignup'
import { lockCustomerForPasswordChange } from '../lib/lockCustomerForPasswordChange'

function getKysely(em: EntityManager): Kysely<any> {
  return (em as unknown as { getKysely: () => Kysely<any> }).getKysely()
}

const MAGIC_LINK_TTL_MS = 15 * 60 * 1000 // 15 minutes
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000 // 60 minutes
export type CustomerTokenPurpose = 'email_verification' | 'magic_link' | 'password_reset'

export class CustomerTokenService {
  constructor(private em: EntityManager) {}

  async createEmailVerification(
    userId: string,
    tenantId: string,
    createdAt = new Date(),
    em = this.em,
    options?: { replaceUnused?: boolean },
  ): Promise<string> {
    const rawToken = generateSecureToken()
    const tokenHashed = hashToken(rawToken)
    const expiresAt = new Date(createdAt.getTime() + EMAIL_VERIFICATION_TTL_MS)
    const insertAndOptionallyRetire = async (tx: EntityManager) => {
      const record = tx.create(CustomerUserEmailVerification, {
        user: userId as any,
        token: tokenHashed,
        purpose: 'email_verification',
        expiresAt,
        createdAt,
      } as any)
      await tx.persist(record).flush()
      if (options?.replaceUnused) {
        await tx.nativeDelete(CustomerUserEmailVerification, {
          user: userId,
          purpose: 'email_verification',
          usedAt: null,
          id: { $ne: record.id },
        })
      }
    }
    if (options?.replaceUnused) {
      await em.transactional(insertAndOptionallyRetire)
    } else {
      await insertAndOptionallyRetire(em)
    }
    return rawToken
  }

  async createMagicLink(userId: string, tenantId: string): Promise<string> {
    const rawToken = generateSecureToken()
    const tokenHashed = hashToken(rawToken)
    const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_MS)
    const record = this.em.create(CustomerUserEmailVerification, {
      user: userId as any,
      token: tokenHashed,
      purpose: 'magic_link',
      expiresAt,
      createdAt: new Date(),
    } as any)
    await this.em.persist(record).flush()
    return rawToken
  }

  /**
   * Issues a password reset link and retires the user's earlier unused ones in the same
   * transaction. The new row is inserted first: its foreign key check takes a key-share lock on
   * the user row before any other reset row is touched, which keeps the user-row-first lock order
   * of every customer credential flow. It takes no explicit lock on the user row.
   */
  async createPasswordReset(userId: string, tenantId: string): Promise<string> {
    const rawToken = generateSecureToken()
    const tokenHashed = hashToken(rawToken)
    const createdAt = new Date()
    const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TTL_MS)
    await this.em.transactional(async (tx) => {
      const record = tx.create(CustomerUserPasswordReset, {
        user: userId as any,
        token: tokenHashed,
        expiresAt,
        createdAt,
      } as any)
      await tx.persist(record).flush()
      await tx.nativeDelete(CustomerUserPasswordReset, { user: userId, usedAt: null, id: { $ne: record.id } })
    })
    return rawToken
  }

  async findActiveTokenTenant(token: string, purpose: CustomerTokenPurpose): Promise<string | null> {
    const where = { token: hashToken(token), usedAt: null, expiresAt: { $gt: new Date() } }
    const record = purpose === 'password_reset'
      ? await this.em.findOne(CustomerUserPasswordReset, where, { populate: ['user'] })
      : await this.em.findOne(CustomerUserEmailVerification, { ...where, purpose }, { populate: ['user'] })
    const tenantId = record?.user?.tenantId
    if (!tenantId) return null
    if (purpose === 'magic_link' && !(await isCustomerTenantActive(this.em, tenantId))) return null
    return tenantId
  }

  async verifyEmailToken(
    token: string,
    purpose: string,
    tenantId?: string,
    em = this.em,
    beforeConsume?: (tenantId: string) => Promise<void>,
  ): Promise<{ userId: string; tenantId: string; organizationId?: string } | null> {
    const tokenHashed = hashToken(token)
    const record = await em.findOne(CustomerUserEmailVerification, {
      token: tokenHashed,
      purpose,
    }, { populate: ['user'] })
    if (!record) return null
    if (record.usedAt) return null
    if (record.expiresAt.getTime() < Date.now()) return null

    const user = record.user as CustomerUser
    if (!user || (tenantId && user.tenantId !== tenantId)) return null
    if (purpose === 'magic_link' && !(await isCustomerTenantActive(em, user.tenantId))) return null

    await beforeConsume?.(user.tenantId)
    if (purpose === 'email_verification' && !await lockCustomerForPasswordChange(em, user)) return null

    const db = getKysely(em)
    const updateResult = await db
      .updateTable('customer_user_email_verifications' as any)
      .set({ used_at: new Date() } as any)
      .where('id' as any, '=', record.id)
      .where('used_at' as any, 'is', null)
      .where('expires_at' as any, '>', new Date())
      .executeTakeFirst()
    const consumed = Number(updateResult?.numUpdatedRows ?? 0)
    if (consumed === 0) return null

    const resolvedUserId = typeof user === 'string' ? user : user.id
    const resolvedTenantId = typeof user === 'string' ? '' : user.tenantId
    return {
      userId: resolvedUserId,
      tenantId: resolvedTenantId,
      ...(purpose === 'email_verification' && typeof user !== 'string' ? { organizationId: user.organizationId } : {}),
    }
  }

  /**
   * Consumes a password reset link. The user row is locked before the link row, the same order
   * every other customer credential flow uses, so a concurrent password change or redemption
   * waits instead of deadlocking. Pass the caller's transactional `em` to hold the lock until the
   * new password is written.
   */
  async verifyPasswordResetToken(
    token: string,
    tenantId?: string,
    em = this.em,
    beforeConsume?: (tenantId: string) => Promise<void>,
  ): Promise<{ userId: string; tenantId: string } | null> {
    const tokenHashed = hashToken(token)
    const record = await em.findOne(CustomerUserPasswordReset, {
      token: tokenHashed,
    }, { populate: ['user'] })
    if (!record) return null
    if (record.usedAt) return null
    if (record.expiresAt.getTime() < Date.now()) return null

    const user = record.user
    if (!user || (tenantId && user.tenantId !== tenantId)) return null

    await beforeConsume?.(user.tenantId)
    if (!await lockCustomerForPasswordChange(em, user)) return null

    const db = getKysely(em)
    const updateResult = await db
      .updateTable('customer_user_password_resets' as any)
      .set({ used_at: new Date() } as any)
      .where('id' as any, '=', record.id)
      .where('used_at' as any, 'is', null)
      .where('expires_at' as any, '>', new Date())
      .executeTakeFirst()
    const consumed = Number(updateResult?.numUpdatedRows ?? 0)
    if (consumed === 0) return null

    return { userId: user.id, tenantId: user.tenantId }
  }
}
