import '@open-mercato/core/modules/messages/commands/messages'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { linkAttachmentsToMessage, linkLibraryAttachmentsToMessage } from '@open-mercato/core/modules/messages/lib/attachments'

const emitMessagesEventMock = jest.fn(async () => {})
const assertExternalEmailBudgetMock = jest.fn(async () => {})

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/externalEmailBudget', () => ({
  assertExternalEmailBudget: (...args: unknown[]) => assertExternalEmailBudgetMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/attachments', () => ({
  linkAttachmentsToMessage: jest.fn(),
  linkLibraryAttachmentsToMessage: jest.fn(),
  copyAttachmentsForForwardMessages: jest.fn(),
}))

/**
 * #5535 — an inbound channel message has the channel system user as its sender
 * and, on an unassigned conversation, no recipient rows at all. The
 * sender-or-recipient reply guard therefore denied every operator, tenant admin
 * included, so nobody could answer what a channel delivered.
 */
describe('messages.messages.reply on a channel-linked thread (#5535)', () => {
  const inboundMessageId = '11111111-1111-4111-8111-111111111111'
  const threadId = '22222222-2222-4222-8222-222222222222'
  const replyMessageId = '33333333-3333-4333-8333-333333333333'
  const tenantId = '44444444-4444-4444-8444-444444444444'
  const organizationId = '55555555-5555-4555-8555-555555555555'
  const operatorUserId = '66666666-6666-4666-8666-666666666666'
  const systemUserId = '00000000-0000-0000-0000-000000000000'
  const otherOperatorUserId = '99999999-9999-4999-8999-999999999999'

  function grantedThread() {
    return {
      messageThreadId: threadId,
      externalConversationId: '77777777-7777-4777-8777-777777777777',
      channelId: '88888888-8888-4888-8888-888888888888',
      channelType: 'discord',
      canAccess: true,
    }
  }

  const inboundMessage = {
    id: inboundMessageId,
    threadId,
    senderUserId: systemUserId,
    subject: 'Incoming from Discord',
    body: 'Hello, my order has not arrived',
    type: 'channel.discord',
    visibility: 'public',
    sourceEntityType: 'communication_channels.external_conversation',
    sourceEntityId: '77777777-7777-4777-8777-777777777777',
    externalEmail: null,
    externalName: 'discord-user',
    bodyFormat: 'text',
    priority: 'normal',
    deletedAt: null,
    tenantId,
    organizationId,
  }

  function makeContainer(
    channelThreadAccess: unknown,
    options: { registered?: boolean; grantedFeatures?: string[] } = {},
  ) {
    const trx = {
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => (
        entity === Message ? { id: replyMessageId, ...data } : { ...data }
      )),
      persist: jest.fn(function persist(this: unknown) { return this }),
      flush: jest.fn(async () => {}),
    }

    const emFork = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message && where.id === inboundMessageId) return inboundMessage
        return null
      }),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === User) {
          const ids = (where?.id as { $in?: string[] } | undefined)?.$in ?? []
          return ids.map((id) => ({ id, tenantId }))
        }
        return []
      }),
      transactional: jest.fn(async (callback: (em: typeof trx) => Promise<void>) => callback(trx)),
      fork: jest.fn(),
    }

    const resolveChannelThreadAccess = jest.fn(async () => channelThreadAccess)
    // The fallback is gated on `messages.view` through RBAC, the same gate the
    // read routes apply, so the fixture grants it through a real wildcard match.
    const grantedFeatures = options.grantedFeatures ?? ['messages.*']
    const rbacService = {
      userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) => (
        authorizeFeatures(required, { grantedFeatures })
      )),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => emFork }
        if (name === 'rbacService') return rbacService
        if (name === 'eventBus') return { emitEvent: jest.fn(async () => {}) }
        if (name === 'communicationChannelsResolveChannelThreadAccess') {
          if (options.registered === false) throw new Error('[internal] service not registered')
          return resolveChannelThreadAccess
        }
        return null
      },
    }
    return { container, trx, resolveChannelThreadAccess, rbacService }
  }

  function replyInput() {
    return {
      messageId: inboundMessageId,
      body: 'Thanks for reaching out',
      bodyFormat: 'text' as const,
      sendViaEmail: false,
      replyAll: false,
      tenantId,
      organizationId,
      userId: operatorUserId,
    }
  }

  function commandCtx(container: unknown, features: string[]) {
    return {
      container,
      auth: { features },
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
    }
  }

  beforeEach(() => jest.clearAllMocks())

  it('lets an operator reply when the channel behind the thread grants access', async () => {
    const command = commandRegistry.get('messages.messages.reply')
    const { container, trx, resolveChannelThreadAccess } = makeContainer({
      messageThreadId: threadId,
      externalConversationId: '77777777-7777-4777-8777-777777777777',
      channelId: '88888888-8888-4888-8888-888888888888',
      channelType: 'discord',
      canAccess: true,
    })

    const result = await command!.execute(
      replyInput(),
      commandCtx(container, ['messages.compose']) as never,
    )

    expect((result as { id: string }).id).toBe(replyMessageId)
    expect(resolveChannelThreadAccess).toHaveBeenCalledWith(
      container,
      { tenantId, organizationId },
      { messageThreadId: threadId },
      { userId: operatorUserId, features: ['messages.compose'] },
    )
    const replyRow = trx.create.mock.calls.find(([entity]) => entity === Message)?.[1] as Record<string, unknown>
    expect(replyRow.threadId).toBe(threadId)
    expect(replyRow.parentMessageId).toBe(inboundMessageId)
    expect(replyRow.senderUserId).toBe(operatorUserId)
  })

  it('links reply attachments with the acting principal so owner access policies apply', async () => {
    const command = commandRegistry.get('messages.messages.reply')
    const { container } = makeContainer(grantedThread())
    const ctx = commandCtx(container, ['messages.compose'])
    const attachmentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

    await command!.execute({ ...replyInput(), attachmentIds: [attachmentId], attachmentRecordId: 'library-temp' }, ctx as never)

    const access = { auth: ctx.auth, container }
    expect(linkAttachmentsToMessage).toHaveBeenCalledWith(expect.anything(), replyMessageId, [attachmentId], organizationId, tenantId, access)
    expect(linkLibraryAttachmentsToMessage).toHaveBeenCalledWith(expect.anything(), replyMessageId, 'library-temp', organizationId, tenantId, access)
  })

  it('still denies a caller the channel itself refuses (personal mailbox of another user)', async () => {
    const command = commandRegistry.get('messages.messages.reply')
    const { container } = makeContainer({
      messageThreadId: threadId,
      externalConversationId: '77777777-7777-4777-8777-777777777777',
      channelId: '88888888-8888-4888-8888-888888888888',
      channelType: 'email',
      canAccess: false,
    })

    await expect(
      command!.execute(replyInput(), commandCtx(container, ['messages.compose']) as never),
    ).rejects.toThrow('Access denied')
  })

  it('denies a caller without messages.view, matching the read routes', async () => {
    const command = commandRegistry.get('messages.messages.reply')
    const { container, resolveChannelThreadAccess } = makeContainer(grantedThread(), {
      grantedFeatures: ['messages.compose'],
    })

    await expect(
      command!.execute(replyInput(), commandCtx(container, ['messages.compose']) as never),
    ).rejects.toThrow('Access denied')
    expect(resolveChannelThreadAccess).not.toHaveBeenCalled()
  })

  it('keeps denying a non-participant on an internal thread', async () => {
    const command = commandRegistry.get('messages.messages.reply')
    const { container } = makeContainer(null)

    await expect(
      command!.execute(replyInput(), commandCtx(container, ['messages.compose']) as never),
    ).rejects.toThrow('Access denied')
  })

  it('keeps denying when the channels module is not installed', async () => {
    const command = commandRegistry.get('messages.messages.reply')
    const { container } = makeContainer(null, { registered: false })

    await expect(
      command!.execute(replyInput(), commandCtx(container, ['messages.compose']) as never),
    ).rejects.toThrow('Access denied')
  })

  it('keeps participant authorization while resolving the outbound channel type', async () => {
    const command = commandRegistry.get('messages.messages.reply')
    const { container, resolveChannelThreadAccess, rbacService } = makeContainer(null)
    const emFork = (container.resolve('em') as { fork: () => { findOne: jest.Mock } }).fork()
    emFork.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Message && where.id === inboundMessageId) {
        return { ...inboundMessage, senderUserId: operatorUserId }
      }
      if (entity === MessageRecipient) return null
      return null
    })

    await command!.execute(replyInput(), commandCtx(container, ['messages.compose']) as never)

    expect(resolveChannelThreadAccess).toHaveBeenCalledTimes(1)
    expect(resolveChannelThreadAccess).toHaveBeenCalledWith(
      container,
      { tenantId, organizationId },
      { externalConversationId: inboundMessage.sourceEntityId },
      { userId: operatorUserId, features: ['messages.compose'] },
    )
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('never opens a non-public message through the channel fallback', async () => {
    const command = commandRegistry.get('messages.messages.reply')
    const { container, resolveChannelThreadAccess } = makeContainer(grantedThread())
    const emFork = (container.resolve('em') as { fork: () => { findOne: jest.Mock } }).fork()
    emFork.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Message && where.id === inboundMessageId) {
        return { ...inboundMessage, senderUserId: otherOperatorUserId, visibility: 'internal' }
      }
      return null
    })

    await expect(
      command!.execute(replyInput(), commandCtx(container, ['messages.compose']) as never),
    ).rejects.toThrow('Access denied')
    expect(resolveChannelThreadAccess).not.toHaveBeenCalled()
  })

  describe('reply recipients (#6391)', () => {
    function recipientRows(trx: { create: jest.Mock }) {
      return trx.create.mock.calls
        .filter(([entity]) => entity === MessageRecipient)
        .map(([, data]) => (data as { recipientUserId: string }).recipientUserId)
    }

    function sentEventPayload() {
      const call = emitMessagesEventMock.mock.calls.find(([eventId]) => eventId === 'messages.message.sent') as
        | [string, { recipientUserIds: string[]; externalEmail: string | null }]
        | undefined
      return call?.[1]
    }

    function withAssignedOperator(container: ReturnType<typeof makeContainer>['container'], message: Record<string, unknown>) {
      const emFork = (container.resolve('em') as { fork: () => { findOne: jest.Mock; find: jest.Mock } }).fork()
      emFork.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message && where.id === inboundMessageId) return message
        if (entity === MessageRecipient) return { messageId: inboundMessageId, recipientUserId: operatorUserId }
        return null
      })
      emFork.find.mockResolvedValue([{ messageId: inboundMessageId, recipientUserId: operatorUserId }])
    }

    it('never addresses the channel system user when replying to an inbound message', async () => {
      const command = commandRegistry.get('messages.messages.reply')
      const { container, trx } = makeContainer(grantedThread())
      withAssignedOperator(container, { ...inboundMessage, externalEmail: 'customer@example.com' })

      const result = await command!.execute(
        { ...replyInput(), sendViaEmail: true },
        commandCtx(container, ['messages.compose']) as never,
      )

      expect(recipientRows(trx)).toEqual([])
      expect((result as { recipientUserIds: string[] }).recipientUserIds).toEqual([])
      expect(sentEventPayload()).toEqual(expect.objectContaining({
        recipientUserIds: [],
        externalEmail: 'customer@example.com',
      }))
    })

    it('rejects an external reply before opening a transaction when the budget rejects it', async () => {
      const command = commandRegistry.get('messages.messages.reply')
      const { container } = makeContainer(grantedThread())
      withAssignedOperator(container, { ...inboundMessage, externalEmail: 'customer@example.com' })
      const rejection = new Error('budget exceeded')
      assertExternalEmailBudgetMock.mockRejectedValueOnce(rejection)

      await expect(command!.execute(
        { ...replyInput(), sendViaEmail: true },
        commandCtx(container, ['messages.compose']) as never,
      )).rejects.toBe(rejection)

      const emFork = (container.resolve('em') as { fork: () => { transactional: jest.Mock } }).fork()
      expect(emFork.transactional).not.toHaveBeenCalled()
      expect(emitMessagesEventMock).not.toHaveBeenCalled()
    })

    it.each([false, undefined])('rejects an email-channel reply before mutation when sendViaEmail is %s', async (sendViaEmail) => {
      const command = commandRegistry.get('messages.messages.reply')
      const { container } = makeContainer({ ...grantedThread(), channelType: 'email' })
      withAssignedOperator(container, { ...inboundMessage, externalEmail: 'customer@example.com' })
      const rejection = new Error('budget exceeded')
      assertExternalEmailBudgetMock.mockRejectedValueOnce(rejection)
      await expect(command!.execute(
        { ...replyInput(), sendViaEmail }, commandCtx(container, ['messages.compose']) as never,
      )).rejects.toBe(rejection)
      expect(assertExternalEmailBudgetMock).toHaveBeenCalledWith(container, { tenantId, userId: operatorUserId }, 'customer@example.com')
      expect((container.resolve('em') as { fork: () => { transactional: jest.Mock } }).fork().transactional).not.toHaveBeenCalled()
      expect(emitMessagesEventMock).not.toHaveBeenCalled()
    })

    it('fails closed before mutation when an email-channel reply has no effective recipient', async () => {
      const command = commandRegistry.get('messages.messages.reply')
      const { container } = makeContainer({ ...grantedThread(), channelType: 'email' })
      withAssignedOperator(container, inboundMessage)
      const rejection = new Error('budget unavailable')
      assertExternalEmailBudgetMock.mockRejectedValueOnce(rejection)
      await expect(command!.execute(replyInput(), commandCtx(container, ['messages.compose']) as never)).rejects.toBe(rejection)
      expect(assertExternalEmailBudgetMock).toHaveBeenCalledWith(container, { tenantId, userId: operatorUserId }, [])
      expect((container.resolve('em') as { fork: () => { transactional: jest.Mock } }).fork().transactional).not.toHaveBeenCalled()
      expect(emitMessagesEventMock).not.toHaveBeenCalled()
    })

    it('drops the channel system user from a reply-all', async () => {
      const command = commandRegistry.get('messages.messages.reply')
      const { container, trx } = makeContainer(grantedThread())
      withAssignedOperator(container, inboundMessage)
      const emFork = (container.resolve('em') as { fork: () => { find: jest.Mock } }).fork()
      emFork.find.mockImplementation(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === User) {
          const ids = (where?.id as { $in?: string[] } | undefined)?.$in ?? []
          return ids.map((id) => ({ id, tenantId }))
        }
        return [
          { messageId: inboundMessageId, recipientUserId: operatorUserId },
          { messageId: inboundMessageId, recipientUserId: otherOperatorUserId },
        ]
      })

      await command!.execute(
        { ...replyInput(), replyAll: true },
        commandCtx(container, ['messages.compose']) as never,
      )

      expect(recipientRows(trx)).toEqual([otherOperatorUserId])
      expect(sentEventPayload()?.recipientUserIds).toEqual([otherOperatorUserId])
    })

    it('drops the system user even when it is passed as an explicit recipient', async () => {
      const command = commandRegistry.get('messages.messages.reply')
      const { container, trx } = makeContainer(grantedThread())
      withAssignedOperator(container, inboundMessage)

      await command!.execute(
        { ...replyInput(), recipients: [{ userId: systemUserId, type: 'to' as const }] },
        commandCtx(container, ['messages.compose']) as never,
      )

      expect(recipientRows(trx)).toEqual([])
    })

    it('keeps an internal note on a channel thread without addressing the system user', async () => {
      const command = commandRegistry.get('messages.messages.reply')
      const { container, trx } = makeContainer(null)
      withAssignedOperator(container, { ...inboundMessage, visibility: 'internal', externalEmail: null })

      await command!.execute(replyInput(), commandCtx(container, ['messages.compose']) as never)

      const replyRow = trx.create.mock.calls.find(([entity]) => entity === Message)?.[1] as Record<string, unknown>
      expect(replyRow.visibility).toBe('internal')
      expect(recipientRows(trx)).toEqual([])
      expect(sentEventPayload()?.recipientUserIds).toEqual([])
    })
  })

  describe('messages.messages.forward (#6355)', () => {
    function forwardInput() {
      return {
        messageId: inboundMessageId,
        recipients: [{ userId: otherOperatorUserId, type: 'to' as const }],
        tenantId,
        organizationId,
        userId: operatorUserId,
      }
    }

    it('lets an operator forward an inbound message the channel grants access to', async () => {
      const command = commandRegistry.get('messages.messages.forward')
      const { container, trx, resolveChannelThreadAccess } = makeContainer(grantedThread())

      const result = await command!.execute(
        forwardInput(),
        commandCtx(container, ['messages.compose']) as never,
      )

      expect((result as { id: string }).id).toBe(replyMessageId)
      expect(resolveChannelThreadAccess).toHaveBeenCalledWith(
        container,
        { tenantId, organizationId },
        { messageThreadId: threadId },
        { userId: operatorUserId, features: ['messages.compose'] },
      )
      const forwardRow = trx.create.mock.calls.find(([entity]) => entity === Message)?.[1] as Record<string, unknown>
      expect(forwardRow.parentMessageId).toBe(inboundMessageId)
      expect(forwardRow.senderUserId).toBe(operatorUserId)
      expect(String(forwardRow.body)).toContain(inboundMessage.subject)
    })

    it('does not carry the correspondent address onto the forward', async () => {
      const command = commandRegistry.get('messages.messages.forward')
      const { container, trx } = makeContainer(grantedThread())
      const emFork = (container.resolve('em') as { fork: () => { findOne: jest.Mock } }).fork()
      emFork.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message && where.id === inboundMessageId) {
          return { ...inboundMessage, externalEmail: 'customer@example.com', externalName: 'Customer' }
        }
        return null
      })

      const result = await command!.execute(
        { ...forwardInput(), sendViaEmail: true },
        commandCtx(container, ['messages.compose']) as never,
      )

      const forwardRow = trx.create.mock.calls.find(([entity]) => entity === Message)?.[1] as Record<string, unknown>
      expect(forwardRow.externalEmail).toBeNull()
      expect(forwardRow.externalName).toBeNull()
      expect((result as { externalEmail: string | null }).externalEmail).toBeNull()
      expect(emitMessagesEventMock).toHaveBeenCalledWith(
        'messages.message.sent',
        expect.objectContaining({ externalEmail: null, forwardedFrom: inboundMessageId }),
        expect.anything(),
      )
    })

    it('denies a caller without messages.view before consulting the channel', async () => {
      const command = commandRegistry.get('messages.messages.forward')
      const { container, resolveChannelThreadAccess } = makeContainer(grantedThread(), {
        grantedFeatures: ['messages.compose'],
      })

      await expect(
        command!.execute(forwardInput(), commandCtx(container, ['messages.compose']) as never),
      ).rejects.toThrow('Access denied')
      expect(resolveChannelThreadAccess).not.toHaveBeenCalled()
    })

    it('never forwards a non-public message through the channel fallback', async () => {
      const command = commandRegistry.get('messages.messages.forward')
      const { container, resolveChannelThreadAccess } = makeContainer(grantedThread())
      const emFork = (container.resolve('em') as { fork: () => { findOne: jest.Mock } }).fork()
      emFork.findOne.mockImplementation(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message && where.id === inboundMessageId) {
          return { ...inboundMessage, senderUserId: otherOperatorUserId, visibility: null }
        }
        return null
      })

      await expect(
        command!.execute(forwardInput(), commandCtx(container, ['messages.compose']) as never),
      ).rejects.toThrow('Access denied')
      expect(resolveChannelThreadAccess).not.toHaveBeenCalled()
    })

    it('still denies a caller the channel itself refuses', async () => {
      const command = commandRegistry.get('messages.messages.forward')
      const { container } = makeContainer({ ...grantedThread(), canAccess: false })

      await expect(
        command!.execute(forwardInput(), commandCtx(container, ['messages.compose']) as never),
      ).rejects.toThrow('Access denied')
    })

    it('rejects an external forward before opening a transaction when the budget rejects it', async () => {
      const command = commandRegistry.get('messages.messages.forward')
      const { container } = makeContainer(null)
      const emFork = (container.resolve('em') as { fork: () => { findOne: jest.Mock; transactional: jest.Mock } }).fork()
      emFork.findOne.mockImplementation(async (entity: unknown) => (
        entity === Message
          ? { ...inboundMessage, senderUserId: operatorUserId, sourceEntityType: null, externalEmail: 'customer@example.com' }
          : null
      ))
      const rejection = new Error('budget exceeded')
      assertExternalEmailBudgetMock.mockRejectedValueOnce(rejection)

      await expect(command!.execute(
        { ...forwardInput(), sendViaEmail: true },
        commandCtx(container, ['messages.compose']) as never,
      )).rejects.toBe(rejection)

      expect(emFork.transactional).not.toHaveBeenCalled()
      expect(emitMessagesEventMock).not.toHaveBeenCalled()
    })

    it('keeps denying a non-participant on an internal thread', async () => {
      const command = commandRegistry.get('messages.messages.forward')
      const { container } = makeContainer(null)

      await expect(
        command!.execute(forwardInput(), commandCtx(container, ['messages.compose']) as never),
      ).rejects.toThrow('Access denied')
    })
  })
})
