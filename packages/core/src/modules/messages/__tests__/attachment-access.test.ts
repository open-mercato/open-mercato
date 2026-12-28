import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
import { attachmentAccessResolvers, protectedAttachmentTargets } from '../data/attachment-access'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from '../lib/channelThreadAccess'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../data/entities', () => ({
  Message: class Message {},
  MessageRecipient: class MessageRecipient {},
}))

const senderId = '10000000-0000-4000-8000-000000000001'
const recipientId = '10000000-0000-4000-8000-000000000002'
const outsiderId = '10000000-0000-4000-8000-000000000003'
const messageId = '20000000-0000-4000-8000-000000000001'
const otherMessageId = '20000000-0000-4000-8000-000000000002'
const keyId = '30000000-0000-4000-8000-000000000001'

type MessageStub = {
  id: string
  senderUserId: string
  organizationId: string | null
  visibility: 'public' | 'internal' | null
  sourceEntityType: string | null
  threadId: string | null
  isDraft?: boolean
}

let messagesById: Record<string, MessageStub>
let recipientsByKey: Record<string, { messageId: string; recipientUserId: string }>
let channelThreadAccessMock: jest.Mock
const em = {} as unknown as EntityManager

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'communicationChannelsResolveChannelThreadAccess') return channelThreadAccessMock
    return undefined
  }),
} as unknown as AwilixContainer

function buildInput(overrides: Partial<AttachmentAccessInput> = {}): AttachmentAccessInput {
  return {
    action: 'read',
    container,
    cache: new Map(),
    signal: new AbortController().signal,
    subject: {
      auth: { sub: senderId, tenantId: 'tenant-1', orgId: 'org-1' },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      isSuperAdmin: false,
      userFeatures: ['attachments.view', 'messages.view'],
    },
    attachment: {
      id: 'att-1',
      entityId: 'messages:message',
      recordId: messageId,
      partitionCode: 'privateAttachments',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      fileName: 'secret.txt',
      mimeType: 'text/plain',
    },
    partition: {
      code: 'privateAttachments',
      isPublic: false,
      tenantId: null,
      organizationId: null,
    },
    targets: [{ entityId: 'messages:message', recordId: messageId, origin: 'primary' }],
    ...overrides,
  }
}

const resolve = (value: AttachmentAccessInput) => attachmentAccessResolvers[0].resolve(value)

beforeEach(() => {
  jest.clearAllMocks()
  messagesById = {
    [messageId]: {
      id: messageId,
      senderUserId: senderId,
      organizationId: 'org-1',
      visibility: 'internal',
      sourceEntityType: null,
      threadId: null,
    },
  }
  recipientsByKey = {
    [`${messageId}:${recipientId}`]: { messageId, recipientUserId: recipientId },
  }
  channelThreadAccessMock = jest.fn(async () => null)
  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, raw) => {
    if ((entity as { name?: string }).name === 'MessageRecipient') {
      const where = raw as { messageId: string; recipientUserId: string; deletedAt: null }
      expect(where.deletedAt).toBeNull()
      return (recipientsByKey[`${where.messageId}:${where.recipientUserId}`] ?? null) as never
    }
    const where = raw as { id: string; tenantId: string; deletedAt: null }
    expect(where.tenantId).toBe('tenant-1')
    expect(where.deletedAt).toBeNull()
    return (messagesById[where.id] ?? null) as never
  })
})

describe('messages attachment access resolver', () => {
  it('registers messages.message-attachments as a durable protected target across all partitions', () => {
    expect(attachmentAccessResolvers).toHaveLength(1)
    expect(attachmentAccessResolvers[0]).toMatchObject({
      id: 'messages.message-attachments',
      targetPartition: '*',
      targetEntity: 'messages:message',
    })
    expect(protectedAttachmentTargets).toEqual([{
      resolverId: 'messages.message-attachments',
      targetPartition: '*',
      targetEntity: 'messages:message',
    }])
  })

  it('allows the sender for reads and mutations', async () => {
    for (const action of ['read', 'render', 'metadata', 'export', 'delete', 'reassign'] as const) {
      expect(await resolve(buildInput({ action }))).toEqual({ ok: true })
    }
    const recipientQueries = jest.mocked(findOneWithDecryption).mock.calls
      .filter(([, entity]) => (entity as { name?: string }).name === 'MessageRecipient')
    expect(recipientQueries).toHaveLength(0)
  })

  it('allows an active recipient for reads/metadata/export but denies delete and reassign', async () => {
    const base = buildInput({
      subject: {
        ...buildInput().subject,
        auth: { sub: recipientId, tenantId: 'tenant-1', orgId: 'org-1' },
      },
    })
    for (const action of ['read', 'render', 'metadata', 'export'] as const) {
      expect(await resolve({ ...base, action })).toEqual({ ok: true })
    }
    for (const action of ['delete', 'reassign'] as const) {
      expect(await resolve({ ...base, action })).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
    }
  })

  it('denies a recipient whose recipient row is deleted', async () => {
    delete recipientsByKey[`${messageId}:${recipientId}`]
    const decision = await resolve(buildInput({
      subject: {
        ...buildInput().subject,
        auth: { sub: recipientId, tenantId: 'tenant-1', orgId: 'org-1' },
      },
    }))
    expect(decision).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
  })

  it('denies a named recipient and channel operator on an unsent draft while allowing the author (#13912)', async () => {
    messagesById[messageId] = {
      ...messagesById[messageId],
      isDraft: true,
      visibility: 'public',
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      threadId: '40000000-0000-4000-8000-000000000001',
    }
    channelThreadAccessMock.mockResolvedValue({ canAccess: true })

    // Author retains full access to draft attachments
    expect(await resolve(buildInput({ action: 'read' }))).toEqual({ ok: true })
    expect(await resolve(buildInput({ action: 'delete' }))).toEqual({ ok: true })

    // Named recipient is denied across all actions while draft is unsent
    const recipientBase = buildInput({
      cache: new Map(),
      subject: {
        ...buildInput().subject,
        auth: { sub: recipientId, tenantId: 'tenant-1', orgId: 'org-1' },
      },
    })
    for (const action of ['read', 'render', 'metadata', 'export'] as const) {
      expect(await resolve({ ...recipientBase, cache: new Map(), action })).toEqual({
        ok: false,
        status: 404,
        reason: 'message_not_found',
      })
    }

    // Channel-thread operator is also denied on an unsent draft
    const operatorDecision = await resolve(buildInput({
      cache: new Map(),
      subject: {
        ...buildInput().subject,
        auth: { sub: outsiderId, tenantId: 'tenant-1', orgId: 'org-1' },
        userFeatures: ['attachments.view', 'messages.*'],
      },
    }))
    expect(operatorDecision).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
    expect(channelThreadAccessMock).not.toHaveBeenCalled()
  })

  it('denies a same-organization non-participant even with attachments.manage, messages.manage, or superadmin status', async () => {
    const decision = await resolve(buildInput({
      subject: {
        auth: { sub: outsiderId, tenantId: 'tenant-1', orgId: 'org-1', isSuperAdmin: true },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isSuperAdmin: true,
        userFeatures: ['attachments.*', 'messages.*', 'messages.manage', 'messages.view'],
      },
    }))
    expect(decision).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
  })

  it('denies when message organization does not match effective attachment scope', async () => {
    messagesById[messageId].organizationId = 'org-other'
    expect(await resolve(buildInput())).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
  })

  it('allows channel-thread read access only for explicitly public external-conversation messages with messages.view or wildcard', async () => {
    messagesById[messageId] = {
      id: messageId,
      senderUserId: senderId,
      organizationId: 'org-1',
      visibility: 'public',
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
      threadId: '40000000-0000-4000-8000-000000000001',
    }
    channelThreadAccessMock.mockResolvedValue({ canAccess: true })

    const operatorInput = buildInput({
      subject: {
        auth: { sub: outsiderId, tenantId: 'tenant-1', orgId: 'org-1' },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isSuperAdmin: false,
        userFeatures: ['attachments.view', 'messages.*'],
      },
    })
    expect(await resolve(operatorInput)).toEqual({ ok: true })
    expect(await resolve({ ...operatorInput, action: 'delete' })).toEqual({
      ok: false, status: 404, reason: 'message_not_found',
    })

    // Missing messages.view feature denies even on a public channel message
    expect(await resolve(buildInput({
      subject: {
        ...operatorInput.subject,
        userFeatures: ['attachments.view'],
      },
    }))).toEqual({ ok: false, status: 404, reason: 'message_not_found' })

    // Internal note on a channel thread stays participant-only
    messagesById[messageId].visibility = 'internal'
    expect(await resolve({ ...operatorInput, cache: new Map() })).toEqual({
      ok: false, status: 404, reason: 'message_not_found',
    })
    messagesById[messageId].visibility = null
    expect(await resolve({ ...operatorInput, cache: new Map() })).toEqual({
      ok: false, status: 404, reason: 'message_not_found',
    })
  })

  it('allows read/render through one visible message target but requires every message target for metadata and mutations', async () => {
    messagesById[otherMessageId] = {
      id: otherMessageId,
      senderUserId: outsiderId,
      organizationId: 'org-1',
      visibility: 'internal',
      sourceEntityType: null,
      threadId: null,
    }
    const multiTarget = buildInput({
      targets: [
        { entityId: 'messages:message', recordId: messageId, origin: 'primary' },
        { entityId: 'messages:message', recordId: otherMessageId, origin: 'assignment' },
      ],
    })
    expect(await resolve(multiTarget)).toEqual({ ok: true })
    expect(await resolve({ ...multiTarget, action: 'render' })).toEqual({ ok: true })
    for (const action of ['metadata', 'export', 'delete', 'reassign'] as const) {
      expect(await resolve({ ...multiTarget, action })).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
    }
  })

  it('denies missing messages and malformed record IDs without querying on invalid UUIDs', async () => {
    expect(await resolve(buildInput({
      targets: [{ entityId: 'messages:message', recordId: otherMessageId, origin: 'primary' }],
    }))).toEqual({ ok: false, status: 404, reason: 'message_not_found' })

    jest.mocked(findOneWithDecryption).mockClear()
    expect(await resolve(buildInput({
      targets: [{ entityId: 'messages:message', recordId: 'not-a-uuid', origin: 'primary' }],
    }))).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('handles API key principals safely: denies regular keys and honors verified session key userId', async () => {
    const regularKey = buildInput({
      subject: {
        ...buildInput().subject,
        auth: { sub: `api_key:${keyId}`, keyId, isApiKey: true, tenantId: 'tenant-1', orgId: 'org-1' },
      },
    })
    expect(await resolve(regularKey)).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()

    const sessionKey = buildInput({
      subject: {
        ...buildInput().subject,
        auth: { sub: `api_key:${keyId}`, keyId, isApiKey: true, userId: recipientId, tenantId: 'tenant-1', orgId: 'org-1' },
      },
    })
    expect(await resolve(sessionKey)).toEqual({ ok: true })
  })

  it.each([
    { sub: `api_key:${keyId}`, isApiKey: true },
    { sub: `api_key:${otherMessageId}`, keyId, isApiKey: true },
    { sub: `api_key:${keyId}`, keyId, isApiKey: true, userId: 'malformed' },
    { sub: 'malformed' },
    { sub: senderId, userId: recipientId },
  ])('denies invalid actor auth shapes without querying DB: %j', async (auth) => {
    const decision = await resolve(buildInput({
      subject: { ...buildInput().subject, auth: auth as AttachmentAccessInput['subject']['auth'] },
    }))
    expect(decision).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('prefers transactional input.em over container.resolve("em") when provided', async () => {
    const txEm = { findOne: jest.fn(async () => null) } as unknown as EntityManager
    expect(await resolve(buildInput({ em: txEm }))).toEqual({ ok: true })
    expect(findOneWithDecryption).toHaveBeenCalledWith(txEm, expect.anything(), expect.anything(), undefined, expect.anything())
    expect(container.resolve).not.toHaveBeenCalledWith('em')
  })

  it('memoizes message capability lookup within a single request cache across actions', async () => {
    const base = buildInput({
      subject: {
        ...buildInput().subject,
        auth: { sub: recipientId, tenantId: 'tenant-1', orgId: 'org-1' },
      },
    })
    expect(await resolve(base)).toEqual({ ok: true })
    expect(await resolve({ ...base, action: 'delete' })).toEqual({ ok: false, status: 404, reason: 'message_not_found' })
    expect(findOneWithDecryption).toHaveBeenCalledTimes(2)
  })
})
