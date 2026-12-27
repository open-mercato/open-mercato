import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerDealPersonLink, CustomerInteraction } from '@open-mercato/core/modules/customers/data/entities'
import { crmOutreachOutboundPolicy } from '@open-mercato/core/modules/customers/lib/outreachSuppression'
import { emitCommunicationChannelsEvent } from '../../events'
import { resolveOutboundRouting } from '../../lib/outbound-routing'
import { getOrCreateThreadToken } from '../../lib/thread-token'
import { registerOutboundPolicy, unregisterOutboundPolicy } from '../../../messages/lib/outboundPolicy'
import deliverOutboundMessageCommand from '../deliver-outbound-message'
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

const findOneWithDecryptionMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const resolveOutboundRoutingMock = resolveOutboundRouting as jest.MockedFunction<typeof resolveOutboundRouting>
const emitEventMock = emitCommunicationChannelsEvent as jest.MockedFunction<typeof emitCommunicationChannelsEvent>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const THREAD_ID = '44444444-4444-4444-8444-444444444444'
const CHANNEL_ID = '55555555-5555-4555-8555-555555555555'
const CONVERSATION_ID = '66666666-6666-4666-8666-666666666666'
const LINK_ID = '77777777-7777-4777-8777-777777777777'
const PERSON_ID = '88888888-8888-4888-8888-888888888888'

describe('deliver-outbound-message suppression enforcement', () => {
  const policyId = 'test.deliver_suppression'

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    unregisterOutboundPolicy(policyId)
    unregisterOutboundPolicy(crmOutreachOutboundPolicy.id)
  })

  function setupFixtures(channelMetadata: Record<string, unknown>, contactPersonId: string | null = PERSON_ID) {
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

    const newMail: { id: string; externalMessageId: string }[] = []
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity) => entity === CustomerInteraction ? newMail : [])
    findOneWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (String(entity) === 'MessageChannelLink') return newMail.length ? { id: newMail[0].externalMessageId } : null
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
        if (name === 'channelAdapterRegistry') return adapterRegistry as T
        throw new Error(`Not registered: ${name}`)
      },
    }

    return { em, link, convertOutbound, sendMessage, container, newMail }
  }

  it('halts delivery permanently with zero adapter calls when outbound policy denies at send time', async () => {
    registerOutboundPolicy({
      id: policyId,
      evaluate: async () => ({
        allowed: false,
        reasonCode: 'SUPPRESSED_GLOBAL',
        evaluatedAt: new Date().toISOString(),
        decisionRefs: [
          { policyId, resourceKind: 'customers.person', resourceId: PERSON_ID, updatedAt: '2026-12-15T00:00:00.000Z' },
        ],
        errorMessage: 'Recipient is marked Do Not Contact; outbound outreach is suppressed.',
      }),
    })

    const { link, convertOutbound, sendMessage, container } = setupFixtures({
      to: ['suppressed@example.com'],
      crmPersonId: PERSON_ID,
    })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
      { container } as never,
    )

    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: 'failed',
      messageId: MESSAGE_ID,
      transient: false,
      requiresReauth: false,
    })
    expect(link.deliveryStatus).toBe('failed')
    expect(link.channelMetadata).toMatchObject({
      transient: false,
      requiresReauth: false,
      policyDenied: true,
      policyReasonCode: 'SUPPRESSED_GLOBAL',
    })
    expect(emitEventMock).toHaveBeenCalledWith(
      'communication_channels.message.delivery_failed',
      expect.objectContaining({ messageId: MESSAGE_ID, transient: false, status: 409 }),
      { persistent: true },
    )
  })

  it('stops queued deal outreach when the original person no longer participates in an open deal', async () => {
    registerOutboundPolicy(crmOutreachOutboundPolicy)
    const dealId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const otherContactId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const { link, convertOutbound, sendMessage, container, em } = setupFixtures({
      to: ['reviewed@example.test'],
      crmPersonId: PERSON_ID,
      outboundRequiredPolicyIds: [crmOutreachOutboundPolicy.id],
      outboundPolicyContext: {
        version: 1, channel: 'email', personId: PERSON_ID,
        objects: [{ entityModule: 'customers', entityType: 'deal', entityId: dealId }],
      },
    }, otherContactId)

    const result = await deliverOutboundMessageCommand.execute({ messageId: MESSAGE_ID, scope }, { container } as never)
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em, CustomerDealPersonLink, {
        deal: { ...scope, id: dealId, deletedAt: null, status: { $in: ['open', 'in_progress'] }, closedAt: null, closureOutcome: null },
        person: { ...scope, id: PERSON_ID, kind: 'person', deletedAt: null },
      },
      { fields: ['id'], disableIdentityMap: true }, scope,
    )
    expect(result).toMatchObject({ status: 'failed', transient: false })
    expect(link.channelMetadata).toMatchObject({ policyDenied: true, policyReasonCode: 'RECIPIENT_UNRESOLVED' })
    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it.each([false, true])('stops approved outreach after an inbound reply, including a transient retry (%s)', async (retry) => {
    registerOutboundPolicy(crmOutreachOutboundPolicy)
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const stopOnReplySince = '2026-01-01T10:00:00.000Z'
    const { link, convertOutbound, sendMessage, container, newMail, em } = setupFixtures({
      to: ['reviewed@example.test'], crmPersonId: PERSON_ID,
      outboundRequiredPolicyIds: [crmOutreachOutboundPolicy.id],
      outboundPolicyContext: { version: 1, channel: 'email', personId: PERSON_ID, stopOnReplySince },
    })
    const attempt = () => deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope, transientRetryDelayMs: 1000 }, { container } as never,
    )
    if (retry) {
      sendMessage.mockRejectedValueOnce(Object.assign(new Error('Temporary failure'), { transient: true }))
      await expect(attempt()).resolves.toMatchObject({ status: 'failed', transient: true })
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(link.channelMetadata).toMatchObject({ outboundPolicyContext: { stopOnReplySince } })
      sendMessage.mockClear()
      convertOutbound.mockClear()
    }

    newMail.push({ id: 'late-reply', externalMessageId: 'inbound-link' })
    await expect(attempt()).resolves.toMatchObject({ status: 'failed', transient: false })
    expect(findWithDecryption).toHaveBeenCalledWith(
      em, CustomerInteraction, expect.objectContaining({
        ...scope, interactionType: 'email', entity: PERSON_ID, deletedAt: null, createdAt: { $gte: new Date(stopOnReplySince) },
        $or: expect.arrayContaining([{ authorUserId: '99999999-9999-4999-8999-999999999999' }]),
      }), expect.objectContaining({ fields: ['id', 'externalMessageId'], disableIdentityMap: true }), scope,
    )
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em, 'MessageChannelLink', { ...scope, id: { $in: ['inbound-link'] }, direction: 'inbound', channelType: 'email' },
      { fields: ['id'], disableIdentityMap: true }, scope,
    )
    expect(link.channelMetadata).toMatchObject({ policyDenied: true, transient: false })
    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('fails closed with zero adapter calls when a required policy is missing from registry', async () => {
    const { convertOutbound, sendMessage, container } = setupFixtures({
      to: ['person@example.com'],
      outboundRequiredPolicyIds: ['customers.missing_policy'],
    })

    const result = await deliverOutboundMessageCommand.execute(
      { messageId: MESSAGE_ID, scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
      { container } as never,
    )

    expect(convertOutbound).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: 'failed',
      transient: false,
      requiresReauth: false,
    })
  })
})
