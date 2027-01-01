import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '../../auth/data/entities'
import { Message } from '../data/entities'

export const metadata = {
  event: 'auth.user.updated',
  persistent: true,
  id: 'messages:cancel-scheduled-on-user-deactivated',
}

type AuthUserUpdatedPayload = {
  id?: string
  userId?: string
  tenantId?: string
  organizationId?: string | null
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
}

/** A deactivated author's scheduled messages must not go out on their behalf: they return to drafts. */
export default async function handler(payload: AuthUserUpdatedPayload, ctx: SubscriberContext): Promise<void> {
  const userId = typeof payload?.id === 'string' && payload.id.trim().length > 0
    ? payload.id.trim()
    : typeof payload?.userId === 'string' && payload.userId.trim().length > 0
      ? payload.userId.trim()
      : null
  const tenantId = typeof payload?.tenantId === 'string' && payload.tenantId.trim().length > 0
    ? payload.tenantId.trim()
    : null
  if (!userId || !tenantId) return

  const organizationId = typeof payload?.organizationId === 'string' && payload.organizationId.trim().length > 0
    ? payload.organizationId.trim()
    : null

  // Fork the shared worker EntityManager so this subscriber runs with an isolated identity map.
  const em = ctx.resolve<EntityManager>('em').fork()
  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, tenantId, deletedAt: null },
    { fields: ['id', 'isConfirmed'] },
    { tenantId, organizationId },
  )
  // Active users (normal profile updates or re-activated accounts) and already-deleted users
  // (handled by `cancel-scheduled-on-user-deleted`) are no-ops here.
  if (!user || user.isConfirmed !== false) return

  await em.nativeUpdate(
    Message,
    { senderUserId: userId, tenantId, status: 'scheduled', deletedAt: null },
    { status: 'draft', isDraft: true, scheduledAt: null, updatedAt: new Date() },
  )
}
