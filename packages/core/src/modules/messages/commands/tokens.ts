import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { Message, MessageAccessToken, MessageRecipient } from '../data/entities'
import { User } from '../../auth/data/entities'
import { emitMessagesEvent } from '../events'
import { authTokenLookupFilter, hashAuthToken } from '../../auth/lib/tokenHash'
import { MAX_TOKEN_USE_COUNT, consumeMessageAccessToken } from '../lib/tokenConsumption'

export { MAX_TOKEN_USE_COUNT }

const consumeTokenSchema = z.object({
  token: z.string().min(1),
})

const consumeTokenCommand: CommandHandler<unknown, { messageId: string; recipientUserId: string }> = {
  id: 'messages.tokens.consume',
  async execute(rawInput, ctx) {
    const input = consumeTokenSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const primaryHash = hashAuthToken(input.token)
    const tokenFilter = authTokenLookupFilter(input.token)
    const accessToken = await em.findOne(MessageAccessToken, { token: tokenFilter })
    if (!accessToken) {
      throw new Error('Invalid or expired link')
    }

    const message = await em.findOne(Message, {
      id: accessToken.messageId,
      deletedAt: null,
      isDraft: false,
    })
    if (!message) {
      throw new Error('Message not found')
    }

    const preCheckRecipient = await em.findOne(MessageRecipient, {
      messageId: accessToken.messageId,
      recipientUserId: accessToken.recipientUserId,
      deletedAt: null,
    })
    if (!preCheckRecipient) {
      throw new Error('Invalid or expired link')
    }

    const recipientUser = await em.findOne(
      User,
      {
        id: accessToken.recipientUserId,
        tenantId: message.tenantId,
        deletedAt: null,
        isConfirmed: true,
      },
      { fields: ['id', 'isConfirmed'] },
    )
    if (!recipientUser || recipientUser.isConfirmed === false) {
      throw new Error('Invalid or expired link')
    }

    const result = await consumeMessageAccessToken(em, accessToken.id)
    if (!result.ok) {
      if (result.reason === 'expired') throw new Error('This link has expired')
      throw new Error('This link can no longer be used')
    }
    em.clear()

    const recipient = await em.findOne(MessageRecipient, {
      messageId: accessToken.messageId,
      recipientUserId: accessToken.recipientUserId,
      deletedAt: null,
    })
    if (!recipient) {
      throw new Error('Invalid or expired link')
    }

    let becameRead = false
    if (recipient.status === 'unread') {
      recipient.status = 'read'
      recipient.readAt = new Date()
      becameRead = true
    }
    await em.flush()
    if (
      typeof accessToken.token === 'string' &&
      accessToken.token !== primaryHash &&
      typeof em.nativeUpdate === 'function'
    ) {
      await em.nativeUpdate(
        MessageAccessToken,
        { id: accessToken.id, token: accessToken.token },
        { token: primaryHash },
      )
    }
    if (becameRead) {
      await emitMessagesEvent(
        'messages.message.read',
        {
          messageId: message.id,
          recipientUserId: accessToken.recipientUserId,
          userId: accessToken.recipientUserId,
          source: 'token',
          tenantId: message.tenantId,
          organizationId: message.organizationId ?? null,
        },
        {
          persistent: true,
          tenantId: message.tenantId,
          organizationId: message.organizationId ?? null,
        },
      )
    }

    return {
      messageId: message.id,
      recipientUserId: accessToken.recipientUserId,
    }
  },
}

registerCommand(consumeTokenCommand)
