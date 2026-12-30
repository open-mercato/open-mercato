import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CalendarConnection } from '../data/entities'
import { enqueueLifecycleReconcile } from '../lib/queues'

const rawAuthUserUpdatedSchema = z.object({
  id: z.string().trim().min(1).optional(),
  userId: z.string().trim().min(1).optional(),
  tenantId: z.string().trim().min(1).optional(),
  organizationId: z.string().trim().min(1).nullable().optional(),
})

function parseAuthUserUpdatedPayload(
  payload: unknown,
): { id: string; tenantId: string; organizationId: string | null } | null {
  const parsed = rawAuthUserUpdatedSchema.safeParse(payload)
  if (!parsed.success) return null
  const id = parsed.data.id ?? parsed.data.userId
  const tenantId = parsed.data.tenantId
  if (!id || !tenantId) return null
  return {
    id,
    tenantId,
    organizationId: parsed.data.organizationId ?? null,
  }
}

/**
 * Subscriber: pause any live calendar sync connections owned by a user when
 * that user is deactivated (`auth.user.updated` with `isConfirmed === false`,
 * issue #13938). Reconciles through the existing level-triggered lifecycle
 * worker so lease epochs and cleanup fences stay consistent.
 */
export const metadata = {
  event: 'auth.user.updated',
  persistent: true,
  id: 'calendar_sync:user-deactivated',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(
  payload: unknown,
  ctx: SubscriberContext,
): Promise<void> {
  const parsed = parseAuthUserUpdatedPayload(payload)
  if (!parsed) return

  const em = (ctx.resolve('em') as EntityManager).fork()
  const user = await findOneWithDecryption(
    em,
    User,
    {
      id: parsed.id,
      tenantId: parsed.tenantId,
      deletedAt: null,
    },
    { fields: ['id', 'isConfirmed'] },
    { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
  )
  if (!user || user.isConfirmed !== false) return

  const connections = await em.find(CalendarConnection, {
    userId: parsed.id,
    tenantId: parsed.tenantId,
    deletedAt: null,
    status: { $ne: 'paused' },
  })
  const seenChannelIds = new Set<string>()
  for (const conn of connections) {
    if (seenChannelIds.has(conn.channelId)) continue
    seenChannelIds.add(conn.channelId)
    await enqueueLifecycleReconcile({
      channelId: conn.channelId,
      tenantId: conn.tenantId,
      organizationId: conn.organizationId ?? null,
    })
  }
}
