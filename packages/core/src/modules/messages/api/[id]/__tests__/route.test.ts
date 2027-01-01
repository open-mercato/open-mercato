import { GET, PATCH, DELETE } from '@open-mercato/core/modules/messages/api/[id]/route'
import { Message, MessageExternalParticipant, MessageObject, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { LockMode } from '@mikro-orm/core'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import '@open-mercato/core/modules/messages/commands/messages'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { resolveChannelThreadAccessSafely } from '@open-mercato/core/modules/communication_channels/lib/channel-thread-access'
import { ChannelThreadMapping } from '@open-mercato/core/modules/communication_channels/data/entities'

const resolveMessageContextMock = jest.fn()
const hasOrganizationAccessMock = jest.fn(() => true)
const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const ensureChannelInboxRecipientMock = jest.fn(async (..._args: unknown[]) => null as unknown)

jest.mock('@open-mercato/core/modules/messages/lib/channelInboxRecipient', () => ({
  ensureChannelInboxRecipient: (...args: unknown[]) => ensureChannelInboxRecipientMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => ({
  // Only the request-context entry points are stubbed. `canUseChannelThreadFallback`
  // stays REAL so the RBAC gate is exercised against the fixture's container rather
  // than against a stub that could agree with a broken route.
  ...jest.requireActual('@open-mercato/core/modules/messages/lib/routeHelpers'),
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
  hasOrganizationAccess: (...args: unknown[]) => hasOrganizationAccessMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (key: string, fallback?: string) => key === 'messages.errors.accessDenied' ? 'Translated channel denial' : fallback ?? key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

describe('messages /api/messages/[id] GET', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns only actor-visible thread messages', async () => {
    const actorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const senderUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const secondSenderId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const thirdSenderId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const threadId = '11111111-1111-4111-8111-111111111111'

    const anchorMessage = {
      id: '22222222-2222-4222-8222-222222222222',
      threadId,
      senderUserId,
      organizationId,
      tenantId,
      deletedAt: null,
      isDraft: false,
      type: 'system',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      parentMessageId: null,
      subject: 'Anchor subject',
      body: 'Anchor body',
      bodyFormat: 'markdown',
      priority: 'normal',
      sentAt: new Date('2026-02-24T10:00:00.000Z'),
      actionData: null,
      actionTaken: null,
      actionTakenAt: null,
      actionTakenByUserId: null,
    }

    const threadMessages = [
      {
        id: anchorMessage.id,
        senderUserId,
        body: 'Thread one',
        bodyFormat: 'markdown',
        sentAt: new Date('2026-02-24T10:00:00.000Z'),
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        senderUserId: secondSenderId,
        body: 'Thread two (not visible to actor)',
        bodyFormat: 'markdown',
        sentAt: new Date('2026-02-24T10:01:00.000Z'),
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        senderUserId: thirdSenderId,
        body: 'Thread three',
        bodyFormat: 'markdown',
        sentAt: new Date('2026-02-24T10:02:00.000Z'),
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        senderUserId: actorUserId,
        body: 'Thread four by actor',
        bodyFormat: 'markdown',
        sentAt: new Date('2026-02-24T10:03:00.000Z'),
      },
    ]

    const encryptedAnchorMessage = {
      ...anchorMessage,
      subject: 'ciphertext-anchor-subject',
      body: 'ciphertext-anchor-body',
    }

    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === MessageRecipient && where.messageId === anchorMessage.id) {
          return {
            messageId: anchorMessage.id,
            recipientUserId: actorUserId,
            status: 'read',
            readAt: new Date('2026-02-24T10:05:00.000Z'),
            deletedAt: null,
          }
        }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === MessageObject) return []
        if (entity === Message && where.threadId === threadId) return threadMessages
        if (entity === MessageRecipient && where.messageId === anchorMessage.id) {
          return [{
            recipientUserId: actorUserId,
            recipientType: 'to',
            status: 'read',
            readAt: new Date('2026-02-24T10:05:00.000Z'),
            deletedAt: null,
          }]
        }
        if (entity === MessageRecipient && typeof where.recipientUserId === 'string') {
          return [
            { messageId: anchorMessage.id },
            { messageId: '44444444-4444-4444-8444-444444444444' },
          ]
        }
        return []
      }),
    }

    findWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return threadMessages
      if (entity !== User) return []
      return [
        { id: senderUserId, name: 'Sender User', email: 'sender@example.com' },
        { id: secondSenderId, name: 'Hidden Sender', email: 'hidden@example.com' },
        { id: thirdSenderId, name: 'Thread Sender', email: 'thread@example.com' },
        { id: actorUserId, name: 'Actor User', email: 'actor@example.com' },
      ]
    })

    findOneWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return encryptedAnchorMessage
      if (entity === User) {
        return {
          id: senderUserId,
          name: 'Sender User',
          email: 'sender@example.com',
        }
      }
      return null
    })

    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            return null
          },
        },
      },
      scope: {
        tenantId,
        organizationId,
        userId: actorUserId,
      },
    })

    const response = await GET(
      new Request(`http://localhost/api/messages/${anchorMessage.id}?skipMarkRead=1`),
      { params: { id: anchorMessage.id } },
    )

    expect(response.status).toBe(200)
    const payload = await response.json() as { thread?: Array<{ id?: string }> }
    const threadIds = (payload.thread ?? []).map((item) => item.id)

    expect(threadIds).toEqual([
      '22222222-2222-4222-8222-222222222222',
      '44444444-4444-4444-8444-444444444444',
      '55555555-5555-4555-8555-555555555555',
    ])
    expect(threadIds).not.toContain('33333333-3333-4333-8333-333333333333')

    const visibilityFindCall = em.find.mock.calls.find(([entity, where]: [unknown, Record<string, unknown>]) => (
      entity === MessageRecipient && typeof where.recipientUserId === 'string'
    ))
    expect(visibilityFindCall).toBeTruthy()
    expect(visibilityFindCall?.[1]).toEqual(expect.objectContaining({
      recipientUserId: actorUserId,
      deletedAt: null,
    }))
    expect(payload).toEqual(expect.objectContaining({
      canArchive: true,
      isArchived: false,
      subject: encryptedAnchorMessage.subject,
      body: encryptedAnchorMessage.body,
    }))
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em,
      Message,
      expect.objectContaining({
        id: anchorMessage.id,
        tenantId,
        deletedAt: null,
      }),
      undefined,
      { tenantId, organizationId },
    )
  })

  it('marks sender-only details as not archivable by the current actor', async () => {
    const actorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const messageId = '22222222-2222-4222-8222-222222222222'

    const message = {
      id: messageId,
      threadId: messageId,
      senderUserId: actorUserId,
      organizationId,
      tenantId,
      deletedAt: null,
      isDraft: false,
      type: 'system',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      parentMessageId: null,
      subject: 'Sender-only subject',
      body: 'Sender-only body',
      bodyFormat: 'markdown',
      priority: 'normal',
      sentAt: new Date('2026-02-24T10:00:00.000Z'),
      actionData: null,
      actionTaken: null,
      actionTakenAt: null,
      actionTakenByUserId: null,
    }

    const em = {
      findOne: jest.fn(async () => null),
      find: jest.fn(async (entity: unknown) => {
        if (entity === MessageObject) return []
        if (entity === MessageRecipient) return []
        return []
      }),
    }

    findWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return [message]
      if (entity === User) {
        return [{ id: actorUserId, name: 'Actor User', email: 'actor@example.com' }]
      }
      return []
    })

    findOneWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return message
      if (entity === User) {
        return { id: actorUserId, name: 'Actor User', email: 'actor@example.com' }
      }
      return null
    })

    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            return null
          },
        },
      },
      scope: {
        tenantId,
        organizationId,
        userId: actorUserId,
      },
    })

    const response = await GET(
      new Request(`http://localhost/api/messages/${messageId}?skipMarkRead=1`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(expect.objectContaining({
      canArchive: false,
      isArchived: false,
      senderUserId: actorUserId,
    }))
  })

  it.each([
    ['the author', true],
    ['a recipient who is not the author', false],
  ])('shows blind-copy recipients only to the author (viewer: %s)', async (_viewer, viewerIsAuthor) => {
    const authorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const recipientUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const actorUserId = viewerIsAuthor ? authorUserId : recipientUserId
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const messageId = '22222222-2222-4222-8222-222222222222'
    const message = {
      id: messageId,
      threadId: messageId,
      senderUserId: authorUserId,
      organizationId,
      tenantId,
      deletedAt: null,
      isDraft: false,
      type: 'default',
      visibility: 'public',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: 'to@example.com',
      externalName: null,
      parentMessageId: null,
      subject: 'Quote',
      body: 'Body',
      bodyFormat: 'markdown',
      priority: 'normal',
      sentAt: new Date('2026-02-24T10:00:00.000Z'),
      actionData: null,
      actionTaken: null,
      actionTakenAt: null,
      actionTakenByUserId: null,
    }
    const recipientRow = {
      messageId,
      recipientUserId,
      status: 'read',
      readAt: new Date('2026-02-24T10:05:00.000Z'),
      archivedAt: null,
      deletedAt: null,
    }
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => (
        entity === MessageRecipient && where.recipientUserId === actorUserId && !viewerIsAuthor ? recipientRow : null
      )),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => (
        entity === MessageRecipient && where.recipientUserId === actorUserId && !viewerIsAuthor ? [recipientRow] : []
      )),
    }
    findWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return [message]
      if (entity === User) return [{ id: authorUserId, name: 'Author', email: 'author@example.com' }]
      if (entity === MessageExternalParticipant) {
        return [
          { id: 'p-to', role: 'to', email: 'to@example.com', deliveryStatus: 'sent' },
          { id: 'p-cc', role: 'cc', email: 'cc@example.com', deliveryStatus: 'sent' },
          { id: 'p-bcc', role: 'bcc', email: 'hidden@example.com', deliveryStatus: 'sent' },
        ]
      }
      return []
    })
    findOneWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Message) return message
      if (entity === User) return { id: authorUserId, name: 'Author', email: 'author@example.com' }
      if (entity === MessageRecipient && where.recipientUserId === actorUserId && !viewerIsAuthor) return recipientRow
      return null
    })
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container: { resolve: (name: string) => (name === 'em' ? em : null) } },
      scope: { tenantId, organizationId, userId: actorUserId },
    })

    const response = await GET(
      new Request(`http://localhost/api/messages/${messageId}?skipMarkRead=1`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    const body = await response.json() as { externalParticipants: Array<{ email: string }> }
    const emails = body.externalParticipants.map((participant) => participant.email)
    expect(emails).toEqual(viewerIsAuthor
      ? ['to@example.com', 'cc@example.com', 'hidden@example.com']
      : ['to@example.com', 'cc@example.com'])
  })

  it.each([
    ['sender', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', '99999999-9999-4999-8999-999999999999']],
    ['to recipient', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc']],
    ['cc recipient', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc']],
    ['first bcc recipient', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd']],
  ])('returns internal BCC recipients only to the sender and that BCC recipient (viewer: %s)', async (_label, actorUserId, expectedUserIds) => {
    const authorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const toUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const ccUserId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const bccUserId1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const bccUserId2 = '99999999-9999-4999-8999-999999999999'
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const messageId = '22222222-2222-4222-8222-222222222222'
    const message = {
      id: messageId,
      threadId: messageId,
      senderUserId: authorUserId,
      organizationId,
      tenantId,
      deletedAt: null,
      isDraft: false,
      type: 'default',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      parentMessageId: null,
      subject: 'BCC visibility test',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      sentAt: new Date('2026-02-24T10:00:00.000Z'),
      actionData: null,
      actionTaken: null,
      actionTakenAt: null,
      actionTakenByUserId: null,
    }
    const allRecipientRows = [
      { messageId, recipientUserId: toUserId, recipientType: 'to', status: 'read', readAt: new Date('2026-02-24T10:05:00.000Z'), archivedAt: null, deletedAt: null },
      { messageId, recipientUserId: ccUserId, recipientType: 'cc', status: 'read', readAt: new Date('2026-02-24T10:05:00.000Z'), archivedAt: null, deletedAt: null },
      { messageId, recipientUserId: bccUserId1, recipientType: 'bcc', status: 'read', readAt: new Date('2026-02-24T10:05:00.000Z'), archivedAt: null, deletedAt: null },
      { messageId, recipientUserId: bccUserId2, recipientType: 'bcc', status: 'unread', readAt: null, archivedAt: null, deletedAt: null },
    ]
    const actorRow = allRecipientRows.find((row) => row.recipientUserId === actorUserId) ?? null
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => (
        entity === MessageRecipient && where.recipientUserId === actorUserId ? actorRow : null
      )),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity !== MessageRecipient) return []
        if (where.recipientUserId === actorUserId) return actorRow ? [actorRow] : []
        return allRecipientRows
      }),
    }
    findWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return [message]
      if (entity === User) return [{ id: authorUserId, name: 'Author', email: 'author@example.com' }]
      return []
    })
    findOneWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === Message) return message
      if (entity === User) return { id: authorUserId, name: 'Author', email: 'author@example.com' }
      if (entity === MessageRecipient && where.recipientUserId === actorUserId) return actorRow
      return null
    })
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container: { resolve: (name: string) => (name === 'em' ? em : null) } },
      scope: { tenantId, organizationId, userId: actorUserId },
    })

    const response = await GET(
      new Request(`http://localhost/api/messages/${messageId}?skipMarkRead=1`),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    const body = await response.json() as { recipients: Array<{ userId: string; type: string }> }
    expect(body.recipients.map((item) => item.userId)).toEqual(expectedUserIds)
  })

  async function getDetailWithRecipientStatus(status: 'archived' | 'unread' | 'read') {
    const actorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const threadId = '11111111-1111-4111-8111-111111111111'
    const anchorId = '22222222-2222-4222-8222-222222222222'

    const anchorMessage = {
      id: anchorId,
      threadId,
      senderUserId: actorUserId,
      organizationId,
      tenantId,
      deletedAt: null,
      isDraft: false,
      type: 'system',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      parentMessageId: null,
      subject: 'Subject',
      body: 'Body',
      bodyFormat: 'markdown',
      priority: 'normal',
      sentAt: new Date('2026-02-24T10:00:00.000Z'),
      actionData: null,
      actionTaken: null,
      actionTakenAt: null,
      actionTakenByUserId: null,
    }
    const threadMessages = [{
      id: anchorId,
      senderUserId: actorUserId,
      body: 'Body',
      bodyFormat: 'markdown',
      sentAt: anchorMessage.sentAt,
    }]

    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === MessageRecipient && where.messageId === anchorId) {
          return {
            messageId: anchorId,
            recipientUserId: actorUserId,
            status,
            readAt: status === 'read' ? new Date('2026-02-24T10:05:00.000Z') : null,
            archivedAt: status === 'archived' ? new Date('2026-02-24T10:05:00.000Z') : null,
            deletedAt: null,
          }
        }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === MessageObject) return []
        if (entity === MessageRecipient && typeof where.recipientUserId === 'string') {
          return [{ messageId: anchorId, status }]
        }
        return []
      }),
    }

    findWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return threadMessages
      if (entity === User) return [{ id: actorUserId, name: 'Actor User', email: 'actor@example.com' }]
      return []
    })
    findOneWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return anchorMessage
      if (entity === User) return { id: actorUserId, name: 'Actor User', email: 'actor@example.com' }
      return null
    })
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container: { resolve: (name: string) => (name === 'em' ? em : null) } },
      scope: { tenantId, organizationId, userId: actorUserId },
    })

    const response = await GET(
      new Request(`http://localhost/api/messages/${anchorId}?skipMarkRead=1`),
      { params: { id: anchorId } },
    )
    expect(response.status).toBe(200)
    return response.json() as Promise<{ conversationArchived?: boolean; conversationAllUnread?: boolean }>
  }

  it('reports conversationArchived when every actor recipient row is archived', async () => {
    const payload = await getDetailWithRecipientStatus('archived')
    expect(payload.conversationArchived).toBe(true)
    expect(payload.conversationAllUnread).toBe(false)
  })

  it('reports conversationAllUnread when every actor recipient row is unread', async () => {
    const payload = await getDetailWithRecipientStatus('unread')
    expect(payload.conversationAllUnread).toBe(true)
    expect(payload.conversationArchived).toBe(false)
  })

  it('reports neither flag when the conversation is read', async () => {
    const payload = await getDetailWithRecipientStatus('read')
    expect(payload.conversationArchived).toBe(false)
    expect(payload.conversationAllUnread).toBe(false)
  })

  it('carries the external identity on thread entries so collapsed rows can label ingested email', async () => {
    // Inbound channel messages are authored by the communication_channels
    // system user, so a thread entry without externalName/externalEmail leaves
    // the collapsed conversation row nothing to print but the sentinel uuid.
    const actorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const systemUserId = '00000000-0000-0000-0000-000000000000'
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const threadId = '11111111-1111-4111-8111-111111111111'
    const anchorId = '22222222-2222-4222-8222-222222222222'

    const anchorMessage = {
      id: anchorId,
      threadId,
      senderUserId: systemUserId,
      organizationId,
      tenantId,
      deletedAt: null,
      isDraft: false,
      type: 'channel.email',
      visibility: 'public',
      sourceEntityType: 'communication_channels.external_conversation',
      sourceEntityId: null,
      externalEmail: 'jan@example.com',
      externalName: 'Jan Kowalski',
      parentMessageId: null,
      subject: 'Re: order 1234',
      body: 'newest reply',
      bodyFormat: 'text',
      priority: 'normal',
      sentAt: new Date('2026-08-13T10:00:00.000Z'),
      actionData: null,
      actionTaken: null,
      actionTakenAt: null,
      actionTakenByUserId: null,
    }

    const threadMessages = [
      {
        id: anchorId,
        senderUserId: systemUserId,
        externalName: 'Jan Kowalski',
        externalEmail: 'jan@example.com',
        sourceEntityType: 'communication_channels.external_conversation',
        body: 'newest reply',
        bodyFormat: 'text',
        sentAt: new Date('2026-08-13T10:00:00.000Z'),
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        senderUserId: systemUserId,
        externalName: 'Jan Kowalski',
        externalEmail: 'jan@example.com',
        sourceEntityType: 'communication_channels.external_conversation',
        body: 'first message',
        bodyFormat: 'text',
        sentAt: new Date('2026-08-13T09:00:00.000Z'),
      },
    ]

    const actorRecipientRow = {
      messageId: anchorId,
      recipientUserId: actorUserId,
      recipientType: 'to',
      status: 'read',
      readAt: new Date('2026-08-13T10:05:00.000Z'),
      deletedAt: null,
    }

    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => (
        entity === MessageRecipient && where.messageId === anchorId ? actorRecipientRow : null
      )),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === MessageObject) return []
        if (entity === Message && where.threadId === threadId) return threadMessages
        if (entity === MessageRecipient && where.messageId === anchorId) return [actorRecipientRow]
        if (entity === MessageRecipient && typeof where.recipientUserId === 'string') {
          return threadMessages.map((item) => ({ messageId: item.id }))
        }
        return []
      }),
    }

    findWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => {
      if (entity === Message) return threadMessages
      // The sentinel user has no directory row, which is exactly why
      // senderName / senderEmail come back null for ingested mail.
      return []
    })
    findOneWithDecryptionMock.mockImplementation(async (_entityManager: unknown, entity: unknown) => (
      entity === Message ? anchorMessage : null
    ))

    resolveMessageContextMock.mockResolvedValue({
      ctx: { container: { resolve: (name: string) => (name === 'em' ? em : null) } },
      scope: { tenantId, organizationId, userId: actorUserId },
    })

    const response = await GET(
      new Request(`http://localhost/api/messages/${anchorId}?skipMarkRead=1`),
      { params: { id: anchorId } },
    )

    expect(response.status).toBe(200)
    const payload = await response.json() as {
      thread?: Array<{
        id?: string
        senderName?: string | null
        externalName?: string | null
        externalEmail?: string | null
        sourceEntityType?: string | null
      }>
    }

    expect(payload.thread ?? []).toHaveLength(2)
    for (const item of payload.thread ?? []) {
      expect(item.senderName).toBeNull()
      expect(item.externalName).toBe('Jan Kowalski')
      expect(item.externalEmail).toBe('jan@example.com')
      // The label chain needs this discriminator to know the external identity
      // is the author here rather than the recipient — without it a thread
      // assigned to an agent would print the agent as the customer's name.
      expect(item.sourceEntityType).toBe('communication_channels.external_conversation')
    }
  })
})

describe('messages /api/messages/[id] PATCH', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns a validation error before executing a malformed draft update', async () => {
    const resolve = jest.fn()
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container: { resolve }, auth: null },
      scope: { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
    })
    const request = new Request('https://example.test/api/messages/draft', {
      method: 'PATCH',
      body: JSON.stringify({
        subject: 'Updated subject',
        actionData: { actions: [{ id: 'open', label: 'Open', href: false }] },
      }),
    })

    const response = await PATCH(request, { params: { id: 'draft' } })

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      error: 'Invalid message payload',
      details: [expect.objectContaining({ path: ['actionData', 'actions', 0, 'href'] })],
    })
    expect(resolve).not.toHaveBeenCalledWith('commandBus')
  })

  it('rejects invalid JSON without executing a draft update', async () => {
    const resolve = jest.fn()
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container: { resolve }, auth: null },
      scope: { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
    })
    const response = await PATCH(new Request('https://example.test/api/messages/draft', {
      method: 'PATCH',
      body: '{',
    }), { params: { id: 'draft' } })

    expect(response.status).toBe(400)
    expect(resolve).not.toHaveBeenCalledWith('commandBus')
  })

  it('accepts a draft update with an empty body and forwards it to the command bus', async () => {
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const messageId = '22222222-2222-4222-8222-222222222222'

    const draftMessage = {
      id: messageId,
      tenantId,
      organizationId,
      senderUserId: userId,
      isDraft: true,
      deletedAt: null,
    }

    const em = {
      fork: jest.fn().mockReturnThis(),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === User) {
          const ids = (where?.id as { $in?: string[] } | undefined)?.$in ?? []
          return ids.map((id) => ({ id, tenantId: draftMessage.tenantId }))
        }
        return []
      }),
      findOne: jest.fn().mockResolvedValue(draftMessage),
    }
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { ok: true, id: messageId }, logEntry: null }),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        return null
      },
    }

    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: null },
      scope: { tenantId, organizationId, userId },
    })

    const request = new Request('https://example.test/api/messages/22222222-2222-4222-8222-222222222222', {
      method: 'PATCH',
      body: JSON.stringify({
        subject: 'Updated draft subject',
        body: '',
        recipients: [{ userId: '11111111-1111-4111-8111-111111111111', type: 'to' }],
      }),
    })

    const response = await PATCH(request, { params: { id: messageId } })

    expect(response.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
    const [commandId, args] = commandBus.execute.mock.calls[0]
    expect(commandId).toBe('messages.messages.update_draft')
    expect(args.input).toEqual(expect.objectContaining({
      messageId,
      subject: 'Updated draft subject',
      body: '',
      tenantId,
      organizationId,
      userId,
    }))
  })

  describe('sending a saved draft through a connected mailbox', () => {
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const messageId = '22222222-2222-4222-8222-222222222222'
    const channelId = '33333333-3333-4333-8333-333333333333'

    function setup(options: {
      storedChannelId?: string | null
      validation?: { ok: true; supportsAttachments?: boolean } | { ok: false; status: number; error: string }
      storedAttachmentIds?: string[]
      emailGranted?: boolean
      threadAccess?: boolean
    }) {
      const draftMessage = {
        id: messageId,
        tenantId,
        organizationId,
        senderUserId: userId,
        isDraft: true,
        visibility: 'public',
        externalEmail: 'client@example.com',
        senderChannelId: options.storedChannelId ?? null,
        deletedAt: null,
      }
      const em = {
        fork: jest.fn().mockReturnThis(),
        findOne: jest.fn().mockResolvedValue(draftMessage),
        find: jest.fn().mockResolvedValue((options.storedAttachmentIds ?? []).map((id) => ({ id }))),
      }
      const commandBus = {
        execute: jest.fn().mockResolvedValue({ result: { ok: true, id: messageId }, logEntry: null }),
      }
      const validateSenderChannel = jest.fn(async () => options.validation ?? { ok: true })
      const container = {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'commandBus') return commandBus
          if (name === 'communicationChannelsValidateSenderChannel') return validateSenderChannel
          if (name === 'rbacService') return { userHasAllFeatures: async () => options.emailGranted ?? true }
          if (name === 'communicationChannelsResolveChannelThreadAccess' && options.threadAccess === false) return async () => ({ canAccess: false })
          return null
        },
      }
      resolveMessageContextMock.mockResolvedValue({
        ctx: { container, auth: null },
        scope: { tenantId, organizationId, userId },
      })
      return { commandBus, validateSenderChannel }
    }

    function sendDraft(extra: Record<string, unknown> = {}) {
      return PATCH(new Request(`https://example.test/api/messages/${messageId}`, {
        method: 'PATCH',
        body: JSON.stringify({ subject: 'Send from my mailbox', body: 'Hello', isDraft: false, ...extra }),
      }), { params: { id: messageId } })
    }

    it('checks the chosen mailbox and hands the send to the command', async () => {
      const { commandBus, validateSenderChannel } = setup({})

      const response = await sendDraft({ senderChannelId: channelId })

      expect(response.status).toBe(200)
      expect(validateSenderChannel).toHaveBeenCalledWith(expect.anything(), { userId, tenantId, organizationId }, channelId)
      expect(commandBus.execute.mock.calls[0][1].input).toEqual(expect.objectContaining({ senderChannelId: channelId, isDraft: false }))
    })

    it('uses the mailbox stored on the draft when the request omits it', async () => {
      const { validateSenderChannel } = setup({ storedChannelId: channelId })

      const response = await sendDraft()

      expect(response.status).toBe(200)
      expect(validateSenderChannel).toHaveBeenCalledWith(expect.anything(), expect.anything(), channelId)
    })

    it('bypasses the stored mailbox and forwards an explicit platform sender selection', async () => {
      const { commandBus, validateSenderChannel } = setup({ storedChannelId: channelId })

      const response = await sendDraft({ senderChannelId: null })

      expect(response.status).toBe(200)
      expect(validateSenderChannel).not.toHaveBeenCalled()
      expect(commandBus.execute.mock.calls[0][1].input).toMatchObject({ senderChannelId: null, isDraft: false })
    })

    it('discards the saved mailbox when sending to internal recipients', async () => {
      const { commandBus, validateSenderChannel } = setup({ storedChannelId: channelId })
      const response = await sendDraft({
        visibility: 'internal', sendViaEmail: true, externalEmails: [], recipients: [{ userId, type: 'to' }],
      })
      expect(response.status).toBe(200)
      expect(validateSenderChannel).not.toHaveBeenCalled()
      expect(commandBus.execute).toHaveBeenCalledTimes(1)
    })

    it('refuses a mailbox that cannot deliver as a field error on the sender control', async () => {
      const { commandBus } = setup({ validation: { ok: false, status: 422, error: 'Channel requires re-authentication' } })

      const response = await sendDraft({ senderChannelId: channelId })

      expect(response.status).toBe(422)
      const body = await response.json()
      expect(body.fieldErrors?.senderChannelId).toBe('Channel requires re-authentication')
      expect(commandBus.execute).not.toHaveBeenCalled()
    })

    it('refuses a draft whose stored attachments the mailbox cannot send', async () => {
      const { commandBus } = setup({
        validation: { ok: true, supportsAttachments: false },
        storedAttachmentIds: ['44444444-4444-4444-8444-444444444444'],
      })

      const response = await sendDraft({ senderChannelId: channelId })

      expect(response.status).toBe(422)
      const body = await response.json()
      expect(body.fieldErrors?.senderChannelId).toBe('The selected mailbox cannot send attachments. Remove the attachments or choose another sender.')
      expect(commandBus.execute).not.toHaveBeenCalled()
    })

    it('sends a draft with stored attachments through a mailbox that can carry them', async () => {
      const { commandBus } = setup({
        validation: { ok: true, supportsAttachments: true },
        storedAttachmentIds: ['44444444-4444-4444-8444-444444444444'],
      })

      const response = await sendDraft({ senderChannelId: channelId })

      expect(response.status).toBe(200)
      expect(commandBus.execute).toHaveBeenCalledWith('messages.messages.update_draft', expect.anything())
    })

    it.each([
      { emailGranted: false, threadAccess: true },
      { emailGranted: true, threadAccess: false },
    ])('refuses a mailbox send without both grants ($emailGranted, $threadAccess)', async ({ emailGranted, threadAccess }) => {
      const { commandBus } = setup({ emailGranted, threadAccess })

      const response = await sendDraft({ senderChannelId: channelId })

      expect(response.status).toBe(403)
      expect(commandBus.execute).not.toHaveBeenCalled()
    })
  })
})

// #6432 review: a draft is filed on its parent's thread and skips the compose
// route's channel gate, so a `messages.compose`-only caller could save a draft
// onto a shared channel thread and then send it publicly through PATCH.
describe('messages /api/messages/[id] PATCH send on a channel thread (#6432)', () => {
  const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const messageId = '22222222-2222-4222-8222-222222222222'
  const channelThreadId = '33333333-3333-4333-8333-333333333333'

  function setup(options: {
    hasView: boolean
    channelThread: boolean
    visibility?: 'public' | 'internal' | null
    commandVisibility?: 'public' | 'internal'
    lockedVisibility?: 'public' | 'internal'
    emailGrant?: string | null
    lookupFails?: boolean
  }) {
    const draftMessage = {
      id: messageId,
      threadId: channelThreadId,
      tenantId,
      organizationId,
      senderUserId: userId,
      isDraft: true,
      status: 'draft',
      visibility: options.visibility === undefined ? 'internal' : options.visibility,
      subject: 'Draft',
      body: 'Draft content',
      updatedAt: new Date('2026-11-21T10:00:00Z'),
      deletedAt: null,
    }
    const commandDraft = { ...draftMessage, visibility: options.commandVisibility ?? draftMessage.visibility }
    const lockedDraft = { ...commandDraft, visibility: options.lockedVisibility ?? commandDraft.visibility }
    const em = {
      fork: jest.fn().mockReturnThis(),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === User) {
          const ids = (where?.id as { $in?: string[] } | undefined)?.$in ?? []
          return ids.map((id) => ({ id, tenantId: draftMessage.tenantId }))
        }
        return []
      }),
      findOne: jest.fn().mockResolvedValue(draftMessage),
      begin: jest.fn(async () => undefined),
      flush: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      nativeDelete: jest.fn(async () => undefined),
      create: jest.fn((_entity: unknown, row: unknown) => row),
      persist: jest.fn(),
    }
    findOneWithDecryptionMock.mockImplementation(async (
      _manager: unknown, entity: unknown, _filter: unknown, queryOptions?: { lockMode?: LockMode },
    ) => {
      if (entity === Message) return queryOptions?.lockMode === LockMode.PESSIMISTIC_WRITE ? lockedDraft : commandDraft
      return null
    })
    findWithDecryptionMock.mockImplementation(async (_manager: unknown, entity: unknown) => {
      if (entity === ChannelThreadMapping && options.lookupFails) throw new Error('connection terminated')
      return []
    })
    const commandBus = {
      execute: jest.fn(async (id: string, args: { input: unknown; ctx: CommandRuntimeContext }) => {
        const command = commandRegistry.get(id)
        if (!command) throw new Error('[internal] Draft command was not registered')
        return { result: await command.execute(args.input, args.ctx), logEntry: null }
      }),
    }
    const emailGrant = options.emailGrant === undefined ? 'messages.email' : options.emailGrant
    const grantedFeatures = ['messages.compose', ...(emailGrant ? [emailGrant] : []), ...(options.hasView ? ['messages.view'] : [])]
    const rbacService = {
      userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) => authorizeFeatures(required, { grantedFeatures })),
    }
    const resolveChannelThreadAccess = jest.fn(async () => (options.channelThread
      ? {
        messageThreadId: channelThreadId,
        externalConversationId: '44444444-4444-4444-8444-444444444444',
        channelId: '55555555-5555-4555-8555-555555555555',
        channelType: 'discord',
        canAccess: true,
      }
      : null))
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        if (name === 'rbacService') return rbacService
        if (name === 'communicationChannelsResolveChannelThreadAccess') {
          return options.lookupFails ? resolveChannelThreadAccessSafely : resolveChannelThreadAccess
        }
        return null
      },
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: null },
      scope: { tenantId, organizationId, userId },
    })
    return { commandBus, em, lockedDraft, rbacService, resolveChannelThreadAccess }
  }

  function sendRequest(body: Record<string, unknown>) {
    return new Request(`https://example.test/api/messages/${messageId}`, {
      method: 'PATCH',
      body: JSON.stringify({ subject: 'Re: order', body: 'Sending now', isDraft: false, ...body }),
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
  })

  it('refuses a public send onto a shared channel thread without messages.view', async () => {
    const { em, rbacService } = setup({ hasView: false, channelThread: true })

    const response = await PATCH(sendRequest({ visibility: 'public' }), { params: { id: messageId } })

    expect(response.status).toBe(403)
    expect(em.flush).not.toHaveBeenCalled()
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(userId, ['messages.view'], {
      tenantId,
      organizationId,
    })
  })

  it('refuses a draft stored public when it is sent without messages.view', async () => {
    const { em } = setup({ hasView: false, channelThread: true, visibility: 'public' })

    const response = await PATCH(sendRequest({}), { params: { id: messageId } })

    expect(response.status).toBe(403)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('sends publicly for a caller who may read the channel thread', async () => {
    const { commandBus } = setup({ hasView: true, channelThread: true })

    const response = await PATCH(sendRequest({ visibility: 'public' }), { params: { id: messageId } })

    expect(response.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('leaves an internal send and a public send on an internal thread alone', async () => {
    const internal = setup({ hasView: false, channelThread: true })
    const internalResponse = await PATCH(
      sendRequest({ recipients: [{ userId: '11111111-1111-4111-8111-111111111111', type: 'to' }] }),
      { params: { id: messageId } },
    )
    expect(internalResponse.status).toBe(200)
    expect(internal.resolveChannelThreadAccess).not.toHaveBeenCalled()

    setup({ hasView: false, channelThread: false })
    const publicResponse = await PATCH(sendRequest({ visibility: 'public' }), { params: { id: messageId } })
    expect(publicResponse.status).toBe(200)
  })

  it.each([
    ['internal', { visibility: 'public' }],
    ['public', {}],
    ['public', { visibility: null }],
  ] as const)('requires messages.email for a public send from a %s draft', async (visibility, body) => {
    const { em, lockedDraft, rbacService } = setup({ hasView: true, channelThread: false, visibility, emailGrant: null })

    const response = await PATCH(sendRequest(body), { params: { id: messageId } })

    expect(response.status).toBe(403)
    expect(lockedDraft.isDraft).toBe(true)
    expect(em.flush).not.toHaveBeenCalled()
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(userId, ['messages.email'], { tenantId, organizationId })
  })

  it('authorizes the draft state read by the command after the route read', async () => {
    const { em, lockedDraft } = setup({
      hasView: true,
      channelThread: false,
      visibility: 'internal',
      commandVisibility: 'public',
      emailGrant: null,
    })

    const response = await PATCH(sendRequest({}), { params: { id: messageId } })

    expect(response.status).toBe(403)
    expect(lockedDraft.isDraft).toBe(true)
    expect(em.begin).not.toHaveBeenCalled()
  })

  it('rejects a delivery state that changed before acquiring the write lock', async () => {
    const { em, lockedDraft } = setup({
      hasView: true,
      channelThread: false,
      visibility: 'internal',
      lockedVisibility: 'public',
      emailGrant: null,
    })
    findWithDecryptionMock.mockResolvedValueOnce([{ recipientUserId: userId }])

    const response = await PATCH(sendRequest({}), { params: { id: messageId } })

    expect(response.status).toBe(409)
    expect(lockedDraft.isDraft).toBe(true)
    expect(em.flush).not.toHaveBeenCalled()
    expect(findOneWithDecryptionMock).toHaveBeenLastCalledWith(
      em,
      Message,
      { id: messageId, tenantId, organizationId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId, organizationId },
    )
    expect(em.begin.mock.invocationCallOrder[0]).toBeLessThan(findOneWithDecryptionMock.mock.invocationCallOrder[1])
  })

  it.each(['messages.email', 'messages.*', '*'])('honors %s for a public send', async (emailGrant) => {
    const { lockedDraft } = setup({ hasView: true, channelThread: false, visibility: 'public', emailGrant })

    const response = await PATCH(sendRequest({}), { params: { id: messageId } })

    expect(response.status).toBe(200)
    expect(lockedDraft.isDraft).toBe(false)
  })

  it('denies a public send when the hub lookup fails', async () => {
    const { em, lockedDraft } = setup({ hasView: true, channelThread: true, visibility: 'public', lookupFails: true })

    const response = await PATCH(sendRequest({}), { params: { id: messageId } })

    expect(response.status).toBe(403)
    expect(lockedDraft.isDraft).toBe(true)
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('messages /api/messages/[id] DELETE authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    hasOrganizationAccessMock.mockReturnValue(true)
  })

  it('rejects a same-organization non-participant before command dispatch', async () => {
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const actorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const senderUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const messageId = '22222222-2222-4222-8222-222222222222'
    const message = {
      id: messageId,
      tenantId,
      organizationId,
      senderUserId,
      deletedAt: null,
      updatedAt: new Date('2026-02-24T10:00:00.000Z'),
    }
    const em = {
      fork: jest.fn().mockReturnThis(),
      findOne: jest.fn(async (entity: unknown) => (entity === Message ? message : null)),
    }
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { ok: true }, logEntry: null }),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        return null
      },
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: null },
      scope: { tenantId, organizationId, userId: actorUserId },
    })

    const response = await DELETE(
      new Request(`https://example.test/api/messages/${messageId}`, { method: 'DELETE' }),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Access denied' })
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em,
      MessageRecipient,
      {
        messageId,
        recipientUserId: actorUserId,
        deletedAt: null,
      },
      undefined,
      { tenantId, organizationId },
    )
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('lets the sender delete without looking up a recipient row', async () => {
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const actorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const messageId = '22222222-2222-4222-8222-222222222222'
    const message = {
      id: messageId,
      tenantId,
      organizationId,
      senderUserId: actorUserId,
      deletedAt: null,
      updatedAt: new Date('2026-02-24T10:00:00.000Z'),
    }
    const em = {
      fork: jest.fn().mockReturnThis(),
      findOne: jest.fn(async (entity: unknown) => (entity === Message ? message : null)),
    }
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { ok: true }, logEntry: null }),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        return null
      },
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: null },
      scope: { tenantId, organizationId, userId: actorUserId },
    })

    const response = await DELETE(
      new Request(`https://example.test/api/messages/${messageId}`, { method: 'DELETE' }),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
    // The sender never needs the recipient row, so the decryption-aware lookup is skipped.
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('lets an active recipient delete the message', async () => {
    const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const actorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const senderUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const messageId = '22222222-2222-4222-8222-222222222222'
    const message = {
      id: messageId,
      tenantId,
      organizationId,
      senderUserId,
      deletedAt: null,
      updatedAt: new Date('2026-02-24T10:00:00.000Z'),
    }
    const em = {
      fork: jest.fn().mockReturnThis(),
      findOne: jest.fn(async (entity: unknown) => (entity === Message ? message : null)),
    }
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { ok: true }, logEntry: null }),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        return null
      },
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: null },
      scope: { tenantId, organizationId, userId: actorUserId },
    })
    findOneWithDecryptionMock.mockResolvedValue({
      id: '33333333-3333-4333-8333-333333333333',
      messageId,
      recipientUserId: actorUserId,
      deletedAt: null,
    })

    const response = await DELETE(
      new Request(`https://example.test/api/messages/${messageId}`, { method: 'DELETE' }),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })
})

describe('messages /api/messages/[id] DELETE on a channel-inbox message (#6106)', () => {
  const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const actorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const systemUserId = '00000000-0000-0000-0000-000000000000'
  const messageId = '22222222-2222-4222-8222-222222222222'

  function setup() {
    const em = {
      fork: jest.fn().mockReturnThis(),
      findOne: jest.fn(async (entity: unknown) => (entity === Message
        ? { id: messageId, tenantId, organizationId, senderUserId: systemUserId, deletedAt: null, updatedAt: new Date('2026-02-24T10:00:00.000Z') }
        : null)),
    }
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true }, logEntry: null }) }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        return null
      },
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: null },
      scope: { tenantId, organizationId, userId: actorUserId },
    })
    return { em, commandBus, container }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    hasOrganizationAccessMock.mockReturnValue(true)
    findOneWithDecryptionMock.mockResolvedValue(null)
    ensureChannelInboxRecipientMock.mockResolvedValue(null)
  })

  it('saves channel state on first delete, so the action no longer answers 403', async () => {
    const { em, commandBus, container } = setup()
    ensureChannelInboxRecipientMock.mockResolvedValueOnce({ id: 'recipient-1', messageId, recipientUserId: actorUserId })

    const response = await DELETE(
      new Request(`https://example.test/api/messages/${messageId}`, { method: 'DELETE' }),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    expect(ensureChannelInboxRecipientMock).toHaveBeenCalledWith(
      container,
      em,
      { tenantId, organizationId, userId: actorUserId },
      messageId,
    )
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('still answers 403 when the message is not a channel-inbox message for the caller', async () => {
    const { commandBus } = setup()

    const response = await DELETE(
      new Request(`https://example.test/api/messages/${messageId}`, { method: 'DELETE' }),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(403)
    expect(ensureChannelInboxRecipientMock).toHaveBeenCalledTimes(1)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('does not materialise a row for the sender', async () => {
    const { em, commandBus } = setup()
    em.findOne.mockImplementation(async (entity: unknown) => (entity === Message
      ? { id: messageId, tenantId, organizationId, senderUserId: actorUserId, deletedAt: null, updatedAt: new Date('2026-02-24T10:00:00.000Z') }
      : null))

    const response = await DELETE(
      new Request(`https://example.test/api/messages/${messageId}`, { method: 'DELETE' }),
      { params: { id: messageId } },
    )

    expect(response.status).toBe(200)
    expect(ensureChannelInboxRecipientMock).not.toHaveBeenCalled()
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })
})

describe('messages /api/messages/[id] optimistic locking', () => {
  const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const messageId = '22222222-2222-4222-8222-222222222222'
  const currentUpdatedAt = new Date('2026-02-24T10:00:00.000Z')

  function setupDraft(overrides: Record<string, unknown> = {}) {
    const draftMessage = {
      id: messageId,
      tenantId,
      organizationId,
      senderUserId: userId,
      isDraft: true,
      deletedAt: null,
      updatedAt: currentUpdatedAt,
      ...overrides,
    }
    const em = {
      fork: jest.fn().mockReturnThis(),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === User) {
          const ids = (where?.id as { $in?: string[] } | undefined)?.$in ?? []
          return ids.map((id) => ({ id, tenantId: draftMessage.tenantId }))
        }
        return []
      }),
      findOne: jest.fn().mockResolvedValue(draftMessage),
    }
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { ok: true, id: messageId }, logEntry: null }),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        return null
      },
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: null },
      scope: { tenantId, organizationId, userId },
    })
    return { commandBus }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    hasOrganizationAccessMock.mockReturnValue(true)
  })

  it('rejects a stale draft PATCH with a structured 409 and leaves the message untouched', async () => {
    const { commandBus } = setupDraft()
    const request = new Request(`https://example.test/api/messages/${messageId}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-02-24T09:00:00.000Z',
      },
      body: JSON.stringify({ subject: 'Stale edit', body: 'Stale body' }),
    })

    const response = await PATCH(request, { params: { id: messageId } })

    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body).toEqual(expect.objectContaining({
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: currentUpdatedAt.toISOString(),
      expectedUpdatedAt: '2026-02-24T09:00:00.000Z',
    }))
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('allows a draft PATCH whose expected version matches the current one', async () => {
    const { commandBus } = setupDraft()
    const request = new Request(`https://example.test/api/messages/${messageId}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: currentUpdatedAt.toISOString(),
      },
      body: JSON.stringify({ subject: 'Fresh edit', body: 'Fresh body' }),
    })

    const response = await PATCH(request, { params: { id: messageId } })

    expect(response.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('rejects a stale draft DELETE with a structured 409', async () => {
    const { commandBus } = setupDraft()
    const request = new Request(`https://example.test/api/messages/${messageId}`, {
      method: 'DELETE',
      headers: {
        [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-02-24T09:00:00.000Z',
      },
    })

    const response = await DELETE(request, { params: { id: messageId } })

    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body).toEqual(expect.objectContaining({ code: 'optimistic_lock_conflict' }))
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

/**
 * #5535 — an inbound channel message is authored by the channel system user and,
 * on an unassigned conversation, has no recipient rows, so the participant test
 * above denied every operator: the detail page the reply button lives on could
 * not even be opened. For a thread the channels hub owns, the hub's own access
 * rule applies instead.
 */
describe('messages /api/messages/[id] GET on a channel-linked thread (#5535)', () => {
  const operatorUserId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const systemUserId = '00000000-0000-0000-0000-000000000000'
  const otherOperatorId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const threadId = '11111111-1111-4111-8111-111111111111'
  const anchorId = '22222222-2222-4222-8222-222222222222'

  const inboundMessage = {
    id: anchorId,
    threadId,
    senderUserId: systemUserId,
    organizationId,
    tenantId,
    deletedAt: null,
    isDraft: false,
    type: 'channel.discord',
    visibility: 'public',
    sourceEntityType: 'communication_channels.external_conversation',
    sourceEntityId: '77777777-7777-4777-8777-777777777777',
    externalEmail: null,
    externalName: 'discord-user',
    parentMessageId: null,
    subject: 'Incoming from Discord',
    body: 'is anyone there?',
    bodyFormat: 'text',
    priority: 'normal',
    sentAt: new Date('2026-08-23T10:00:00.000Z'),
    actionData: null,
    actionTaken: null,
    actionTakenAt: null,
    actionTakenByUserId: null,
  }

  // Both entries carry `visibility: 'public'` because that is what the real rows
  // carry: `ingest-inbound-message.ts` stamps the inbound message `'public'`, and
  // `replyMessageCommand` / `forwardMessageCommand` copy the original's value
  // onto the operator's answer.
  const threadMessages = [
    {
      id: anchorId,
      senderUserId: systemUserId,
      externalName: 'discord-user',
      sourceEntityType: 'communication_channels.external_conversation',
      visibility: 'public',
      body: 'is anyone there?',
      bodyFormat: 'text',
      sentAt: new Date('2026-08-23T10:00:00.000Z'),
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      senderUserId: otherOperatorId,
      sourceEntityType: 'communication_channels.external_conversation',
      visibility: 'public',
      body: 'answered by a colleague',
      bodyFormat: 'text',
      sentAt: new Date('2026-08-23T10:05:00.000Z'),
    },
  ]

  function setupHarness(
    channelThreadAccess: unknown,
    options: {
      registered?: boolean
      features?: string[]
      thread?: unknown[]
      anchor?: unknown
      /** `false` drops `rbacService` from the container entirely. */
      rbac?: boolean
      commandBus?: { execute: jest.Mock }
    } = {},
  ) {
    const thread = options.thread ?? threadMessages
    const anchor = options.anchor ?? inboundMessage
    const em = {
      findOne: jest.fn(async () => null),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message && where.threadId === threadId) return thread
        return []
      }),
    }

    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) return thread
      if (entity === User) return []
      return []
    })
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => (
      entity === Message ? anchor : null
    ))

    const resolveChannelThreadAccess = jest.fn(async () => channelThreadAccess)
    // The session JWT carries no `features` claim, so the route resolves the
    // caller's grants through RBAC — the fixture mirrors that, wildcard matching
    // included, rather than handing the route a features array it never sees.
    const grantedFeatures = options.features ?? ['messages.view']
    const rbacService = {
      userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) => (
        authorizeFeatures(required, { grantedFeatures })
      )),
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        auth: { sub: operatorUserId },
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            if (name === 'rbacService') return options.rbac === false ? null : rbacService
            if (name === 'commandBus') return options.commandBus ?? null
            if (name === 'communicationChannelsResolveChannelThreadAccess') {
              return options.registered === false ? null : resolveChannelThreadAccess
            }
            return null
          },
        },
      },
      scope: { tenantId, organizationId, userId: operatorUserId },
    })
    return { resolveChannelThreadAccess, rbacService }
  }

  const grantedThread = {
    messageThreadId: threadId,
    externalConversationId: '77777777-7777-4777-8777-777777777777',
    channelId: '88888888-8888-4888-8888-888888888888',
    channelType: 'discord',
    canAccess: true,
  }

  beforeEach(() => jest.clearAllMocks())

  function getDetail() {
    return GET(
      new Request(`http://localhost/api/messages/${anchorId}?skipMarkRead=1`),
      { params: { id: anchorId } },
    )
  }

  describe('first open saves channel state (#6106)', () => {
    const openMessage = () => GET(
      new Request(`http://localhost/api/messages/${anchorId}`),
      { params: { id: anchorId } },
    )

    it('creates the row on a real open and marks the message read for the caller', async () => {
      const commandBus = { execute: jest.fn().mockResolvedValue({ result: { ok: true }, logEntry: null }) }
      setupHarness(grantedThread, { commandBus })
      ensureChannelInboxRecipientMock.mockResolvedValueOnce({
        messageId: anchorId,
        recipientUserId: operatorUserId,
        status: 'unread',
        readAt: null,
        deletedAt: null,
      })

      const response = await openMessage()

      expect(response.status).toBe(200)
      expect(ensureChannelInboxRecipientMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { tenantId, organizationId, userId: operatorUserId },
        anchorId,
        'create',
      )
      expect(commandBus.execute).toHaveBeenCalledWith(
        'messages.recipients.mark_read',
        expect.objectContaining({ input: expect.objectContaining({ messageId: anchorId, userId: operatorUserId }) }),
      )
    })

    it('does not create a row on a skipMarkRead peek', async () => {
      const commandBus = { execute: jest.fn() }
      setupHarness(grantedThread, { commandBus })
      ensureChannelInboxRecipientMock.mockResolvedValueOnce({ status: 'unread', readAt: null })

      const response = await getDetail()
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ isRead: false, canArchive: true, isArchived: false, recipients: [] })
      expect(commandBus.execute).not.toHaveBeenCalled()
      expect(ensureChannelInboxRecipientMock).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), expect.anything(), anchorId, 'preview',
      )
    })
  })

  it('lets an operator open a message the channel behind its thread grants access to', async () => {
    const { resolveChannelThreadAccess, rbacService } = setupHarness(grantedThread)

    const response = await getDetail()

    expect(response.status).toBe(200)
    // The gate is the RBAC call; `actor.features` is only the documented
    // pass-through, and on a real request it is empty because the session JWT
    // carries no `features` claim. Asserting that here keeps the two apart.
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      operatorUserId,
      ['messages.view'],
      { tenantId, organizationId },
    )
    expect(resolveChannelThreadAccess).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId, organizationId },
      { messageThreadId: threadId },
      { userId: operatorUserId, features: [] },
    )
  })

  it('shows the whole conversation rather than only the operator own messages', async () => {
    setupHarness(grantedThread)

    const payload = await (await getDetail()).json() as { thread?: Array<{ id?: string }> }

    expect((payload.thread ?? []).map((item) => item.id)).toEqual([
      anchorId,
      '33333333-3333-4333-8333-333333333333',
    ])
  })

  it('still denies a caller the channel itself refuses', async () => {
    setupHarness({ ...grantedThread, canAccess: false })

    expect((await getDetail()).status).toBe(403)
  })

  it('still denies when the thread is not channel-linked', async () => {
    setupHarness(null)

    expect((await getDetail()).status).toBe(403)
  })

  it('still denies when the channels module is not installed', async () => {
    setupHarness(null, { registered: false })

    expect((await getDetail()).status).toBe(403)
  })

  // @pkarw's blocker on #5645: `assertCanAccessChannel` grants every SHARED
  // channel unconditionally and documents its precondition as a caller the route
  // already feature-gated — and this route is `requireAuth` only. Without a gate
  // of its own the fallback handed any authenticated tenant user the whole
  // external conversation. The fixture below is the one the review named: an
  // actor holding NO features at all.
  describe('feature gate on the channel fallback', () => {
    it('denies a caller holding no features and never consults the channel at all', async () => {
      const { resolveChannelThreadAccess } = setupHarness(grantedThread, { features: [] })

      expect((await getDetail()).status).toBe(403)
      expect(resolveChannelThreadAccess).not.toHaveBeenCalled()
    })

    it('denies a caller holding only unrelated features', async () => {
      const { resolveChannelThreadAccess } = setupHarness(grantedThread, {
        features: ['sales.view', 'catalog.view'],
      })

      expect((await getDetail()).status).toBe(403)
      expect(resolveChannelThreadAccess).not.toHaveBeenCalled()
    })

    it('honors a wildcard grant rather than an exact feature-string match', async () => {
      const { resolveChannelThreadAccess } = setupHarness(grantedThread, { features: ['messages.*'] })

      expect((await getDetail()).status).toBe(200)
      expect(resolveChannelThreadAccess).toHaveBeenCalled()
    })

    // QA regression (PR #5645): the first cut of this gate read
    // `ctx.auth.features`, which is always empty on a real request — the session
    // JWT has no `features` claim — so it returned 403 to every caller including
    // a tenant admin, re-closing the journey #5535 opened. TC-CHANNEL-REPLY-001
    // caught it against a live app; this pins it without one.
    it('denies when RBAC cannot be consulted rather than trusting the session payload', async () => {
      const { resolveChannelThreadAccess } = setupHarness(grantedThread, { rbac: false })

      expect((await getDetail()).status).toBe(403)
      expect(resolveChannelThreadAccess).not.toHaveBeenCalled()
    })
  })

  // Channel access means "you may work this conversation", not "you may read the
  // notes other operators kept off it".
  describe('internal-visibility messages stay participant-only', () => {
    const internalNoteId = '44444444-4444-4444-8444-444444444444'
    const threadWithInternalNote = [
      ...threadMessages,
      {
        id: internalNoteId,
        senderUserId: otherOperatorId,
        sourceEntityType: 'communication_channels.external_conversation',
        visibility: 'internal',
        body: 'known chargeback risk — do not refund',
        bodyFormat: 'text',
        sentAt: new Date('2026-08-23T10:06:00.000Z'),
      },
    ]

    it('hides another operator internal note from a caller who reached the thread via the channel', async () => {
      setupHarness(grantedThread, { thread: threadWithInternalNote })

      const payload = await (await getDetail()).json() as { thread?: Array<{ id?: string }> }

      expect((payload.thread ?? []).map((item) => item.id)).not.toContain(internalNoteId)
    })

    it('keeps the caller own internal note visible', async () => {
      setupHarness(grantedThread, {
        thread: [
          ...threadMessages,
          { ...threadWithInternalNote[threadWithInternalNote.length - 1], senderUserId: operatorUserId },
        ],
      })

      const payload = await (await getDetail()).json() as { thread?: Array<{ id?: string }> }

      expect((payload.thread ?? []).map((item) => item.id)).toContain(internalNoteId)
    })

    it('denies opening another operator internal note directly, channel access notwithstanding', async () => {
      setupHarness(grantedThread, {
        anchor: { ...inboundMessage, visibility: 'internal', senderUserId: otherOperatorId },
      })

      expect((await getDetail()).status).toBe(403)
    })

    /**
     * @pkarw's re-review minor: both gates originally asked `=== 'internal'`,
     * while the messages module's own convention is that an ABSENT visibility is
     * internal — `data/validators.ts` refines a compose under
     * `value.visibility ?? 'internal'` and `composeMessageCommand` persists
     * `input.visibility ?? null`. A note filed by a caller that omitted the field
     * is therefore validated as internal but stored as `null`, and the old
     * polarity showed it to every operator who reached the thread through the
     * channel fallback.
     */
    describe('a null visibility counts as internal, matching the module default', () => {
      const nullVisibilityNoteId = '55555555-5555-4555-8555-555555555555'
      const threadWithNullVisibilityNote = [
        ...threadMessages,
        {
          id: nullVisibilityNoteId,
          senderUserId: otherOperatorId,
          sourceEntityType: 'communication_channels.external_conversation',
          visibility: null,
          body: 'known chargeback risk — do not refund',
          bodyFormat: 'text',
          sentAt: new Date('2026-08-23T10:07:00.000Z'),
        },
      ]

      it('hides another operator null-visibility note from the channel-fallback caller', async () => {
        setupHarness(grantedThread, { thread: threadWithNullVisibilityNote })

        const payload = await (await getDetail()).json() as { thread?: Array<{ id?: string }> }

        expect((payload.thread ?? []).map((item) => item.id)).not.toContain(nullVisibilityNoteId)
      })

      it('keeps the caller own null-visibility note visible', async () => {
        setupHarness(grantedThread, {
          thread: [
            ...threadMessages,
            { ...threadWithNullVisibilityNote[threadWithNullVisibilityNote.length - 1], senderUserId: operatorUserId },
          ],
        })

        const payload = await (await getDetail()).json() as { thread?: Array<{ id?: string }> }

        expect((payload.thread ?? []).map((item) => item.id)).toContain(nullVisibilityNoteId)
      })

      it('denies opening another operator null-visibility note directly', async () => {
        setupHarness(grantedThread, {
          anchor: { ...inboundMessage, visibility: null, senderUserId: otherOperatorId },
        })

        expect((await getDetail()).status).toBe(403)
      })

      it('still shows the public conversation the channel fallback exists for', async () => {
        setupHarness(grantedThread, { thread: threadWithNullVisibilityNote })

        const response = await getDetail()
        const payload = await response.json() as { thread?: Array<{ id?: string }> }

        expect(response.status).toBe(200)
        expect((payload.thread ?? []).map((item) => item.id)).toEqual(
          expect.arrayContaining(threadMessages.map((item) => item.id)),
        )
      })
    })
  })
})

describe('messages /api/messages/[id] PATCH scheduled send', () => {
  const tenantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const organizationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const messageId = '22222222-2222-4222-8222-222222222222'
  const currentUpdatedAt = new Date('2026-02-24T10:00:00.000Z')

  function inMinutes(minutes: number): string {
    const date = new Date(Date.now() + minutes * 60_000)
    date.setUTCSeconds(0, 0)
    return date.toISOString()
  }

  function setup(message: Record<string, unknown>, options: { scheduler?: boolean } = {}) {
    const em = {
      fork: jest.fn().mockReturnThis(),
      findOne: jest.fn().mockResolvedValue({
        id: messageId,
        tenantId,
        organizationId,
        senderUserId: userId,
        deletedAt: null,
        updatedAt: currentUpdatedAt,
        visibility: 'internal',
        ...message,
      }),
    }
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { ok: true, id: messageId }, logEntry: null }),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        return null
      },
      hasRegistration: (name: string) => name === 'schedulerService' && options.scheduler !== false,
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: null },
      scope: { tenantId, organizationId, userId },
    })
    return { commandBus }
  }

  function patch(body: Record<string, unknown>, expectedUpdatedAt = currentUpdatedAt.toISOString()) {
    return PATCH(new Request(`https://example.test/api/messages/${messageId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', [OPTIMISTIC_LOCK_HEADER_NAME]: expectedUpdatedAt },
      body: JSON.stringify(body),
    }), { params: { id: messageId } })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    hasOrganizationAccessMock.mockReturnValue(true)
  })

  it('reschedules a scheduled message through update_draft', async () => {
    const { commandBus } = setup({ isDraft: true, status: 'scheduled' })
    const scheduledAt = inMinutes(90)
    const response = await patch({ scheduledAt })
    expect(response.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledWith('messages.messages.update_draft', expect.objectContaining({
      input: expect.objectContaining({ scheduledAt: new Date(scheduledAt), messageId }),
    }))
  })

  it('cancels a schedule (scheduledAt: null) and sends now (with isDraft: false)', async () => {
    const { commandBus } = setup({ isDraft: true, status: 'scheduled' })
    expect((await patch({ scheduledAt: null })).status).toBe(200)
    expect((await patch({ scheduledAt: null, isDraft: false })).status).toBe(200)
    expect(commandBus.execute.mock.calls.map(([, args]) => (args as { input: Record<string, unknown> }).input))
      .toEqual([
        expect.objectContaining({ scheduledAt: null }),
        expect.objectContaining({ scheduledAt: null, isDraft: false }),
      ])
  })

  it('rejects a stale edit of a scheduled message with 409', async () => {
    const { commandBus } = setup({ isDraft: true, status: 'scheduled' })
    const response = await patch({ subject: 'Edit' }, '2026-02-24T09:00:00.000Z')
    expect(response.status).toBe(409)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('answers 409 once the release already sent the message', async () => {
    const { commandBus } = setup({ isDraft: false, status: 'sent' })
    expect((await patch({ scheduledAt: null })).status).toBe(409)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('answers 400 with fieldErrors for an invalid schedule and 422 without the scheduler', async () => {
    setup({ isDraft: true, status: 'draft' })
    const invalid = await patch({ scheduledAt: inMinutes(-5) })
    expect(invalid.status).toBe(400)
    expect((await invalid.json()).fieldErrors).toEqual({ scheduledAt: 'messages.errors.scheduleInPast' })

    const { commandBus } = setup({ isDraft: true, status: 'draft' }, { scheduler: false })
    const unavailable = await patch({ scheduledAt: inMinutes(30) })
    expect(unavailable.status).toBe(422)
    expect(commandBus.execute).not.toHaveBeenCalled()
  })
})

describe('messages /api/messages/[id] GET — tenant-scoped sender User lookups (#14638)', () => {
  const detailTenantId = '11111111-1111-4111-8111-111111111111'
  const detailOrgId = '22222222-2222-4222-8222-222222222222'
  const detailUserId = '33333333-3333-4333-8333-333333333333'
  const detailMsgId = '44444444-4444-4444-8444-444444444444'
  const foreignSenderId = '55555555-5555-4555-8555-555555555555'

  beforeEach(() => {
    jest.clearAllMocks()
    hasOrganizationAccessMock.mockReturnValue(true)
  })

  it('filters senderUser and threadSenders by tenantId without deletedAt and ignores foreign-tenant rows', async () => {
    const message = {
      id: detailMsgId,
      threadId: detailMsgId,
      parentMessageId: null,
      senderUserId: foreignSenderId,
      type: 'default',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      subject: 'Detail test',
      body: 'Body',
      bodyFormat: 'text',
      priority: 'normal',
      status: 'sent',
      isDraft: false,
      sentAt: new Date('2026-06-01T10:00:00Z'),
      updatedAt: new Date('2026-06-01T10:00:00Z'),
      tenantId: detailTenantId,
      organizationId: detailOrgId,
      deletedAt: null,
    }
    const em = {
      fork: jest.fn().mockReturnThis(),
      find: jest.fn(async (entity: unknown) => {
        if (entity === MessageRecipient) {
          return [{ messageId: detailMsgId, recipientUserId: detailUserId, recipientType: 'to', status: 'read', readAt: null, deletedAt: null }]
        }
        if (entity === MessageObject) return []
        return []
      }),
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === MessageRecipient) {
          return { messageId: detailMsgId, recipientUserId: detailUserId, recipientType: 'to', status: 'read', readAt: null, deletedAt: null }
        }
        return null
      }),
    }
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) return message
      if (entity === User) {
        return { id: foreignSenderId, tenantId: 'other-tenant', name: 'Foreign User', email: 'foreign@other.test' }
      }
      return null
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) return [message]
      if (entity === User) {
        return [{ id: foreignSenderId, tenantId: 'other-tenant', name: 'Foreign User', email: 'foreign@other.test' }]
      }
      if (entity === MessageExternalParticipant) return []
      return []
    })

    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) }
            return null
          },
        },
        auth: { sub: detailUserId, tenantId: detailTenantId, orgId: detailOrgId },
      },
      scope: { tenantId: detailTenantId, organizationId: detailOrgId, userId: detailUserId },
    })

    const response = await GET(
      new Request(`https://example.test/api/messages/${detailMsgId}`),
      { params: { id: detailMsgId } },
    )
    expect(response.status).toBe(200)
    const body = await response.json() as {
      senderName: string | null
      senderEmail: string | null
      thread: Array<{ senderName: string | null; senderEmail: string | null }>
    }
    expect(body.senderName).toBeNull()
    expect(body.senderEmail).toBeNull()
    expect(body.thread[0]).toMatchObject({ senderName: null, senderEmail: null })

    const senderLookup = findOneWithDecryptionMock.mock.calls.find(([, entity]) => entity === User)
    expect(senderLookup).toBeDefined()
    expect(senderLookup![2]).toEqual({ id: foreignSenderId, tenantId: detailTenantId })
    expect(senderLookup![2]).not.toHaveProperty('deletedAt')

    const threadSenderLookup = findWithDecryptionMock.mock.calls.find(([, entity]) => entity === User)
    expect(threadSenderLookup).toBeDefined()
    expect(threadSenderLookup![2]).toEqual({ id: { $in: [foreignSenderId] }, tenantId: detailTenantId })
    expect(threadSenderLookup![2]).not.toHaveProperty('deletedAt')
  })

  it('includes tenant-scoped decrypted recipient email and name on detail without exposing foreign-tenant users or hidden BCC recipients (#15023)', async () => {
    const authorId = '11111111-1111-4111-8111-111111111111'
    const toRecipientId = '22222222-2222-4222-8222-222222222222'
    const foreignRecipientId = '33333333-3333-4333-8333-333333333333'
    const hiddenBccId = '66666666-6666-4666-8666-666666666666'
    const draftMessage = {
      id: detailMsgId,
      threadId: detailMsgId,
      parentMessageId: null,
      senderUserId: authorId,
      type: 'default',
      visibility: 'internal',
      sourceEntityType: null,
      sourceEntityId: null,
      externalEmail: null,
      externalName: null,
      subject: 'Scheduled draft',
      body: 'Draft body',
      bodyFormat: 'text',
      priority: 'normal',
      status: 'scheduled',
      isDraft: true,
      scheduledAt: new Date('2030-06-01T10:00:00Z'),
      sentAt: null,
      updatedAt: new Date('2026-06-01T10:00:00Z'),
      tenantId: detailTenantId,
      organizationId: detailOrgId,
      deletedAt: null,
    }
    const em = {
      fork: jest.fn().mockReturnThis(),
      find: jest.fn(async (entity: unknown) => {
        if (entity === MessageRecipient) {
          return [
            { messageId: detailMsgId, recipientUserId: toRecipientId, recipientType: 'to', status: 'unread', readAt: null, deletedAt: null },
            { messageId: detailMsgId, recipientUserId: foreignRecipientId, recipientType: 'cc', status: 'unread', readAt: null, deletedAt: null },
          ]
        }
        if (entity === MessageObject) return []
        return []
      }),
      findOne: jest.fn(async () => null),
    }
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) return draftMessage
      if (entity === User) {
        return { id: authorId, tenantId: detailTenantId, name: 'Author', email: 'author@acme.com' }
      }
      return null
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) return []
      if (entity === User) {
        return [
          { id: toRecipientId, tenantId: detailTenantId, name: '  Employee One  ', email: ' employee@acme.com ' },
          { id: foreignRecipientId, tenantId: 'other-tenant', name: 'Foreign', email: 'foreign@other.test' },
        ]
      }
      if (entity === MessageExternalParticipant) return []
      return []
    })

    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) }
            return null
          },
        },
        auth: { sub: authorId, tenantId: detailTenantId, orgId: detailOrgId },
      },
      scope: { tenantId: detailTenantId, organizationId: detailOrgId, userId: authorId },
    })

    const response = await GET(
      new Request(`https://example.test/api/messages/${detailMsgId}?skipMarkRead=1`),
      { params: { id: detailMsgId } },
    )
    expect(response.status).toBe(200)
    const body = await response.json() as {
      recipients: Array<{ userId: string; email?: string | null; name?: string | null; type: string }>
    }
    expect(body.recipients).toEqual([
      expect.objectContaining({
        userId: toRecipientId,
        email: 'employee@acme.com',
        name: 'Employee One',
        type: 'to',
      }),
      expect.objectContaining({
        userId: foreignRecipientId,
        email: null,
        name: null,
        type: 'cc',
      }),
    ])

    const recipientLookup = findWithDecryptionMock.mock.calls.find(([, entity]) => entity === User)
    expect(recipientLookup).toBeDefined()
    expect(recipientLookup![2]).toEqual({
      id: { $in: [toRecipientId, foreignRecipientId] },
      tenantId: detailTenantId,
    })
    expect(recipientLookup![2]).not.toHaveProperty('deletedAt')

    // Verify hidden BCC recipients are excluded before User lookup when viewer is not sender.
    jest.clearAllMocks()
    const sentMessage = { ...draftMessage, isDraft: false, status: 'sent', scheduledAt: null }
    em.find = jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === MessageRecipient && where?.recipientUserId === toRecipientId) {
        return [{ messageId: detailMsgId, recipientUserId: toRecipientId, recipientType: 'to', status: 'read', readAt: null, deletedAt: null }]
      }
      if (entity === MessageRecipient) {
        return [
          { messageId: detailMsgId, recipientUserId: toRecipientId, recipientType: 'to', status: 'read', readAt: null, deletedAt: null },
          { messageId: detailMsgId, recipientUserId: hiddenBccId, recipientType: 'bcc', status: 'unread', readAt: null, deletedAt: null },
        ]
      }
      return []
    })
    em.findOne = jest.fn(async (entity: unknown) => (
      entity === MessageRecipient
        ? { messageId: detailMsgId, recipientUserId: toRecipientId, recipientType: 'to', status: 'read', readAt: null, deletedAt: null }
        : null
    ))
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) return sentMessage
      if (entity === User) return { id: authorId, tenantId: detailTenantId, name: 'Author', email: 'author@acme.com' }
      return null
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === Message) return []
      if (entity === User) return [{ id: toRecipientId, tenantId: detailTenantId, name: 'Employee One', email: 'employee@acme.com' }]
      return []
    })
    resolveMessageContextMock.mockResolvedValue({
      ctx: {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) }
            return null
          },
        },
        auth: { sub: toRecipientId, tenantId: detailTenantId, orgId: detailOrgId },
      },
      scope: { tenantId: detailTenantId, organizationId: detailOrgId, userId: toRecipientId },
    })

    const recipientView = await GET(
      new Request(`https://example.test/api/messages/${detailMsgId}?skipMarkRead=1`),
      { params: { id: detailMsgId } },
    )
    expect(recipientView.status).toBe(200)
    const recipientViewBody = await recipientView.json() as {
      recipients: Array<{ userId: string; email?: string | null; name?: string | null; type: string }>
    }
    expect(recipientViewBody.recipients).toEqual([
      expect.objectContaining({
        userId: toRecipientId,
        email: 'employee@acme.com',
        name: 'Employee One',
        type: 'to',
      }),
    ])
    const recipientLookupCalls = findWithDecryptionMock.mock.calls.filter(([, entity]) => entity === User)
    expect(recipientLookupCalls).toHaveLength(1)
    expect(recipientLookupCalls[0][2]).toEqual({ id: { $in: [toRecipientId] }, tenantId: detailTenantId })
  })
})
