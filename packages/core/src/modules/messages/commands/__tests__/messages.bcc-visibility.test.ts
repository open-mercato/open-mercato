import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'

type RegisteredCommand = {
  id: string
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
  undo?: (args: { logEntry: unknown; ctx: unknown }) => Promise<void>
}

const mockRegisteredCommands = new Map<string, RegisteredCommand>()
const emitMessagesEventMock = jest.fn(async () => {})
const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const extractUndoPayloadMock = jest.fn()
const claimDueScheduledMessagesMock = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: RegisteredCommand) => {
    mockRegisteredCommands.set(command.id, command)
  },
}))

jest.mock('@open-mercato/core/modules/messages/events', () => ({
  emitMessagesEvent: (...args: unknown[]) => emitMessagesEventMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/commands/undo', () => ({
  extractUndoPayload: (...args: unknown[]) => extractUndoPayloadMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/attachments', () => ({
  linkAttachmentsToMessage: jest.fn(),
  linkLibraryAttachmentsToMessage: jest.fn(),
  copyAttachmentsForForwardMessages: jest.fn(),
  deleteMessageAttachmentRows: jest.fn(),
  enqueueMessageAttachmentSectionCleanup: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/messages/lib/scheduledRelease', () => ({
  claimDueScheduledMessages: (...args: unknown[]) => claimDueScheduledMessagesMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/forwarding', () => ({
  buildForwardThreadSlice: jest.fn(async () => []),
  buildForwardPreviewFromThreadSlice: jest.fn(async () => ({ subject: 'Fwd: Test', body: 'Forwarded body' })),
  buildForwardBodyFromLegacyInput: jest.fn((body: string) => body),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const senderUserId = '33333333-3333-4333-8333-333333333333'
const toUserId = '44444444-4444-4444-8444-444444444444'
const ccUserId = '55555555-5555-4555-8555-555555555555'
const bccUserId = '66666666-6666-4666-8666-666666666666'
const messageId = '77777777-7777-4777-8777-777777777777'

function findTenantUsers(entity: unknown, where?: Record<string, unknown>) {
  if (entity !== User) return []
  const ids = (where?.id as { $in?: string[] } | undefined)?.$in ?? []
  return ids.map((id) => ({ id, tenantId }))
}

function buildContainer(emFork: Record<string, unknown>) {
  if (!('find' in emFork)) {
    emFork.find = jest.fn(async (entity: unknown, where?: Record<string, unknown>) => findTenantUsers(entity, where))
  }
  const eventBus = { emitEvent: jest.fn(async () => {}) }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return { fork: () => emFork }
      if (name === 'eventBus') return eventBus
      if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) }
      throw new Error(`Unknown dependency: ${name}`)
    }),
  }
  return { container, eventBus }
}

describe('messages commands — BCC broadcast and replyAll isolation (#13961)', () => {
  beforeAll(() => {
    require('@open-mercato/core/modules/messages/commands/messages')
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('omits BCC recipients from messages.message.sent on compose while keeping to/cc', async () => {
    const command = mockRegisteredCommands.get('messages.messages.compose')!
    const emFork = {
      transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb({
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: messageId, ...data })),
        persist: jest.fn(() => ({ flush: jest.fn(async () => {}) })),
        flush: jest.fn(async () => {}),
      })),
    }
    const { container } = buildContainer(emFork)

    await command.execute({
      type: 'default',
      subject: 'Hello',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      isDraft: false,
      sendViaEmail: false,
      recipients: [
        { userId: toUserId, type: 'to' },
        { userId: ccUserId, type: 'cc' },
        { userId: bccUserId, type: 'bcc' },
      ],
      tenantId,
      organizationId,
      userId: senderUserId,
    }, { container, auth: { sub: senderUserId, tenantId } })

    const sentCall = emitMessagesEventMock.mock.calls.find(([eventId]) => eventId === 'messages.message.sent')
    expect(sentCall).toBeDefined()
    const payload = sentCall![1] as { recipientUserIds: string[]; recipientUserId?: string }
    expect(payload.recipientUserIds).toEqual([toUserId, ccUserId])
    expect(payload.recipientUserIds).not.toContain(bccUserId)
    expect(payload.recipientUserId).toBeUndefined()
  })

  it('scopes messages.message.sent strictly to sender when compose has only BCC recipients', async () => {
    const command = mockRegisteredCommands.get('messages.messages.compose')!
    const emFork = {
      transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb({
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: messageId, ...data })),
        persist: jest.fn(() => ({ flush: jest.fn(async () => {}) })),
        flush: jest.fn(async () => {}),
      })),
    }
    const { container } = buildContainer(emFork)

    await command.execute({
      type: 'default',
      subject: 'Secret copy only',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      isDraft: false,
      sendViaEmail: false,
      recipients: [{ userId: bccUserId, type: 'bcc' }],
      tenantId,
      organizationId,
      userId: senderUserId,
    }, { container, auth: { sub: senderUserId, tenantId } })

    const sentCall = emitMessagesEventMock.mock.calls.find(([eventId]) => eventId === 'messages.message.sent')
    expect(sentCall).toBeDefined()
    const payload = sentCall![1] as { recipientUserIds: string[]; recipientUserId?: string }
    expect(payload.recipientUserIds).toEqual([])
    expect(payload.recipientUserId).toBe(senderUserId)
  })

  it('omits BCC recipients from messages.message.sent when sending a draft', async () => {
    const command = mockRegisteredCommands.get('messages.messages.update_draft')!
    const draft = {
      id: messageId,
      threadId: null,
      senderUserId,
      type: 'default',
      visibility: 'internal',
      externalEmail: null,
      subject: 'Draft',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      status: 'draft',
      isDraft: true,
      sentAt: null,
      updatedAt: new Date('2026-12-20T10:00:00Z'),
      sendViaEmail: false,
      tenantId,
      organizationId,
      deletedAt: null,
    } as Message
    const emFork = {
      fork: () => emFork,
      begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      flush: jest.fn(async () => {}),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => findTenantUsers(entity, where)),
      findOne: jest.fn(async () => null),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
    }
    findOneWithDecryptionMock.mockResolvedValue(draft)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === MessageRecipient) {
        return [
          { recipientUserId: toUserId, recipientType: 'to', deletedAt: null },
          { recipientUserId: bccUserId, recipientType: 'bcc', deletedAt: null },
        ]
      }
      return []
    })
    const { container } = buildContainer(emFork)

    await command.execute({
      messageId,
      isDraft: false,
      tenantId,
      organizationId,
      userId: senderUserId,
    }, { container, auth: { sub: senderUserId, tenantId } })

    const sentCall = emitMessagesEventMock.mock.calls.find(([eventId]) => eventId === 'messages.message.sent')
    expect(sentCall).toBeDefined()
    expect((sentCall![1] as { recipientUserIds: string[] }).recipientUserIds).toEqual([toUserId])
  })

  it('omits BCC recipients from messages.message.sent on forward', async () => {
    const command = mockRegisteredCommands.get('messages.messages.forward')!
    const original = {
      id: messageId,
      threadId: messageId,
      senderUserId,
      type: 'default',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      subject: 'Original',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      status: 'sent',
      isDraft: false,
      sentAt: new Date('2026-12-20T10:00:00Z'),
      tenantId,
      organizationId,
      deletedAt: null,
    } as Message
    const newMessageId = '88888888-8888-4888-8888-888888888888'
    const emFork = {
      findOne: jest.fn(async () => ({ messageId, recipientUserId: toUserId, recipientType: 'to', deletedAt: null })),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => findTenantUsers(entity, where)),
      transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb({
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: newMessageId, ...data })),
        persist: jest.fn(() => ({ flush: jest.fn(async () => {}) })),
        flush: jest.fn(async () => {}),
      })),
    }
    findOneWithDecryptionMock.mockResolvedValue(original)
    const { container } = buildContainer(emFork)

    await command.execute({
      messageId,
      recipients: [
        { userId: ccUserId, type: 'to' },
        { userId: bccUserId, type: 'bcc' },
      ],
      body: 'Forwarding this',
      sendViaEmail: false,
      tenantId,
      organizationId,
      userId: toUserId,
    }, { container, auth: { sub: toUserId, tenantId } })

    const sentCall = emitMessagesEventMock.mock.calls.find(([eventId]) => eventId === 'messages.message.sent')
    expect(sentCall).toBeDefined()
    expect((sentCall![1] as { recipientUserIds: string[] }).recipientUserIds).toEqual([ccUserId])
  })

  it('omits BCC recipients from messages.message.sent when releasing a scheduled message', async () => {
    const command = mockRegisteredCommands.get('messages.messages.release_scheduled')!
    const scheduledMessage = {
      id: messageId,
      senderUserId,
      subject: 'Scheduled BCC subject',
      body: 'Scheduled BCC body',
      visibility: 'internal',
      sendViaEmail: false,
      externalEmail: null,
      senderChannelId: null,
      sourceEntityType: null,
      tenantId,
      organizationId,
    } as Message
    claimDueScheduledMessagesMock.mockResolvedValue([{ id: messageId, attempts: 1, scheduledAt: new Date() }])
    findOneWithDecryptionMock.mockResolvedValue(scheduledMessage)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === MessageRecipient) {
        return [
          { recipientUserId: toUserId, recipientType: 'to', deletedAt: null },
          { recipientUserId: bccUserId, recipientType: 'bcc', deletedAt: null },
        ]
      }
      return []
    })
    const emFork = {
      fork: () => emFork,
      transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb({
        nativeUpdate: jest.fn(async () => 1),
      })),
    }
    const { container } = buildContainer(emFork)

    await command.execute({ tenantId, organizationId }, { container })

    const sentCall = emitMessagesEventMock.mock.calls.find(([eventId]) => eventId === 'messages.message.sent')
    expect(sentCall).toBeDefined()
    expect((sentCall![1] as { recipientUserIds: string[] }).recipientUserIds).toEqual([toUserId])
  })

  it('excludes BCC recipients when replying with replyAll: true', async () => {
    const command = mockRegisteredCommands.get('messages.messages.reply')!
    const original = {
      id: messageId,
      threadId: messageId,
      senderUserId,
      type: 'default',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      subject: 'Original',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      status: 'sent',
      isDraft: false,
      sentAt: new Date('2026-12-20T10:00:00Z'),
      tenantId,
      organizationId,
      deletedAt: null,
    } as Message
    const createdRecipients: Array<Record<string, unknown>> = []
    const emFork = {
      findOne: jest.fn(async () => ({ messageId, recipientUserId: toUserId, recipientType: 'to', deletedAt: null })),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === MessageRecipient) {
          return [
            { messageId, recipientUserId: toUserId, recipientType: 'to', deletedAt: null },
            { messageId, recipientUserId: ccUserId, recipientType: 'cc', deletedAt: null },
            { messageId, recipientUserId: bccUserId, recipientType: 'bcc', deletedAt: null },
          ]
        }
        return findTenantUsers(entity, where)
      }),
      transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb({
        create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
          if (entity === MessageRecipient) createdRecipients.push(data)
          return { id: '88888888-8888-4888-8888-888888888888', ...data }
        }),
        persist: jest.fn(() => ({ flush: jest.fn(async () => {}) })),
        flush: jest.fn(async () => {}),
      })),
    }
    findOneWithDecryptionMock.mockResolvedValue(original)
    const { container } = buildContainer(emFork)

    const result = await command.execute({
      messageId,
      body: 'Reply all body',
      replyAll: true,
      sendViaEmail: false,
      tenantId,
      organizationId,
      userId: toUserId,
    }, { container, auth: { sub: toUserId, tenantId } }) as { recipientUserIds: string[] }

    expect(result.recipientUserIds).toEqual(expect.arrayContaining([senderUserId, ccUserId]))
    expect(result.recipientUserIds).not.toContain(bccUserId)
    expect(createdRecipients.map((row) => row.recipientUserId)).not.toContain(bccUserId)
  })

  it('prefers non-BCC recipients when the original author replies without replyAll', async () => {
    const command = mockRegisteredCommands.get('messages.messages.reply')!
    const original = {
      id: messageId,
      threadId: messageId,
      senderUserId,
      type: 'default',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      subject: 'Original',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      status: 'sent',
      isDraft: false,
      sentAt: new Date('2026-12-20T10:00:00Z'),
      tenantId,
      organizationId,
      deletedAt: null,
    } as Message
    const emFork = {
      findOne: jest.fn(async () => null),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === MessageRecipient) {
          return [
            { messageId, recipientUserId: bccUserId, recipientType: 'bcc', deletedAt: null },
            { messageId, recipientUserId: toUserId, recipientType: 'to', deletedAt: null },
          ]
        }
        return findTenantUsers(entity, where)
      }),
      transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb({
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
          id: '88888888-8888-4888-8888-888888888888',
          ...data,
        })),
        persist: jest.fn(() => ({ flush: jest.fn(async () => {}) })),
        flush: jest.fn(async () => {}),
      })),
    }
    findOneWithDecryptionMock.mockResolvedValue(original)
    const { container } = buildContainer(emFork)

    const result = await command.execute({
      messageId,
      body: 'Follow-up from sender',
      replyAll: false,
      sendViaEmail: false,
      tenantId,
      organizationId,
      userId: senderUserId,
    }, { container, auth: { sub: senderUserId, tenantId } }) as { recipientUserIds: string[] }

    expect(result.recipientUserIds).toEqual([toUserId])
  })

  it('omits BCC recipients from messages.message.deleted global broadcast on sender delete and compose undo', async () => {
    const deleteCommand = mockRegisteredCommands.get('messages.messages.delete_for_actor')!
    const message = {
      id: messageId,
      tenantId,
      organizationId,
      senderUserId,
      isDraft: false,
      deletedAt: null,
    } as Message
    findOneWithDecryptionMock.mockResolvedValue(message)
    const emFork = {
      findOne: jest.fn(async () => null),
      find: jest.fn(async () => [
        { messageId, recipientUserId: toUserId, recipientType: 'to' },
        { messageId, recipientUserId: bccUserId, recipientType: 'bcc' },
      ]),
      flush: jest.fn(async () => {}),
    }
    const { container } = buildContainer(emFork)

    await deleteCommand.execute({
      messageId,
      tenantId,
      organizationId,
      userId: senderUserId,
    }, { container, auth: { sub: senderUserId, tenantId } })

    const deleteCall = emitMessagesEventMock.mock.calls.find(([eventId]) => eventId === 'messages.message.deleted')
    expect(deleteCall).toBeDefined()
    const deleteAudience = (deleteCall![1] as { recipientUserIds: string[] }).recipientUserIds
    expect(deleteAudience).toEqual(expect.arrayContaining([senderUserId, toUserId]))
    expect(deleteAudience).not.toContain(bccUserId)

    emitMessagesEventMock.mockClear()
    const composeCommand = mockRegisteredCommands.get('messages.messages.compose')!
    extractUndoPayloadMock.mockReturnValue({
      after: {
        message: { id: messageId, tenantId, organizationId, senderUserId, isDraft: false },
        recipients: [
          { recipientUserId: toUserId, recipientType: 'to' },
          { recipientUserId: bccUserId, recipientType: 'bcc' },
        ],
      },
    })
    emFork.findOne.mockResolvedValueOnce({ id: messageId, deletedAt: null })

    await composeCommand.undo!({ logEntry: {}, ctx: { container } })

    const undoDeleteCall = emitMessagesEventMock.mock.calls.find(([eventId]) => eventId === 'messages.message.deleted')
    expect(undoDeleteCall).toBeDefined()
    const undoAudience = (undoDeleteCall![1] as { recipientUserIds: string[] }).recipientUserIds
    expect(undoAudience).toEqual(expect.arrayContaining([senderUserId, toUserId]))
    expect(undoAudience).not.toContain(bccUserId)
  })
})
