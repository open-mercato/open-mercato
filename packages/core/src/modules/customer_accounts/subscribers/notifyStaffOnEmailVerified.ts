import type { EntityManager } from '@mikro-orm/postgresql'
import type { EventBus } from '@open-mercato/events/types'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerUser } from '../data/entities'

export const metadata = {
  event: 'customer_accounts.email.verified',
  persistent: true,
  id: 'customer_accounts:notify-staff-on-email-verified',
}

export default async function handle(
  payload: unknown,
  ctx: { resolve: <T = unknown>(name: string) => T; eventName?: string },
): Promise<void> {
  const data = payload as Record<string, unknown>
  const rawUserId = data?.id ?? data?.userId
  const userId = typeof rawUserId === 'string' ? rawUserId : null
  const tenantId = typeof data?.tenantId === 'string' ? data.tenantId : null
  if (!userId || !tenantId) return

  try {
    const em = ctx.resolve<EntityManager>('em')
    const user = await findOneWithDecryption(
      em,
      CustomerUser,
      { id: userId, tenantId, deletedAt: null },
      undefined,
      { tenantId },
    )
    if (!user || !user.isActive || !user.emailVerifiedAt || !user.email || !user.organizationId) return

    const eventBus = ctx.resolve<EventBus>('eventBus')
    await eventBus.emitEvent('notifications.create', {
      type: 'customer_accounts.user.signup',
      tenantId,
      organizationId: user.organizationId,
      sourceEntityId: user.id,
      data: { userId: user.id, email: user.email },
    })
  } catch {
    // Notifications module may not be available
  }
}
