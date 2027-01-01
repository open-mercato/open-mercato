import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
} from '@open-mercato/core/modules/communication_channels/data/entities'
import { channelOrgScopeWhere } from '@open-mercato/core/modules/communication_channels/lib/access-control'
import { Message } from '@open-mercato/core/modules/messages/data/entities'
import { resolveMessageReadAccess } from '@open-mercato/core/modules/messages/lib/routeHelpers'
import { CHANNEL_DISCORD_AI_PROPOSAL_SOURCE_ENTITY_TYPE } from './ai-proposal-contract'
import { CHANNEL_DISCORD_AI_PROPOSAL_MESSAGE_TYPE } from '../message-types'
import { createDiscordProposalOriginKey } from './ai-proposal-origin'

const logger = createLogger('channel_discord').child({ component: 'ai-proposal' })

export type DiscordProposalScope = { tenantId: string; organizationId: string | null }

export type ReviewerContainer = {
  resolve: <T = unknown>(name: string, options?: { allowUnregistered?: boolean }) => T
}

export type InboundProposalMessage = Pick<Message, 'id' | 'threadId'> &
  Partial<Pick<Message, 'senderUserId' | 'visibility' | 'sourceEntityType'>>

type ReadableInboundMessage = Pick<
  Message,
  'id' | 'senderUserId' | 'visibility' | 'threadId' | 'sourceEntityType'
>

type ReviewerCandidateRole = 'thread_assignee' | 'conversation_assignee' | 'channel_owner'

export type FileDiscordProposalResult = {
  proposalMessageId: string
  /** `'assigned'` went to a human with approve/dismiss actions; `'stored'` is a draft nobody was notified about. */
  outcome: 'assigned' | 'stored'
  reviewerUserId: string | null
}

const MAX_SUBJECT_LENGTH = 200
const MAX_SUMMARY_LENGTH = 500

function hasReadAccessFields(
  message: InboundProposalMessage,
): message is ReadableInboundMessage {
  return (
    message.senderUserId !== undefined &&
    message.visibility !== undefined &&
    message.sourceEntityType !== undefined
  )
}

async function loadReadableInboundMessage(
  em: EntityManager,
  scope: DiscordProposalScope,
  inboundMessage: InboundProposalMessage,
): Promise<ReadableInboundMessage | null> {
  if (hasReadAccessFields(inboundMessage)) return inboundMessage
  return findOneWithDecryption(
    em,
    Message,
    {
      id: inboundMessage.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? scope.tenantId },
  )
}

async function canCandidateReadInboundMessage(params: {
  em: EntityManager
  container: ReviewerContainer
  scope: DiscordProposalScope
  candidateUserId: string
  inboundMessage: ReadableInboundMessage
}): Promise<boolean> {
  const { em, container, scope, candidateUserId, inboundMessage } = params
  const candidateContainer = {
    resolve: <T = unknown>(name: string, options?: { allowUnregistered?: boolean }): T => {
      if (name === 'em') return em as T
      return container.resolve<T>(name, options)
    },
  }
  const access = await resolveMessageReadAccess(
    {
      container: candidateContainer,
      auth: {
        sub: candidateUserId,
        tenantId: scope.tenantId,
        orgId: scope.organizationId ?? null,
      },
    },
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: candidateUserId,
    },
    inboundMessage,
  )
  return access.canRead
}

/**
 * Find the human who should review a proposal for this conversation.
 *
 * Order mirrors what the hub itself does when it decides who an INBOUND channel
 * message is addressed to (`ingest-inbound-message.ts` uses the thread mapping's
 * assignee), then widens to the two other owners a Discord channel can have. It
 * deliberately does not fan out to "everyone with the feature": a proposal is a
 * task for the person who owns the conversation, not a broadcast.
 *
 * When `container` and `inboundMessage` are provided, each candidate is checked
 * against the same `resolveMessageReadAccess` rule that `approve_send` enforces,
 * so the proposal card is never addressed to an operator who would hit 403 on
 * approval. If no candidate can read the inbound message, returns `null` so the
 * caller stores a draft instead of a dead card.
 */
export async function resolveDiscordProposalReviewer(params: {
  em: EntityManager
  scope: DiscordProposalScope
  channelId: string
  messageThreadId: string | null
  externalConversationId: string | null
  container?: ReviewerContainer
  inboundMessage?: InboundProposalMessage
}): Promise<string | null> {
  const {
    em,
    scope,
    channelId,
    messageThreadId,
    externalConversationId,
    container,
    inboundMessage,
  } = params

  const verifyReadAccess = Boolean(container && inboundMessage)
  let readableInboundLoaded = false
  let readableInbound: ReadableInboundMessage | null = null
  const seen = new Set<string>()
  const orgScope = channelOrgScopeWhere(scope.organizationId)

  const acceptCandidate = async (
    rawUserId: string | null | undefined,
    candidateRole: ReviewerCandidateRole,
  ): Promise<string | null> => {
    const candidateUserId = rawUserId?.trim() || null
    if (!candidateUserId) return null
    const dedupKey = candidateUserId.toLowerCase()
    if (seen.has(dedupKey)) return null
    seen.add(dedupKey)

    if (!verifyReadAccess || !container || !inboundMessage) {
      return candidateUserId
    }
    if (!readableInboundLoaded) {
      readableInboundLoaded = true
      readableInbound = await loadReadableInboundMessage(em, scope, inboundMessage)
      if (!readableInbound) {
        logger.warn(
          'Skipping Discord AI reply proposal reviewer selection because the inbound message could not be loaded in scope',
          { channelId, inboundMessageId: inboundMessage.id },
        )
      }
    }
    if (!readableInbound) return null

    const canRead = await canCandidateReadInboundMessage({
      em,
      container,
      scope,
      candidateUserId,
      inboundMessage: readableInbound,
    })
    if (canRead) return candidateUserId

    logger.info(
      'Skipping Discord AI reply proposal reviewer candidate who cannot read the inbound message',
      { channelId, candidateRole },
    )
    return null
  }

  if (messageThreadId) {
    const mapping = await em.findOne(ChannelThreadMapping, {
      messageThreadId,
      tenantId: scope.tenantId,
      ...orgScope,
    })
    const accepted = await acceptCandidate(mapping?.assignedUserId, 'thread_assignee')
    if (accepted) return accepted
  }

  if (externalConversationId) {
    const conversation = await findOneWithDecryption(
      em,
      ExternalConversation,
      {
        id: externalConversationId,
        tenantId: scope.tenantId,
        ...orgScope,
      },
      { fields: ['id', 'assignedUserId'] },
      { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
    )
    const accepted = await acceptCandidate(conversation?.assignedUserId, 'conversation_assignee')
    if (accepted) return accepted
  }

  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id: channelId,
      tenantId: scope.tenantId,
      ...orgScope,
      deletedAt: null,
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? scope.tenantId },
  )
  return acceptCandidate(channel?.userId, 'channel_owner')
}

/**
 * File the `complex`-tier proposal (SPEC 2026-06-19 § AI bot wiring step 5,
 * issue #4778). This is what replaced "log a line and return".
 *
 * Two shapes, one helper:
 *
 * - A reviewer resolves → an INTERNAL message addressed to them, carrying the
 *   drafted reply as its body and the approve/dismiss actions declared by
 *   `message-types.ts`. Approving dispatches
 *   `channel_discord.ai_reply_proposal.approve`, which composes the public reply
 *   through the same hub path the easy tier uses.
 * - No reviewer resolves (an unassigned tenant-scoped channel — the same case
 *   where the hub files the inbound message with no recipient either) → the
 *   proposal is stored as a DRAFT so the text is not lost, and the fact that
 *   nobody was notified is logged. Assigning the conversation is the operator
 *   action that turns future proposals into approval cards.
 *
 * Neither shape can reach Discord on its own: a draft emits no
 * `messages.message.sent`, and the internal message is `visibility: 'internal'`,
 * which the hub's outbound bridge does not deliver. Only the approve command
 * sends, and only a human can call it.
 */
export async function fileDiscordReplyProposal(params: {
  em: EntityManager
  commandBus: CommandBus
  containerCtx: unknown
  scope: DiscordProposalScope
  channelId: string
  inboundMessage: Pick<Message, 'id' | 'type' | 'subject' | 'threadId'> &
    Partial<Pick<Message, 'senderUserId' | 'visibility' | 'sourceEntityType'>>
  externalConversationId: string | null
  botUserId: string
  proposedReply: string
  summary: string
  reason: string
}): Promise<FileDiscordProposalResult> {
  const {
    em,
    commandBus,
    containerCtx,
    scope,
    channelId,
    inboundMessage,
    externalConversationId,
    botUserId,
    proposedReply,
    summary,
    reason,
  } = params

  const container = (containerCtx as { container?: ReviewerContainer } | null | undefined)?.container
  const reviewerUserId = await resolveDiscordProposalReviewer({
    em,
    scope,
    channelId,
    messageThreadId: inboundMessage.threadId ?? inboundMessage.id,
    externalConversationId,
    container,
    inboundMessage,
  })

  const subject = summary.trim().slice(0, MAX_SUBJECT_LENGTH) || 'Proposed Discord reply'

  const composeInput = {
    type: CHANNEL_DISCORD_AI_PROPOSAL_MESSAGE_TYPE,
    visibility: 'internal' as const,
    sourceEntityType: CHANNEL_DISCORD_AI_PROPOSAL_SOURCE_ENTITY_TYPE,
    sourceEntityId: inboundMessage.id,
    recipients: reviewerUserId ? [{ userId: reviewerUserId, type: 'to' as const }] : [],
    subject,
    body: proposedReply,
    bodyFormat: 'markdown' as const,
    priority: 'normal' as const,
    sendViaEmail: false,
    // A draft when there is nobody to address it to — the compose validator only
    // requires a recipient for a message that is actually being delivered.
    isDraft: !reviewerUserId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: botUserId,
  }

  const trustedComposeInput = {
    ...composeInput,
    idempotencyKey: createDiscordProposalOriginKey({ ...composeInput, senderUserId: botUserId }),
  }
  const composeResult = await commandBus.execute<typeof trustedComposeInput, { id: string }>(
    'messages.messages.compose',
    {
      input: trustedComposeInput,
      ctx: containerCtx as never,
    },
  )

  const outcome: FileDiscordProposalResult['outcome'] = reviewerUserId ? 'assigned' : 'stored'
  if (outcome === 'stored') {
    logger.info(
      'Filed a Discord AI reply proposal with no reviewer — assign the conversation to get approval cards',
      { channelId, reason, proposalMessageId: composeResult.result.id },
    )
  } else {
    logger.info('Filed a Discord AI reply proposal for review', {
      channelId,
      reason,
      proposalMessageId: composeResult.result.id,
    })
  }

  return {
    proposalMessageId: composeResult.result.id,
    outcome,
    reviewerUserId,
  }
}

export { MAX_SUMMARY_LENGTH }
