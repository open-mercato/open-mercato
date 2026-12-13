import type { EntityManager } from '@mikro-orm/postgresql'
import { readAuthUserDeletedPayload } from '@open-mercato/shared/lib/auth/userDeletedEvent'
import { deleteUserDevicesForUser } from '../lib/privacy'

export const metadata = {
  event: 'auth.user.deleted',
  persistent: true,
  id: 'devices:user-deleted-cleanup',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handler(
  payload: unknown,
  ctx: SubscriberContext,
): Promise<void> {
  const parsed = readAuthUserDeletedPayload(payload)
  if (!parsed) return

  const em = (ctx.resolve('em') as EntityManager).fork()
  await deleteUserDevicesForUser(em, { tenantId: parsed.tenantId }, parsed.id)
}
