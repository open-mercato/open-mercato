import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { z } from 'zod'
import { MessageExternalParticipant } from '../../messages/data/entities'
import { DELIVERY_WINDOW_EXCEEDED_ERROR } from '../../messages/lib/externalParticipants'
import { MessageChannelLink } from '../data/entities'

export const metadata = {
  event: 'messages.message.delivery_finished',
  persistent: true,
  id: 'communication_channels:reconcile-expired-email-delivery',
}

const expiredDeliveryCandidate = z.object({
  messageId: z.string().min(1),
  tenantId: z.string().min(1),
  organizationId: z.string().min(1),
  failedCount: z.number().int().positive(),
})

export default async function handle(payload: unknown, ctx: { resolve: <T>(name: string) => T }): Promise<void> {
  const parsed = expiredDeliveryCandidate.safeParse(payload)
  if (!parsed.success) return
  const { messageId, tenantId, organizationId } = parsed.data
  const scope = { tenantId, organizationId }
  const participants = { ...scope, messageId }
  const em = ctx.resolve<EntityManager>('em')
  const expired = {
    ...participants, deliveryStatus: 'failed' as const, sentAt: null, deliveryError: DELIVERY_WINDOW_EXCEEDED_ERROR,
  }
  if (!await em.count(MessageExternalParticipant, expired)) return
  await em.transactional(async (trx) => {
    const link = await findOneWithDecryption(
      trx,
      MessageChannelLink,
      { ...participants, direction: 'outbound', channelType: 'email', externalParticipantId: null, deliveryStatus: 'pending' },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      scope,
    )
    if (!link || link.deliveryStatus !== 'pending' || !link.channelMetadata?.crmPersonId) return
    if (await trx.count(MessageExternalParticipant, { ...participants, deliveryStatus: 'pending' })) return
    if (!await trx.count(MessageExternalParticipant, expired)) return
    link.deliveryStatus = link.externalMessageId ? 'sent' : 'failed'
    link.channelMetadata = { ...link.channelMetadata, deliveryFailureId: randomUUID() }
    await trx.flush()
  })
}
