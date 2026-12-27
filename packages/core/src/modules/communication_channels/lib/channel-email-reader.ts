import type { EntityManager } from '@mikro-orm/postgresql'
import type { ChannelEmailReader } from '@open-mercato/core/helpers/email/deliveryReaders'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { MessageChannelLink } from '../data/entities'

export function createChannelEmailReader(em: EntityManager): ChannelEmailReader {
  return {
    async readOutboundEmail(scope, messageId) {
      if (!scope.tenantId || !scope.organizationId || !messageId) return null
      const link = await findOneWithDecryption(em, MessageChannelLink, {
        ...scope, messageId, direction: 'outbound', channelType: 'email', externalParticipantId: null,
      }, { fields: ['deliveryStatus', 'createdAt', 'channelMetadata', 'channelPayload'], disableIdentityMap: true }, scope)
      if (!link) return null
      return {
        deliveryStatus: link.deliveryStatus,
        createdAt: link.createdAt,
        channelMetadata: link.channelMetadata ?? null,
        channelPayload: link.channelPayload ?? null,
      }
    },
    async hasInboundEmail(scope, linkIds) {
      if (!scope.tenantId || !scope.organizationId) throw new Error('Email link scope is required')
      if (!linkIds.length) return false
      const reply = await findOneWithDecryption(em, MessageChannelLink, {
        ...scope, id: { $in: linkIds }, direction: 'inbound', channelType: 'email',
      }, { fields: ['id'], disableIdentityMap: true }, scope)
      return !!reply
    },
  }
}
