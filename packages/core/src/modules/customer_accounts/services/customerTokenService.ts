import { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'
import {
  CustomerUser,
  CustomerUserEmailVerification,
  CustomerUserPasswordReset,
} from '@open-mercato/core/modules/customer_accounts/data/entities'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'

function getKysely(em: EntityManager): Kysely<any> {
  return (em as unknown as { getKysely: () => Kysely<any> }).getKysely()
}

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const MAGIC_LINK_TTL_MS = 15 * 60 * 1000 // 15 minutes
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000 // 60 minutes

export class CustomerTokenService {
  constructor(private em: EntityManager) {}

  async createEmailVerification(userId: string, tenantId: string): Promise<string> {
    const rawToken = generateSecureToken()
    const tokenHashed = hashToken(rawToken)
    const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS)
    const record = this.em.create(CustomerUserEmailVerification, {
      user: userId as any,
      token: tokenHashed,
      purpose: 'email_verification',
      expiresAt,
      createdAt: new Date(),
    } as any)
    await this.em.persist(record).flush()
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

  async createPasswordReset(userId: string, tenantId: string): Promise<string> {
    const rawToken = generateSecureToken()
    const tokenHashed = hashToken(rawToken)
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS)
    const record = this.em.create(CustomerUserPasswordReset, {
      user: userId as any,
      token: tokenHashed,
      expiresAt,
      createdAt: new Date(),
    } as any)
    await this.em.persist(record).flush()
    return rawToken
  }

<<<<<<< HEAD
  async verifyEmailToken(token: string, purpose: string, tenantId?: string): Promise<{ userId: string; tenantId: string } | null> {
=======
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
>>>>>>> 36a74be52c (fix(portal): enforce organization slug ownership and tenant portal access (#13028))
    const tokenHashed = hashToken(token)
    const record = await this.em.findOne(CustomerUserEmailVerification, {
      token: tokenHashed,
      purpose,
    }, { populate: ['user'] })
    if (!record) return null
    if (record.usedAt) return null
    if (record.expiresAt.getTime() < Date.now()) return null

    const user = record.user as CustomerUser
    if (tenantId && user?.tenantId !== tenantId) return null
    if (purpose === 'magic_link' && !(await isCustomerTenantActive(this.em, user?.tenantId))) return null

<<<<<<< HEAD
    const db = getKysely(this.em)
=======
    await beforeConsume?.(user.tenantId)

    const db = getKysely(em)
>>>>>>> 36a74be52c (fix(portal): enforce organization slug ownership and tenant portal access (#13028))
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
    return { userId: resolvedUserId, tenantId: resolvedTenantId }
  }

<<<<<<< HEAD
  async verifyPasswordResetToken(token: string, tenantId?: string): Promise<{ userId: string; tenantId: string } | null> {
=======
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
>>>>>>> 36a74be52c (fix(portal): enforce organization slug ownership and tenant portal access (#13028))
    const tokenHashed = hashToken(token)
    const record = await this.em.findOne(CustomerUserPasswordReset, {
      token: tokenHashed,
    }, { populate: ['user'] })
    if (!record) return null
    if (record.usedAt) return null
    if (record.expiresAt.getTime() < Date.now()) return null

<<<<<<< HEAD
    const user = record.user as CustomerUser
    if (tenantId && user?.tenantId !== tenantId) return null
=======
    const user = record.user
    if (!user || (tenantId && user.tenantId !== tenantId)) return null

    await beforeConsume?.(user.tenantId)
    if (!await lockCustomerForPasswordChange(em, user)) return null
>>>>>>> 36a74be52c (fix(portal): enforce organization slug ownership and tenant portal access (#13028))

    const db = getKysely(this.em)
    const updateResult = await db
      .updateTable('customer_user_password_resets' as any)
      .set({ used_at: new Date() } as any)
      .where('id' as any, '=', record.id)
      .where('used_at' as any, 'is', null)
      .where('expires_at' as any, '>', new Date())
      .executeTakeFirst()
    const consumed = Number(updateResult?.numUpdatedRows ?? 0)
    if (consumed === 0) return null

    const resolvedUserId = typeof user === 'string' ? user : user.id
    const resolvedTenantId = typeof user === 'string' ? '' : user.tenantId
    return { userId: resolvedUserId, tenantId: resolvedTenantId }
  }
}
