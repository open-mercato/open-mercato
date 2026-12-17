import type { EntityManager } from '@mikro-orm/postgresql'
import { readAuthUserDeletedPayload } from '@open-mercato/shared/lib/auth/userDeletedEvent'
import { PrincipalType } from '../data/entities'
import { deleteSecurityDataForUser } from '../lib/privacy'

export const metadata = {
  event: 'auth.user.deleted',
  persistent: true,
  id: 'security:user-deleted-cleanup',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  const parsed = readAuthUserDeletedPayload(payload)
  if (!parsed) return
  const em = (ctx.resolve('em') as EntityManager).fork()
  await em.transactional(async (tx) => {
    await deleteSecurityDataForUser(
      tx,
      { tenantId: parsed.tenantId, ...(parsed.organizationId ? { organizationId: parsed.organizationId } : {}) },
      parsed.id,
      PrincipalType.USER,
    )
  })
}
