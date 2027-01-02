import type { EntityManager } from '@mikro-orm/postgresql'
import { CHANNEL_EMAIL_READER } from '@open-mercato/core/helpers/email/deliveryReaders'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCommunicationChannelsEvent } from '../../events'
import { resolveOutboundRouting } from '../../lib/outbound-routing'
import { createChannelEmailReader } from '../../lib/channel-email-reader'
import { ExternalConversation, MessageChannelLink } from '../../data/entities'
import { Message } from '../../../messages/data/entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn(),
}))

jest.mock('../../lib/outbound-routing', () => ({
  resolveOutboundRouting: jest.fn(),
}))

jest.mock('../../lib/thread-token', () => ({
  getOrCreateThreadToken: jest.fn(async () => ({ token: 'tok-1' })),
  buildBodyFooter: jest.fn(() => ({ html: '', plain: '' })),
  buildReferencesId: jest.fn((t: string) => `<${t}@om>`),
}))

jest.mock('../../lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: jest.fn(async ({ credentials }: { credentials: Record<string, unknown> }) => ({
    credentials,
    refreshed: false,
  })),
}))

jest.mock('../../lib/outbound-reply-ref', () => ({
  resolveOutboundReplyExternalId: jest.fn(async () => null),
  stripCallerReplyTargeting: jest.fn((meta: Record<string, unknown>) => meta),
}))

export const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const resolveOutboundRoutingMock = resolveOutboundRouting as jest.MockedFunction<typeof resolveOutboundRouting>
export const emitEventMock = emitCommunicationChannelsEvent as jest.MockedFunction<typeof emitCommunicationChannelsEvent>

export const TENANT_ID = '11111111-1111-4111-8111-111111111111'
export const ORG_ID = '22222222-2222-4222-8222-222222222222'
export const MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const THREAD_ID = '44444444-4444-4444-8444-444444444444'
const CHANNEL_ID = '55555555-5555-4555-8555-555555555555'
const CONVERSATION_ID = '66666666-6666-4666-8666-666666666666'
const LINK_ID = '77777777-7777-4777-8777-777777777777'
export const PERSON_ID = '88888888-8888-4888-8888-888888888888'

export function setupOutboundDelivery(channelMetadata: Record<string, unknown>, contactPersonId: string | null = PERSON_ID) {
  const link: Record<string, unknown> = {
    id: LINK_ID,
    messageId: MESSAGE_ID,
    externalConversationId: CONVERSATION_ID,
    providerKey: 'test_seed',
    channelType: 'email',
    direction: 'outbound',
    deliveryStatus: 'pending',
    channelPayload: { text: 'Hello' },
    channelMetadata,
  }
  const em = {
    fork() {
      return this
    },
    find: jest.fn(async () => []),
    flush: jest.fn(async () => {}),
    execute: jest.fn(async () => [{ id: LINK_ID }]),
    nativeUpdate: jest.fn(async () => 0),
    count: jest.fn(async () => 0),
    persist: jest.fn(),
    create: jest.fn((_e: unknown, data: Record<string, unknown>) => data),
  }

  const inboundLinks: { id: string }[] = []
  findOneWithDecryptionMock.mockImplementation(async (_em, entity, where) => {
    if (entity === MessageChannelLink && where && typeof where === 'object' && 'direction' in where && where.direction === 'inbound') {
      return inboundLinks[0] ?? null
    }
    if (entity === Message) {
      return {
        id: MESSAGE_ID,
        threadId: THREAD_ID,
        senderUserId: '99999999-9999-4999-8999-999999999999',
        subject: 'Outreach',
        body: 'Hello',
        bodyFormat: 'text',
        externalEmail: 'suppressed@example.com',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      } as never
    }
    if (entity === MessageChannelLink) return link as never
    if (entity === ExternalConversation) {
      return {
        id: CONVERSATION_ID,
        contactPersonId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      } as never
    }
    return null
  })

  resolveOutboundRoutingMock.mockResolvedValue({
    mapping: {
      externalConversationId: CONVERSATION_ID,
      messageThreadId: THREAD_ID,
      channelId: CHANNEL_ID,
      externalThreadRef: 'outbound:thread',
    },
    channel: {
      id: CHANNEL_ID,
      providerKey: 'test_seed',
      channelType: 'email',
      isActive: true,
      status: 'connected',
      organizationId: ORG_ID,
      userId: '99999999-9999-4999-8999-999999999999',
      credentialsRef: null,
    },
  } as never)

  const convertOutbound = jest.fn(async () => ({ content: 'mime', metadata: {} }))
  const sendMessage = jest.fn(async () => ({ status: 'sent' as const, externalMessageId: 'ext-1' }))
  const adapterRegistry = {
    get: jest.fn(() => ({
      providerKey: 'test_seed',
      capabilities: { recipientFormat: 'email' },
      convertOutbound,
      sendMessage,
    })),
  }

  const container = {
    resolve: <T = unknown>(name: string): T => {
      if (name === 'em') return em as T
      if (name === CHANNEL_EMAIL_READER) return createChannelEmailReader(em as unknown as EntityManager) as T
      if (name === 'channelAdapterRegistry') return adapterRegistry as T
      throw new Error(`Not registered: ${name}`)
    },
  }

  return { em, link, convertOutbound, sendMessage, container, inboundLinks }
}
