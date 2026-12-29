import { buildForwardThreadSlice } from '../forwarding'
import { Message, MessageRecipient } from '../../data/entities'

describe('buildForwardThreadSlice', () => {
  const tenantId = 'tenant-1'
  const organizationId = 'org-1'
  const actorUserId = 'user-actor'
  const otherUserId = 'user-other'

  function makeMessage(id: string, senderUserId: string, sentAt: Date): Message {
    return {
      id,
      senderUserId,
      subject: `subject-${id}`,
      body: `body-${id}`,
      sentAt,
      createdAt: sentAt,
      threadId: null,
      parentMessageId: null,
      tenantId,
      organizationId,
      deletedAt: null,
      isDraft: false,
    } as unknown as Message
  }

  it('includes only messages the actor sent or received when userId is provided', async () => {
    const anchorId = 'msg-anchor'
    const visibleId = 'msg-visible'
    const hiddenId = 'msg-hidden'

    const anchor = makeMessage(anchorId, actorUserId, new Date('2026-01-01T12:00:00Z'))
    const visible = makeMessage(visibleId, otherUserId, new Date('2026-01-01T11:00:00Z'))
    const hidden = makeMessage(hiddenId, otherUserId, new Date('2026-01-01T10:00:00Z'))

    anchor.threadId = anchorId

    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message) {
          if ((where as Record<string, unknown>).threadId === anchorId) {
            return [anchor, visible, hidden]
          }
          return []
        }
        if (entity === MessageRecipient) {
          return [
            { messageId: visibleId, recipientUserId: actorUserId },
          ]
        }
        return []
      }),
      findOne: jest.fn(async () => null),
    }

    const slice = await buildForwardThreadSlice(
      em as never,
      { tenantId, organizationId, userId: actorUserId },
      anchor,
    )

    const sliceIds = slice.map((item) => item.id)
    expect(sliceIds).toContain(anchorId)
    expect(sliceIds).toContain(visibleId)
    expect(sliceIds).not.toContain(hiddenId)
  })

  it('includes all thread messages when userId is not provided', async () => {
    const anchorId = 'msg-anchor-2'
    const otherId = 'msg-other-2'

    const anchor = makeMessage(anchorId, actorUserId, new Date('2026-01-01T12:00:00Z'))
    const other = makeMessage(otherId, otherUserId, new Date('2026-01-01T11:00:00Z'))
    anchor.threadId = anchorId

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === Message) return [anchor, other]
        return []
      }),
      findOne: jest.fn(async () => null),
    }

    const slice = await buildForwardThreadSlice(
      em as never,
      { tenantId, organizationId },
      anchor,
    )

    const sliceIds = slice.map((item) => item.id)
    expect(sliceIds).toContain(anchorId)
    expect(sliceIds).toContain(otherId)
  })

  it('includes messages the actor sent even if not in recipient list', async () => {
    const anchorId = 'msg-anchor-3'
    const actorSentId = 'msg-actor-sent'

    const anchor = makeMessage(anchorId, actorUserId, new Date('2026-01-01T12:00:00Z'))
    const actorSent = makeMessage(actorSentId, actorUserId, new Date('2026-01-01T11:00:00Z'))
    anchor.threadId = anchorId

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === Message) return [anchor, actorSent]
        if (entity === MessageRecipient) return []
        return []
      }),
      findOne: jest.fn(async () => null),
    }

    const slice = await buildForwardThreadSlice(
      em as never,
      { tenantId, organizationId, userId: actorUserId },
      anchor,
    )

    const sliceIds = slice.map((item) => item.id)
    expect(sliceIds).toContain(anchorId)
    expect(sliceIds).toContain(actorSentId)
  })

  it('adds public messages but never another operator internal note for a channel-thread caller (#6355)', async () => {
    const anchorId = 'msg-anchor-4'
    const inboundId = 'msg-inbound-4'
    const internalNoteId = 'msg-internal-4'
    const nullVisibilityId = 'msg-null-4'

    const inbound = { ...makeMessage(inboundId, 'channel-system-user', new Date('2026-01-01T09:00:00Z')), visibility: 'public' } as unknown as Message
    const internalNote = { ...makeMessage(internalNoteId, otherUserId, new Date('2026-01-01T10:00:00Z')), visibility: 'internal' } as unknown as Message
    const nullVisibility = { ...makeMessage(nullVisibilityId, otherUserId, new Date('2026-01-01T11:00:00Z')), visibility: null } as unknown as Message
    const anchor = { ...makeMessage(anchorId, otherUserId, new Date('2026-01-01T12:00:00Z')), visibility: 'public', threadId: anchorId } as unknown as Message

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === Message) return [inbound, internalNote, nullVisibility, anchor]
        if (entity === MessageRecipient) return []
        return []
      }),
      findOne: jest.fn(async () => null),
    }

    const widened = await buildForwardThreadSlice(
      em as never,
      { tenantId, organizationId, userId: actorUserId },
      anchor,
      { includePublicThreadMessages: true },
    )
    expect(widened.map((item) => item.id)).toEqual([inboundId, anchorId])

    const participantOnly = await buildForwardThreadSlice(
      em as never,
      { tenantId, organizationId, userId: actorUserId },
      anchor,
    )
    expect(participantOnly).toEqual([])
  })
})
<<<<<<< HEAD
=======

describe('buildForwardPreviewFromThreadSlice — BCC redaction (#13961)', () => {
  const tenantId = 'tenant-1'
  const organizationId = 'org-1'
  const senderId = 'user-sender'
  const toId = 'user-to'
  const ccId = 'user-cc'
  const bccId = 'user-bcc'

  const baseMessage = {
    id: 'msg-1',
    senderUserId: senderId,
    subject: 'Confidential topic',
    body: 'Original body',
    sentAt: new Date('2026-02-01T10:00:00Z'),
    createdAt: new Date('2026-02-01T10:00:00Z'),
  } as unknown as Message

  const allUsers = [
    { id: senderId, name: 'Alice Sender', email: 'alice@example.com' },
    { id: toId, name: 'Bob To', email: 'bob@example.com' },
    { id: ccId, name: 'Carol Cc', email: 'carol@example.com' },
    { id: bccId, name: 'Dave Bcc', email: 'secret-bcc@example.com' },
  ]

  it('excludes BCC recipients from forward preview query and rendered To line', async () => {
    const findMock = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === MessageRecipient) {
        // Deliberately return a BCC row even if the mock does not evaluate `$ne`,
        // proving both the query predicate and the defensive filter hold.
        return [
          { messageId: 'msg-1', recipientUserId: toId, recipientType: 'to', deletedAt: null },
          { messageId: 'msg-1', recipientUserId: ccId, recipientType: 'cc', deletedAt: null },
          { messageId: 'msg-1', recipientUserId: bccId, recipientType: 'bcc', deletedAt: null },
        ]
      }
      if (entity === User) {
        const ids = (where as { id?: { $in?: string[] } }).id?.$in ?? []
        return allUsers.filter((user) => ids.includes(user.id))
      }
      return []
    })

    const preview = await buildForwardPreviewFromThreadSlice(
      { find: findMock } as never,
      { tenantId, organizationId, userId: toId },
      baseMessage,
      [baseMessage],
    )

    expect(findMock).toHaveBeenCalledWith(MessageRecipient, {
      messageId: { $in: ['msg-1'] },
      recipientType: { $ne: 'bcc' },
      deletedAt: null,
    })
    expect(preview.subject).toBe('Fwd: Confidential topic')
    expect(preview.body).toContain('To: Bob To <bob@example.com>, Carol Cc <carol@example.com>')
    expect(preview.body).not.toContain('Dave Bcc')
    expect(preview.body).not.toContain('secret-bcc@example.com')
    expect(preview.body).not.toContain(bccId)
  })

  it('renders To: - when a message only had BCC recipients', async () => {
    const findMock = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === MessageRecipient) {
        return [
          { messageId: 'msg-1', recipientUserId: bccId, recipientType: 'bcc', deletedAt: null },
        ]
      }
      if (entity === User) {
        const ids = (where as { id?: { $in?: string[] } }).id?.$in ?? []
        return allUsers.filter((user) => ids.includes(user.id))
      }
      return []
    })

    const preview = await buildForwardPreviewFromThreadSlice(
      { find: findMock } as never,
      { tenantId, organizationId, userId: senderId },
      baseMessage,
      [baseMessage],
    )

    expect(preview.body).toContain('To: -')
    expect(preview.body).not.toContain('secret-bcc@example.com')
    expect(preview.body).not.toContain(bccId)
  })
})

describe('buildForwardPreviewFromThreadSlice — tenant-scoped user lookup (#14638)', () => {
  const tenantId = 'tenant-1'
  const foreignTenantId = 'tenant-2'
  const organizationId = 'org-1'
  const senderId = 'user-sender'
  const sameTenantRecipientId = 'user-same-tenant'
  const deletedSameTenantRecipientId = 'user-deleted-same-tenant'
  const foreignTenantRecipientId = 'user-foreign-tenant'
  const nullTenantRecipientId = 'user-null-tenant'
  const unknownRecipientId = 'user-unknown'

  const baseMessage = {
    id: 'msg-tenant-scope',
    senderUserId: senderId,
    subject: 'Tenant scope test',
    body: 'Body text',
    sentAt: new Date('2026-02-01T10:00:00Z'),
    createdAt: new Date('2026-02-01T10:00:00Z'),
  } as unknown as Message

  it('filters User lookup by tenantId without deletedAt and renders foreign or null-tenant ids identically to unknown ids', async () => {
    const allUsers = [
      { id: senderId, tenantId, name: 'Alice Sender', email: 'alice@tenant1.test', deletedAt: null },
      { id: sameTenantRecipientId, tenantId, name: 'Bob Colleague', email: 'bob@tenant1.test', deletedAt: null },
      { id: deletedSameTenantRecipientId, tenantId, name: 'Former Colleague', email: 'former@tenant1.test', deletedAt: new Date('2026-01-15T00:00:00Z') },
      { id: foreignTenantRecipientId, tenantId: foreignTenantId, name: 'Foreign Secret', email: 'foreign@tenant2.test', deletedAt: null },
      { id: nullTenantRecipientId, tenantId: null, name: 'Global Secret', email: 'global@system.test', deletedAt: null },
    ]

    const findMock = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === MessageRecipient) {
        return [
          { messageId: baseMessage.id, recipientUserId: sameTenantRecipientId, recipientType: 'to', deletedAt: null },
          { messageId: baseMessage.id, recipientUserId: deletedSameTenantRecipientId, recipientType: 'to', deletedAt: null },
          { messageId: baseMessage.id, recipientUserId: foreignTenantRecipientId, recipientType: 'to', deletedAt: null },
          { messageId: baseMessage.id, recipientUserId: nullTenantRecipientId, recipientType: 'to', deletedAt: null },
          { messageId: baseMessage.id, recipientUserId: unknownRecipientId, recipientType: 'to', deletedAt: null },
        ]
      }
      if (entity === User) {
        // Return all matching IDs regardless of tenantId to prove both the query
        // predicate and the defensive tenant filter hold.
        const ids = (where as { id?: { $in?: string[] } }).id?.$in ?? []
        return allUsers.filter((user) => ids.includes(user.id))
      }
      return []
    })

    const preview = await buildForwardPreviewFromThreadSlice(
      { find: findMock } as never,
      { tenantId, organizationId, userId: senderId },
      baseMessage,
      [baseMessage],
    )

    const userLookupCall = findMock.mock.calls.find(([entity]) => entity === User)
    expect(userLookupCall).toBeDefined()
    expect(userLookupCall![1]).toEqual({
      id: {
        $in: expect.arrayContaining([
          senderId,
          sameTenantRecipientId,
          deletedSameTenantRecipientId,
          foreignTenantRecipientId,
          nullTenantRecipientId,
          unknownRecipientId,
        ]),
      },
      tenantId,
    })
    expect(userLookupCall![1]).not.toHaveProperty('deletedAt')

    expect(preview.body).toContain(
      `To: Bob Colleague <bob@tenant1.test>, Former Colleague <former@tenant1.test>, ${foreignTenantRecipientId}, ${nullTenantRecipientId}, ${unknownRecipientId}`,
    )
    expect(preview.body).not.toContain('Foreign Secret')
    expect(preview.body).not.toContain('foreign@tenant2.test')
    expect(preview.body).not.toContain('Global Secret')
    expect(preview.body).not.toContain('global@system.test')
  })
})
>>>>>>> 12b9a3de39 (fix(messages): enforce tenant-scoped recipient validation and user lookups (#14638) (#14707))
