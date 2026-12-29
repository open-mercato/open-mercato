jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
} from '@open-mercato/core/modules/communication_channels/data/entities'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { fileDiscordReplyProposal, resolveDiscordProposalReviewer } from '../ai-proposal'

const findOneDecrypted = findOneWithDecryption as unknown as jest.Mock

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CHANNEL_ID = '33333333-3333-4333-8333-333333333333'
const THREAD_ID = '44444444-4444-4444-8444-444444444444'
const CONVERSATION_ID = '55555555-5555-4555-8555-555555555555'
const MESSAGE_ID = '66666666-6666-4666-8666-666666666666'
const BOT_ID = '00000000-0000-0000-0000-000000000000'
const OWNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ASSIGNEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CONV_ASSIGNEE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function inboundMessage(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: MESSAGE_ID,
    type: 'channel.discord',
    subject: 'Discord question',
    threadId: THREAD_ID,
    senderUserId: 'external-sender',
    visibility: 'public' as const,
    sourceEntityType: 'communication_channels.external_conversation',
    ...overrides,
  }
}

function makeHarness(opts: {
  mappingAssignee?: string | null
  conversationAssignee?: string | null
  channelOwner?: string | null
  recipientUserIds?: string[]
  rbacMessagesViewUserIds?: string[]
  channelThreadAccessUserIds?: string[]
  loadedInbound?: ReturnType<typeof inboundMessage> | null
} = {}) {
  const recipients = new Set((opts.recipientUserIds ?? []).map((id) => id.toLowerCase()))
  const viewFeatures = new Set((opts.rbacMessagesViewUserIds ?? []).map((id) => id.toLowerCase()))
  const threadAccess = new Set((opts.channelThreadAccessUserIds ?? []).map((id) => id.toLowerCase()))

  const em = {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === ChannelThreadMapping) {
        return opts.mappingAssignee !== undefined
          ? { assignedUserId: opts.mappingAssignee }
          : null
      }
      if (entity === MessageRecipient) {
        const userId = typeof where.recipientUserId === 'string' ? where.recipientUserId.toLowerCase() : ''
        return recipients.has(userId) ? { id: `rec-${userId}`, recipientUserId: where.recipientUserId } : null
      }
      return null
    }),
    fork: () => em,
  }

  findOneDecrypted.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === ExternalConversation) {
      return opts.conversationAssignee !== undefined
        ? { id: CONVERSATION_ID, assignedUserId: opts.conversationAssignee }
        : null
    }
    if (entity === CommunicationChannel) {
      return opts.channelOwner !== undefined ? { id: CHANNEL_ID, userId: opts.channelOwner } : null
    }
    if (entity === Message) {
      return opts.loadedInbound === undefined ? inboundMessage() : opts.loadedInbound
    }
    return null
  })

  const rbacService = {
    userHasAllFeatures: jest.fn(async (userId: string) => viewFeatures.has(userId.toLowerCase())),
  }
  const resolveThreadAccess = jest.fn(
    async (_c: unknown, _scope: unknown, _ref: unknown, actor: { userId: string | null }) => {
      const uid = actor.userId?.toLowerCase() ?? ''
      return {
        messageThreadId: THREAD_ID,
        externalConversationId: CONVERSATION_ID,
        channelId: CHANNEL_ID,
        channelType: 'discord',
        canAccess: threadAccess.has(uid),
      }
    },
  )

  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'rbacService') return rbacService
      if (name === 'communicationChannelsResolveChannelThreadAccess') return resolveThreadAccess
      throw new Error(`Unexpected resolve: ${name}`)
    }),
  }

  const commandBus = {
    execute: jest.fn(async () => ({ result: { id: 'proposal-1' } })),
  }

  return { em, container, commandBus, rbacService, resolveThreadAccess }
}

describe('resolveDiscordProposalReviewer', () => {
  beforeEach(() => {
    findOneDecrypted.mockReset()
  })

  it('keeps the thread assignee when they can read the inbound message as a recipient', async () => {
    const { em, container } = makeHarness({
      mappingAssignee: ASSIGNEE_ID,
      channelOwner: OWNER_ID,
      recipientUserIds: [ASSIGNEE_ID],
    })

    const reviewer = await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: inboundMessage(),
    })

    expect(reviewer).toBe(ASSIGNEE_ID)
    expect(findOneDecrypted).not.toHaveBeenCalled()
  })

  it('skips an unreadable thread assignee and falls back to the readable channel owner', async () => {
    const { em, container } = makeHarness({
      mappingAssignee: ASSIGNEE_ID,
      conversationAssignee: null,
      channelOwner: OWNER_ID,
      recipientUserIds: [OWNER_ID],
      rbacMessagesViewUserIds: [ASSIGNEE_ID, OWNER_ID],
      channelThreadAccessUserIds: [],
    })

    const reviewer = await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: inboundMessage(),
    })

    expect(reviewer).toBe(OWNER_ID)
  })

  it('tries the conversation assignee before the channel owner when the thread assignee cannot read', async () => {
    const { em, container } = makeHarness({
      mappingAssignee: ASSIGNEE_ID,
      conversationAssignee: CONV_ASSIGNEE_ID,
      channelOwner: OWNER_ID,
      recipientUserIds: [CONV_ASSIGNEE_ID, OWNER_ID],
    })

    const reviewer = await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: inboundMessage(),
    })

    expect(reviewer).toBe(CONV_ASSIGNEE_ID)
  })

  it('accepts an unassigned personal channel owner when channel-thread access and messages.view pass', async () => {
    const { em, container, rbacService, resolveThreadAccess } = makeHarness({
      mappingAssignee: null,
      conversationAssignee: null,
      channelOwner: OWNER_ID,
      recipientUserIds: [],
      rbacMessagesViewUserIds: [OWNER_ID],
      channelThreadAccessUserIds: [OWNER_ID],
    })

    const reviewer = await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: inboundMessage(),
    })

    expect(reviewer).toBe(OWNER_ID)
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      OWNER_ID,
      ['messages.view'],
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(resolveThreadAccess).toHaveBeenCalledTimes(1)
  })

  it('returns null and files a draft when neither assignee nor owner can read the inbound message', async () => {
    const { em, container, commandBus } = makeHarness({
      mappingAssignee: ASSIGNEE_ID,
      conversationAssignee: null,
      channelOwner: OWNER_ID,
      recipientUserIds: [],
      rbacMessagesViewUserIds: [ASSIGNEE_ID],
      channelThreadAccessUserIds: [],
    })

    const result = await fileDiscordReplyProposal({
      em: em as never,
      commandBus: commandBus as never,
      containerCtx: { container },
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      inboundMessage: inboundMessage(),
      externalConversationId: CONVERSATION_ID,
      botUserId: BOT_ID,
      proposedReply: 'Proposed answer',
      summary: 'Summary',
      reason: 'model-requested-review',
    })

    expect(result).toEqual({
      proposalMessageId: 'proposal-1',
      outcome: 'stored',
      reviewerUserId: null,
    })
    const [, args] = commandBus.execute.mock.calls[0]
    expect(args.input.isDraft).toBe(true)
    expect(args.input.recipients).toEqual([])
  })

  it('deduplicates repeated candidates case-insensitively', async () => {
    const { em, container } = makeHarness({
      mappingAssignee: ASSIGNEE_ID.toUpperCase(),
      conversationAssignee: ASSIGNEE_ID.toLowerCase(),
      channelOwner: OWNER_ID,
      recipientUserIds: [OWNER_ID],
    })

    const reviewer = await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: inboundMessage(),
    })

    expect(reviewer).toBe(OWNER_ID)
    const recipientChecks = em.findOne.mock.calls.filter(([entity]) => entity === MessageRecipient)
    expect(recipientChecks).toHaveLength(2)
  })

  it('scopes mapping, conversation, and channel lookups by tenant and organization', async () => {
    const { em, container } = makeHarness({
      mappingAssignee: null,
      conversationAssignee: null,
      channelOwner: null,
    })

    await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: inboundMessage(),
    })

    const mappingCall = em.findOne.mock.calls.find(([entity]) => entity === ChannelThreadMapping)
    const convCall = findOneDecrypted.mock.calls.find(([, entity]) => entity === ExternalConversation)
    const channelCall = findOneDecrypted.mock.calls.find(([, entity]) => entity === CommunicationChannel)

    expect(mappingCall?.[1]).toEqual({
      messageThreadId: THREAD_ID,
      tenantId: TENANT_ID,
      $or: [{ organizationId: ORG_ID }, { organizationId: null }],
    })
    expect(convCall?.[2]).toEqual({
      id: CONVERSATION_ID,
      tenantId: TENANT_ID,
      $or: [{ organizationId: ORG_ID }, { organizationId: null }],
    })
    expect(channelCall?.[2]).toEqual({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      $or: [{ organizationId: ORG_ID }, { organizationId: null }],
      deletedAt: null,
    })
  })

  it('loads the inbound message when read-access fields are omitted and fails closed if missing', async () => {
    const { em, container } = makeHarness({
      mappingAssignee: ASSIGNEE_ID,
      loadedInbound: null,
    })

    const reviewer = await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: { id: MESSAGE_ID, threadId: THREAD_ID },
    })

    expect(reviewer).toBeNull()
    expect(findOneDecrypted).toHaveBeenCalledWith(
      em,
      Message,
      { id: MESSAGE_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('does not widen an internal inbound message via channel-thread access', async () => {
    const { em, container } = makeHarness({
      mappingAssignee: null,
      conversationAssignee: null,
      channelOwner: OWNER_ID,
      recipientUserIds: [],
      rbacMessagesViewUserIds: [OWNER_ID],
      channelThreadAccessUserIds: [OWNER_ID],
    })

    const reviewer = await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: inboundMessage({ visibility: 'internal' }),
    })

    expect(reviewer).toBeNull()
  })

  it('keeps null organization scope when querying mapping, conversation, and channel rows', async () => {
    const { em, container } = makeHarness({
      mappingAssignee: null,
      conversationAssignee: null,
      channelOwner: null,
    })

    await resolveDiscordProposalReviewer({
      em: em as never,
      container,
      scope: { tenantId: TENANT_ID, organizationId: null },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
      inboundMessage: inboundMessage(),
    })

    const mappingCall = em.findOne.mock.calls.find(([entity]) => entity === ChannelThreadMapping)
    const convCall = findOneDecrypted.mock.calls.find(([, entity]) => entity === ExternalConversation)
    const channelCall = findOneDecrypted.mock.calls.find(([, entity]) => entity === CommunicationChannel)

    expect(mappingCall?.[1]).toEqual({
      messageThreadId: THREAD_ID,
      tenantId: TENANT_ID,
      organizationId: null,
    })
    expect(convCall?.[2]).toEqual({
      id: CONVERSATION_ID,
      tenantId: TENANT_ID,
      organizationId: null,
    })
    expect(channelCall?.[2]).toEqual({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: null,
      deletedAt: null,
    })
  })

  it('preserves legacy candidate precedence when container and inboundMessage are omitted', async () => {
    const { em } = makeHarness({
      mappingAssignee: ASSIGNEE_ID,
      channelOwner: OWNER_ID,
    })

    const reviewer = await resolveDiscordProposalReviewer({
      em: em as never,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      channelId: CHANNEL_ID,
      messageThreadId: THREAD_ID,
      externalConversationId: CONVERSATION_ID,
    })

    expect(reviewer).toBe(ASSIGNEE_ID)
  })
})
