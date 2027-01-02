// Optional services. Their owners resolve the scoped entity manager and keep
// persistence details out of consumers, including when either module is disabled.
export const MESSAGE_DELIVERY_READER = 'messageDeliveryReader'
export const CHANNEL_EMAIL_READER = 'communicationChannelsEmailReader'

type Scope = { tenantId: string; organizationId: string }

export type MessageDeliveryReader = {
  readJointEmail(scope: Scope, input: { messageId: string; senderUserId: string; userChannelId: string }): Promise<{
    senderUserId: string
    sourceEntityId: string | null
    threadId: string | null
    parentMessageId: string | null
    participants: Array<{
      role: string
      email: string
      deliveryStatus: string | null
      sentAt: Date | null
      nextAttemptAt: Date | null
    }>
  } | null>
}

export type ChannelEmailReader = {
  readOutboundEmail(scope: Scope, messageId: string): Promise<{
    deliveryStatus: string
    createdAt: Date
    channelMetadata: Record<string, unknown> | null
    channelPayload: Record<string, unknown> | null
  } | null>
  hasInboundEmail(scope: Scope, linkIds: string[]): Promise<boolean>
}
