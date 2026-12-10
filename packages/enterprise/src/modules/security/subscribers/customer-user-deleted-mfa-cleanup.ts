import type { EntityManager } from '@mikro-orm/postgresql'
import { MfaChallenge, MfaRecoveryCode, PrincipalType, UserMfaMethod } from '../data/entities'
import { customerUserDeletedEventSchema } from '../data/validators'

export const metadata = {
  event: 'customer_accounts.user.deleted',
  persistent: true,
  id: 'security:customer-user-deleted-mfa-cleanup',
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function customerUserDeletedMfaCleanup(
  payload: unknown,
  ctx: ResolverContext,
): Promise<void> {
  const parsed = customerUserDeletedEventSchema.safeParse(payload)
  if (!parsed.success) return
  const { id: userId, tenantId } = parsed.data

  const em = ctx.resolve<EntityManager>('em').fork()
  const now = new Date()

  await em.nativeUpdate(
    UserMfaMethod,
    { principalType: PrincipalType.CUSTOMER_USER, userId, tenantId, deletedAt: null },
    { isActive: false, deletedAt: now, updatedAt: now },
  )
  await em.nativeDelete(
    MfaRecoveryCode,
    { principalType: PrincipalType.CUSTOMER_USER, userId, tenantId },
  )
  await em.nativeUpdate(
    MfaChallenge,
    { principalType: PrincipalType.CUSTOMER_USER, userId, tenantId, verifiedAt: null, expiresAt: { $gt: now } },
    { expiresAt: now },
  )
}
