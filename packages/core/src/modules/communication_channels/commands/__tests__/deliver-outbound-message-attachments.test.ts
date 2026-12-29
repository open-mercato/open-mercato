import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn(async () => undefined),
}))

jest.mock('../../lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: jest.fn(async (input: { credentials: Record<string, unknown> }) => ({
    refreshed: false,
    credentials: input.credentials,
  })),
}))

jest.mock('../../lib/thread-token', () => ({
  getOrCreateThreadToken: jest.fn(async () => ({ token: 'tok-1' })),
  buildBodyFooter: jest.fn(() => ({ html: '', plain: '' })),
  buildReferencesId: jest.fn((token: string) => `<om-${token}>`),
}))

import deliverOutboundMessageCommand from '../deliver-outbound-message'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Message } from '../../../messages/data/entities'
import { ChannelThreadMapping, CommunicationChannel, ExternalConversation, MessageChannelLink } from '../../data/entities'
import { baseEmailCapabilities } from '../../lib/email-capabilities'
import { OUTBOUND_ATTACHMENTS_METADATA_KEY } from '../../lib/outbound-attachments'
import { refreshCredentialsIfNeeded } from '../../lib/credential-refresh'

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const MSG = '550e8400-e29b-41d4-a716-446655440010'
const TENANT = '550e8400-e29b-41d4-a716-446655440020'
const ORG = '550e8400-e29b-41d4-a716-446655440030'
const ATTACHMENT_ID = '550e8400-e29b-41d4-a716-446655440040'
const OWNER = { entityId: 'purchase_orders:purchase_order', recordId: 'po-1' }

function makeCtx(options: { fileSharing?: boolean; readScoped?: jest.Mock; describeScoped?: jest.Mock }) {
  const em: any = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    execute: jest.fn(async (sql: string) =>
      sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
    ),
    getConnection: () => ({
      execute: jest.fn(async (sql: string) =>
        sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: 'link-1' }],
      ),
    }),
    nativeUpdate: jest.fn(async () => 0),
    count: jest.fn(async () => 0),
  }
  em.fork = () => em
  const adapter = {
    providerKey: 'gmail',
    capabilities: { ...baseEmailCapabilities, fileSharing: options.fileSharing ?? true },
    convertOutbound: jest.fn(async () => ({ content: { text: 'hello' }, metadata: {} })),
    sendMessage: jest.fn(async () => ({ status: 'sent', externalMessageId: 'ext-1' })),
  }
  const readScoped =
    options.readScoped ??
    jest.fn(async () => ({
      buffer: Buffer.from('%PDF-1.7 order'),
      contentType: 'application/octet-stream',
      contentDisposition: 'attachment',
      fileName: 'order.pdf',
      mimeType: 'application/pdf',
    }))
  const ctx = {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'channelAdapterRegistry') return { get: () => adapter }
        if (name === 'integrationCredentialsService') return { resolve: async () => ({}) }
        if (name === 'integrationLogService') return { error: jest.fn() }
        if (name === 'attachmentService') {
          return options.describeScoped ? { readScoped, describeScoped: options.describeScoped } : { readScoped }
        }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  } as any
  return { ctx, adapter, readScoped }
}

function primeFinds(link: Record<string, unknown>, channelUserId: string | null = 'u-1', senderUserId = 'u-1') {
  mockFindOne.mockReset()
  const scope = { tenantId: TENANT, organizationId: ORG }
  const records = new Map<unknown, Record<string, unknown>>([
    [Message, { id: MSG, threadId: 'thread-1', senderUserId, body: 'hello', bodyFormat: 'text', deletedAt: null, ...scope }],
    [MessageChannelLink, link],
    [ChannelThreadMapping, {
      messageThreadId: 'thread-1',
      channelId: 'ch-1',
      providerKey: 'gmail',
      externalConversationId: 'conv-1',
      externalThreadRef: 'outbound:thread-1',
      ...scope,
    }],
    [ExternalConversation, {
      id: 'conv-1',
      channelId: 'ch-1',
      externalConversationId: 'outbound:thread-1',
      ...scope,
    }],
    [CommunicationChannel, {
      id: 'ch-1',
      isActive: true,
      providerKey: 'gmail',
      channelType: 'email',
      userId: channelUserId,
      credentialsRef: null,
      status: 'connected',
      deletedAt: null,
      ...scope,
    }],
  ])
  mockFindOne.mockImplementation(async (_em, entity, where) => {
    const record = records.get(entity)
    if (!record) throw new Error('[internal] Unexpected attachment delivery entity lookup')
    return Object.entries(where).every(([key, value]) => record[key] === value) ? record as never : null
  })
}

function pendingLink(): Record<string, unknown> {
  return {
    id: 'link-1',
    messageId: MSG,
    externalParticipantId: null,
    tenantId: TENANT,
    organizationId: ORG,
    direction: 'outbound',
    providerKey: 'gmail',
    channelType: 'email',
    externalConversationId: 'conv-1',
    deliveryStatus: 'pending',
    channelPayload: { text: 'hello' },
    channelMetadata: {
      to: ['buyer@example.org'],
      [OUTBOUND_ATTACHMENTS_METADATA_KEY]: [{ attachmentId: ATTACHMENT_ID, owner: OWNER, filename: 'Order 42.pdf' }],
    },
  }
}

describe('deliverOutboundMessageCommand — outbound attachments', () => {
  it('uses the mailbox owner for credential refresh and the sender for attachments', async () => {
    const link = pendingLink()
    const { ctx, adapter, readScoped } = makeCtx({})
    primeFinds(link, 'u-1', 'u-2')

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect((result as { status: string }).status).toBe('delivered')
    expect(refreshCredentialsIfNeeded).toHaveBeenCalledWith(
      expect.objectContaining({ scope: { userId: 'u-1', tenantId: TENANT, organizationId: ORG } }),
      expect.anything(),
    )
    expect(mockFindOne).toHaveBeenCalledWith(
      expect.anything(), ExternalConversation,
      { id: 'conv-1', channelId: 'ch-1', tenantId: TENANT, organizationId: ORG },
      undefined, { tenantId: TENANT, organizationId: ORG },
    )
    expect(readScoped).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: ATTACHMENT_ID,
        expectedOwner: OWNER,
        auth: expect.objectContaining({ sub: 'u-2', tenantId: TENANT, orgId: ORG }),
      }),
    )
    const convertInput = adapter.convertOutbound.mock.calls[0][0] as unknown as {
      attachments: Array<{ fileName: string; mimeType: string; content: Uint8Array }>
      channelMetadata: Record<string, unknown>
    }
    expect(convertInput.attachments).toHaveLength(1)
    expect(convertInput.attachments[0]).toMatchObject({ fileName: 'Order 42.pdf', mimeType: 'application/pdf' })
    expect(Buffer.from(convertInput.attachments[0].content).toString()).toBe('%PDF-1.7 order')
    expect(convertInput.channelMetadata).not.toHaveProperty(OUTBOUND_ATTACHMENTS_METADATA_KEY)
  })

  it('fails the delivery permanently, without sending, when an attachment is no longer readable', async () => {
    const link = pendingLink()
    const readScoped = jest.fn(async () => {
      throw new CrudHttpError(404, { error: 'Attachment not found' })
    })
    const { ctx, adapter } = makeCtx({ readScoped })
    primeFinds(link)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(result).toMatchObject({ status: 'failed', transient: false })
    expect(adapter.sendMessage).not.toHaveBeenCalled()
    expect(link.deliveryStatus).toBe('failed')
  })

  it('keeps a storage read failure transient when the attachment itself is still there', async () => {
    const link = pendingLink()
    const readScoped = jest.fn(async () => {
      throw new CrudHttpError(404, { error: 'File not available' })
    })
    const describeScoped = jest.fn(async () => ({
      id: ATTACHMENT_ID,
      fileName: 'order.pdf',
      mimeType: 'application/pdf',
      fileSize: 14,
      partitionCode: 'privateAttachments',
    }))
    const { ctx, adapter } = makeCtx({ readScoped, describeScoped })
    primeFinds(link)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(describeScoped).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: ATTACHMENT_ID, expectedOwner: OWNER }))
    expect(result).toMatchObject({ status: 'failed', transient: true })
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('keeps a database failure while reading an attachment transient so the worker retries', async () => {
    const link = pendingLink()
    const readScoped = jest.fn(async () => {
      throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' })
    })
    const { ctx, adapter } = makeCtx({ readScoped })
    primeFinds(link)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(result).toMatchObject({ status: 'failed', transient: true })
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('fails permanently, without reading anything, when the channel has no owner to read the files as', async () => {
    const link = pendingLink()
    const { ctx, adapter, readScoped } = makeCtx({})
    primeFinds(link, null)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(result).toMatchObject({ status: 'failed', transient: false })
    expect(readScoped).not.toHaveBeenCalled()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('fails permanently when the adapter stopped sharing files after the message was queued', async () => {
    const link = pendingLink()
    const { ctx, adapter, readScoped } = makeCtx({ fileSharing: false })
    primeFinds(link)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(result).toMatchObject({ status: 'failed', transient: false })
    expect(readScoped).not.toHaveBeenCalled()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('passes no attachments when the link carries none', async () => {
    const link = { ...pendingLink(), channelMetadata: { to: ['a@example.org'] } }
    const { ctx, adapter, readScoped } = makeCtx({})
    primeFinds(link)

    await deliverOutboundMessageCommand.execute(
      { messageId: MSG, scope: { tenantId: TENANT, organizationId: ORG } } as never,
      ctx,
    )

    expect(readScoped).not.toHaveBeenCalled()
    expect(adapter.convertOutbound.mock.calls[0][0]).not.toHaveProperty('attachments')
  })
})
