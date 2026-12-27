import type { EntityManager } from '@mikro-orm/postgresql'
import type { MessageDeliveryReader } from '@open-mercato/core/helpers/email/deliveryReaders'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Message, MessageExternalParticipant } from '../data/entities'

export function createMessageDeliveryReader(em: EntityManager): MessageDeliveryReader {
  return {
    async readJointEmail(scope, { messageId, senderUserId, userChannelId }) {
      if (!scope.tenantId || !scope.organizationId || !messageId || !senderUserId || !userChannelId) return null
      const message = await findOneWithDecryption(em, Message, {
        ...scope, id: messageId, deletedAt: null, senderUserId, sourceEntityId: userChannelId,
        sourceEntityType: 'communication_channels.send_as_user', visibility: 'public', isDraft: false, emailSendSeparately: false,
      }, { fields: ['id', 'threadId', 'parentMessageId', 'senderUserId', 'sourceEntityId'], disableIdentityMap: true }, scope)
      if (!message) return null
      // Two rows distinguish a single recipient from an ambiguous joint delivery.
      const participants = await findWithDecryption(em, MessageExternalParticipant, { ...scope, messageId }, {
        fields: ['role', 'email', 'deliveryStatus', 'sentAt', 'nextAttemptAt'], limit: 2, disableIdentityMap: true,
      }, scope)
      return {
        senderUserId: message.senderUserId,
        sourceEntityId: message.sourceEntityId ?? null,
        threadId: message.threadId ?? null,
        parentMessageId: message.parentMessageId ?? null,
        participants: participants.map(({ role, email, deliveryStatus, sentAt, nextAttemptAt }) => ({
          role, email, deliveryStatus: deliveryStatus ?? null, sentAt: sentAt ?? null, nextAttemptAt: nextAttemptAt ?? null,
        })),
      }
    },
  }
}
