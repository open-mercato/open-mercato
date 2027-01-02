jest.mock('../../lib/outbound-routing', () => ({
  resolveOutboundRouting: jest.fn(async (em, input) => {
    const { findOneWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find')
    const { ChannelThreadMapping, CommunicationChannel } = jest.requireActual('../../data/entities')
    const mapping = await findOneWithDecryption(em, ChannelThreadMapping, {
      messageThreadId: input.message.threadId, ...input.scope,
    }, undefined, input.scope)
    if (!mapping) return null
    const channel = await findOneWithDecryption(em, CommunicationChannel, {
      id: mapping.channelId, deletedAt: null, ...input.scope,
    }, undefined, input.scope)
    return channel ? { mapping, channel } : null
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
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

import deliverOutboundMessageCommand, {
  CHANNEL_SEND_TIMEOUT_CODE,
  DEFAULT_CHANNEL_SEND_TIMEOUT_MS,
  MIN_CHANNEL_SEND_TIMEOUT_MS,
  resolveChannelSendTimeoutMs,
} from '../deliver-outbound-message'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCommunicationChannelsEvent } from '../../events'
import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
  MessageChannelLink,
} from '../../data/entities'
import { Message } from '../../../messages/data/entities'

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const mockEmit = emitCommunicationChannelsEvent as jest.MockedFunction<typeof emitCommunicationChannelsEvent>

const MESSAGE_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const CHANNEL_ID = '44444444-4444-4444-8444-444444444444'
const THREAD_ID = '55555555-5555-4555-8555-555555555555'
const EXT_CONV_ID = '66666666-6666-4666-8666-666666666666'
const LINK_ID = '77777777-7777-4777-8777-777777777777'

function buildFixture(sendMessageImpl: jest.Mock) {
  const message = {
    id: MESSAGE_ID,
    threadId: THREAD_ID,
    body: 'Hello customer',
    bodyFormat: 'text',
    subject: 'Follow-up',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    sourceEntityType: null,
    sourceEntityId: null,
    senderUserId: null,
    parentMessageId: null,
  }
  const mapping = {
    id: 'map-1',
    messageThreadId: THREAD_ID,
    channelId: CHANNEL_ID,
    externalConversationId: EXT_CONV_ID,
    externalThreadRef: 'ext-thread-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
  }
  const channel = {
    id: CHANNEL_ID,
    providerKey: 'resend',
    channelType: 'email',
    status: 'connected',
    isActive: true,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    credentialsRef: 'cred-1',
    externalAccountId: 'acct-1',
    lifecycleGeneration: 1,
    config: {},
  }
  const link: Record<string, unknown> = {
    id: LINK_ID,
    messageId: MESSAGE_ID,
    channelId: CHANNEL_ID,
    externalConversationId: EXT_CONV_ID,
    deliveryStatus: 'pending',
    channelMetadata: { to: ['user@example.com'], subject: 'Follow-up' },
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
  }
  const extConv = {
    id: EXT_CONV_ID,
    channelId: CHANNEL_ID,
    externalThreadRef: 'ext-thread-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    messageCount: 0,
  }

  mockFind.mockResolvedValue([])
  mockFindOne.mockImplementation(async (_em, entity) => {
    if (entity === Message) return message as never
    if (entity === ChannelThreadMapping) return mapping as never
    if (entity === CommunicationChannel) return channel as never
    if (entity === MessageChannelLink) return link as never
    if (entity === ExternalConversation) return extConv as never
    return null
  })

  const adapter = {
    providerKey: 'resend',
    channelType: 'email',
    capabilities: { supportedBodyFormats: ['text', 'html'] },
    convertOutbound: jest.fn(async () => ({
      content: { text: 'Hello customer' },
      metadata: { to: ['user@example.com'], subject: 'Follow-up' },
    })),
    sendMessage: sendMessageImpl,
  }

  const em = {
    fork: jest.fn(),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    execute: jest.fn(async (sql: string) =>
      sql.includes('SELECT delivery_status') ? [{ delivery_status: 'pending' }] : [{ id: LINK_ID }],
    ),
    flush: jest.fn(async () => undefined),
    persist: jest.fn(),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => ({ __entity: entity, id: 'ext-msg-1', ...data })),
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    nativeUpdate: jest.fn(async () => 0),
    count: jest.fn(async () => 0),
    transactional: jest.fn(async (fn: (txEm: unknown) => Promise<unknown>) => fn(em)),
  }
  em.fork.mockReturnValue(em)

  const ctx = {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'channelAdapterRegistry') return { get: () => adapter }
        if (name === 'credentialsService') return { resolve: async () => ({ apiKey: 'k', fromAddress: 'from@example.com' }) }
        return null
      },
    },
    auth: null,
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  }

  return { ctx, adapter, link, em }
}

describe('deliverOutboundMessageCommand send timeout (#11198)', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.OM_CHANNEL_SEND_TIMEOUT_MS
    jest.clearAllMocks()
  })

  afterEach(() => {
    jest.useRealTimers()
    process.env = originalEnv
  })

  it('resolves default and enforces minimum OM_CHANNEL_SEND_TIMEOUT_MS', () => {
    expect(resolveChannelSendTimeoutMs()).toBe(DEFAULT_CHANNEL_SEND_TIMEOUT_MS)

    process.env.OM_CHANNEL_SEND_TIMEOUT_MS = '12000'
    expect(resolveChannelSendTimeoutMs()).toBe(12_000)

    process.env.OM_CHANNEL_SEND_TIMEOUT_MS = '100'
    expect(resolveChannelSendTimeoutMs()).toBe(DEFAULT_CHANNEL_SEND_TIMEOUT_MS)
    expect(MIN_CHANNEL_SEND_TIMEOUT_MS).toBe(5_000)
  })

  it.each(['240001', '300000', '2147483648', '12000.5', '12000ms'])('uses the default for invalid timeout %s', (value) => {
    process.env.OM_CHANNEL_SEND_TIMEOUT_MS = value
    expect(resolveChannelSendTimeoutMs()).toBe(DEFAULT_CHANNEL_SEND_TIMEOUT_MS)
  })

  it('accepts a send deadline one minute before the lease expires', () => {
    process.env.OM_CHANNEL_SEND_TIMEOUT_MS = '240000'
    expect(resolveChannelSendTimeoutMs()).toBe(240_000)
  })

  it('fails as retryable and aborts signal when adapter.sendMessage hangs past OM_CHANNEL_SEND_TIMEOUT_MS', async () => {
    jest.useFakeTimers()
    process.env.OM_CHANNEL_SEND_TIMEOUT_MS = '5000'

    let capturedSignal: AbortSignal | undefined
    let rejectLateSend!: (error: Error) => void
    const hangingSend = jest.fn((input: { signal?: AbortSignal }) => {
      capturedSignal = input.signal
      return new Promise((_resolve, reject) => { rejectLateSend = reject })
    })
    const { ctx, link } = buildFixture(hangingSend)

    const execution = deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
      ctx as never,
    )

    await jest.advanceTimersByTimeAsync(5_000)
    const result = await execution

    rejectLateSend(new Error('late provider rejection'))
    await jest.advanceTimersByTimeAsync(0)
    expect(hangingSend).toHaveBeenCalledTimes(1)
    expect(capturedSignal).toBeDefined()
    expect(capturedSignal?.aborted).toBe(true)
    expect(result).toEqual(expect.objectContaining({
      status: 'failed',
      transient: true,
      requiresReauth: false,
      providerKey: 'resend',
    }))
    expect((result as { error: string }).error).toContain(CHANNEL_SEND_TIMEOUT_CODE)
    expect(link.deliveryStatus).toBe('failed')
    expect((link.channelMetadata as Record<string, unknown>).transient).toBe(true)
    expect(mockEmit).toHaveBeenCalledWith(
      'communication_channels.message.delivery_failed',
      expect.objectContaining({ transient: true, messageId: MESSAGE_ID }),
      { persistent: true },
    )
  })

  it('completes normal sends without triggering timeout', async () => {
    jest.useFakeTimers()
    process.env.OM_CHANNEL_SEND_TIMEOUT_MS = '5000'

    const fastSend = jest.fn(async () => ({
      externalMessageId: 'ext-ok-1',
      conversationId: 'ext-thread-1',
      status: 'sent' as const,
    }))
    const { ctx } = buildFixture(fastSend)

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
      ctx as never,
    )

    expect(result).toEqual(expect.objectContaining({
      status: 'delivered',
      messageId: MESSAGE_ID,
      channelLinkId: LINK_ID,
      providerKey: 'resend',
    }))
    expect(fastSend).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(jest.getTimerCount()).toBe(0)
  })

  it('classifies timeout as transient even when an adapter synchronously resolves failed on signal abort', async () => {
    jest.useFakeTimers()
    process.env.OM_CHANNEL_SEND_TIMEOUT_MS = '5000'

    const abortAwareSend = jest.fn((input: { signal?: AbortSignal }) => new Promise((resolve) => {
      input.signal?.addEventListener('abort', () => {
        resolve({ externalMessageId: '', status: 'failed', error: 'SES_SEND_FAILED: Request aborted' })
      }, { once: true })
    }))
    const { ctx } = buildFixture(abortAwareSend)

    const execution = deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
      ctx as never,
    )

    await jest.advanceTimersByTimeAsync(5_000)
    const result = await execution

    expect(result).toEqual(expect.objectContaining({
      status: 'failed',
      transient: true,
    }))
    expect((result as { error: string }).error).toContain(CHANNEL_SEND_TIMEOUT_CODE)
  })
})
