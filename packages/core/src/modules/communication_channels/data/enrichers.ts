import type { EntityManager } from '@mikro-orm/postgresql'
import type { EnricherContext, ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { Message } from '../../messages/data/entities'
import {
  CHANNEL_THREAD_FALLBACK_FEATURE,
  EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
} from '../../messages/lib/channelThreadAccess'
import {
  applyMessageParticipantScope,
  type MessagesParticipantScopeDatabase,
} from '../../messages/lib/participantScope'
import { resolveChannelInboxPredicate } from '../../messages/lib/channelThreadWidening'
import { resolveInboundMessageSqlPredicate } from '../../messages/lib/technicalSender'
import { assertCanAccessChannel, channelOrgScopeWhere } from '../lib/access-control'
import { sanitizeChannelHtml } from '../lib/sanitize-channel-html'
import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
  MessageChannelLink,
  MessageReaction,
} from './entities'

/**
 * Response enrichers for the messages.message entity.
 *
 * The hub declares 2 enrichers; downstream hosts (Messages module's `/api/messages`
 * CRUD route + future provider routes) opt in via `makeCrudRoute({ enrichers: { entityId: 'messages.message' } })`.
 *
 *   - `messageChannelEnricher` → `_channel`, `_channelPayload`, `_channelContact`
 *   - `messageReactionsEnricher` → `_reactions`
 *
 * The channel/payload/contact enrichments were three separate enrichers, each
 * independently issuing its own `MessageChannelLink` `$in` query (and two of them
 * an `ExternalConversation` query) for the same message page. Because the shared
 * enricher runner executes active enrichers sequentially with no per-pass shared
 * context, those lookups were repeated for every page (#3183). They are merged
 * into one batched enricher so the link batch (and the conversation batch) is
 * loaded once per pass, while preserving the public enriched field names:
 *
 *   - `_channel`           → channel metadata + capabilities snapshot
 *   - `_channelPayload`    → channel-native payload (Block Kit / interactive / email MIME / …)
 *   - `_channelContact`    → CRM person preview (email + display name)
 *   - `_reactions`         → grouped emoji counts + users + reactedByMe
 *
 * Per `packages/shared/lib/crud/response-enricher` rules:
 *   - `enrichMany` is implemented for every enricher (N+1 prevention).
 *   - Enriched fields are namespaced with `_channel*` / `_reactions` prefixes.
 *   - Enrichers are read-only; no writes via the EntityManager.
 *   - Each enricher is feature-gated by `communication_channels.view`.
 *   - Each enricher only enriches messages the caller sent or receives
 *     (`loadParticipantMessageIds`); every other record gets the fallback shape.
 */

type MessageRecord = Record<string, unknown> & {
  id: string
  threadId?: string | null
}

type ResolvedCtx = EnricherContext & {
  em: EntityManager
}

function ctxEm(ctx: EnricherContext): EntityManager {
  return ctx.em as EntityManager
}

export type ChannelEnrichment = {
  providerKey: string
  channelType: string
  direction: 'inbound' | 'outbound' | string
  deliveryStatus: string | null
  capabilities: Record<string, unknown> | null
}

export type ChannelPayloadEnrichment = {
  channelContentType: string | null
  channelPayload: Record<string, unknown> | null
  interactiveState: Record<string, unknown> | null
  channelMetadata: Record<string, unknown> | null
  /**
   * Server-sanitized email HTML, safe for `dangerouslySetInnerHTML`. Populated
   * for `email/*` payloads that carry an html body, `null` otherwise. Sanitizing
   * here keeps `sanitize-html` off the client render path.
   */
  sanitizedHtml: string | null
}

export type ChannelContactEnrichment = {
  contactPersonId: string | null
  assignedUserId: string | null
  subject: string | null
}

/**
 * Sanitize channel-supplied email HTML on the server so the client widget never
 * has to pull `sanitize-html` into the browser bundle or run sanitization on the
 * render path. Returns the sanitized HTML for `email/*` payloads that carry an
 * html body, and `null` otherwise. The raw `channelPayload` is left untouched so
 * provider-package widget overrides keep their existing data contract.
 */
function sanitizeEmailPayloadHtml(
  contentType: string | null | undefined,
  payload: Record<string, unknown> | null | undefined,
): string | null {
  if (!contentType || !contentType.startsWith('email/')) return null
  const html = payload?.html
  if (typeof html !== 'string' || html.length === 0) return null
  return sanitizeChannelHtml(html)
}

function normalizeOrganizationId(organizationId: string | null | undefined): string | null {
  return typeof organizationId === 'string' && organizationId.length > 0 ? organizationId : null
}

/**
 * Return the subset of `messageIds` the authenticated user may see channel data
 * for: messages they sent or are a non-deleted recipient of, plus the channel-inbox
 * messages the list route widens to (#6106), scoped to the caller's
 * tenant/organization, mapped to whether the user authored the message. Channel
 * metadata uses this map (redacting BCC for non-authors) and reactions also
 * check the direct thread rule for remaining messages. Fails closed without
 * an authenticated user (#3872, #3834).
 */
async function loadParticipantMessageIds(
  em: EntityManager,
  messageIds: string[],
  ctx: EnricherContext,
): Promise<Map<string, boolean>> {
  const userId = typeof ctx.userId === 'string' && ctx.userId.length > 0 ? ctx.userId : null
  if (!userId || messageIds.length === 0) return new Map()
  const organizationId = normalizeOrganizationId(ctx.organizationId)

  const channelInboxPredicate = isInboxContainer(ctx.container)
    ? await resolveChannelInboxPredicate(ctx.container, { userId, tenantId: ctx.tenantId, organizationId })
    : null
  const inboundMessagePredicate = isInboxContainer(ctx.container)
    ? resolveInboundMessageSqlPredicate(ctx.container, { tenantId: ctx.tenantId, organizationId })
    : null

  const db = em.getKysely<MessagesParticipantScopeDatabase>()
  let participantQuery = applyMessageParticipantScope(
    db.selectFrom('messages as m'),
    userId,
    channelInboxPredicate,
    inboundMessagePredicate,
  )
    .select(['m.id', 'm.sender_user_id'])
    .distinct()
    .where('m.id', 'in', messageIds)
    .where('m.tenant_id', '=', ctx.tenantId)
    .where('m.deleted_at', 'is', null)

  participantQuery = organizationId !== null
    ? participantQuery.where('m.organization_id', '=', organizationId)
    : participantQuery.where('m.organization_id', 'is', null)

  const participantRows = await participantQuery.execute()
  return new Map(participantRows.map((row) => [row.id, row.sender_user_id === userId]))
}

const REDACTED_BCC_METADATA_KEYS = new Set([
  'bcc',
  'accepted',
  'rejected',
  'rejectedtransient',
  'lasterrormetadata',
])

function redactBccValue(value: unknown, insideHeaders = false): unknown {
  if (Array.isArray(value)) {
    const filtered = insideHeaders
      ? value.filter((item) => {
          if (Array.isArray(item) && typeof item[0] === 'string' && item[0].toLowerCase() === 'bcc') return false
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const name = (item as Record<string, unknown>).name
            if (typeof name === 'string' && name.toLowerCase() === 'bcc') return false
          }
          return true
        })
      : value
    return filtered.map((item) => redactBccValue(item, false))
  }
  if (!value || typeof value !== 'object') return value
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !REDACTED_BCC_METADATA_KEYS.has(key.toLowerCase()))
      .map(([key, entryValue]) => [key, redactBccValue(entryValue, key.toLowerCase() === 'headers')]),
  )
}

/** BCC addressees and delivery outcome metadata are visible to the author only; older links and inbound headers/payloads can still carry them. */
export function redactBcc(metadata: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata
  return redactBccValue(metadata) as Record<string, unknown>
}

function isInboxContainer(container: unknown): container is Parameters<typeof resolveChannelInboxPredicate>[0] {
  return typeof container === 'object'
    && container !== null
    && 'resolve' in container
    && typeof container.resolve === 'function'
}

async function canUseChannelThreadFallbackForEnricher(
  ctx: EnricherContext,
  userId: string,
  tenantId: string,
  organizationId: string | null,
): Promise<boolean> {
  if (Array.isArray(ctx.userFeatures)) {
    return authorizeFeatures([CHANNEL_THREAD_FALLBACK_FEATURE], {
      grantedFeatures: ctx.userFeatures,
    })
  }
  try {
    const rbac = (ctx.container as { resolve?: (name: string) => unknown } | undefined)?.resolve?.(
      'rbacService',
    ) as
      | {
          userHasAllFeatures?: (
            userId: string,
            features: string[],
            scope: { tenantId: string | null; organizationId: string | null },
          ) => Promise<boolean>
        }
      | undefined
    if (typeof rbac?.userHasAllFeatures !== 'function') return false
    return await rbac.userHasAllFeatures(userId, [CHANNEL_THREAD_FALLBACK_FEATURE], {
      tenantId,
      organizationId,
    })
  } catch {
    return false
  }
}

/**
 * Return the subset of non-participant `candidateIds` that the authenticated
 * user may read under the canonical Messages channel-thread rule (#10388):
 * `messages.view` + explicitly `public` external-conversation message + every
 * mapped channel live (`deletedAt: null`) and accessible via
 * `assertCanAccessChannel` and not assigned to another operator (mirroring
 * `resolveChannelThreadAccess`).
 *
 * Batched across the page (`$in` queries only) to prevent N+1 lookups.
 */
async function loadChannelReadableMessageIds(
  em: EntityManager,
  candidateIds: string[],
  ctx: EnricherContext,
): Promise<Set<string>> {
  const userId = typeof ctx.userId === 'string' && ctx.userId.length > 0 ? ctx.userId : null
  const tenantId = typeof ctx.tenantId === 'string' && ctx.tenantId.length > 0 ? ctx.tenantId : null
  if (!userId || !tenantId || candidateIds.length === 0) return new Set()
  const organizationId = normalizeOrganizationId(ctx.organizationId)

  if (!(await canUseChannelThreadFallbackForEnricher(ctx, userId, tenantId, organizationId))) {
    return new Set()
  }

  const dscope = { tenantId, organizationId }
  const publicChannelMessages = await findWithDecryption(
    em,
    Message,
    {
      id: { $in: candidateIds },
      tenantId,
      organizationId,
      deletedAt: null,
      isDraft: false,
      visibility: 'public',
      sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
    },
    { fields: ['id', 'threadId'] },
    dscope,
  )
  if (publicChannelMessages.length === 0) return new Set()

  const threadIdByMessageId = new Map<string, string>()
  const threadIds = new Set<string>()
  for (const msg of publicChannelMessages) {
    const threadId = msg.threadId ?? msg.id
    threadIdByMessageId.set(msg.id, threadId)
    threadIds.add(threadId)
  }

  const mappings = await findWithDecryption(
    em,
    ChannelThreadMapping,
    {
      messageThreadId: { $in: Array.from(threadIds) },
      tenantId,
      organizationId,
    },
    undefined,
    dscope,
  )
  if (mappings.length === 0) return new Set()

  const actorUserId = userId.toLowerCase()
  const channelIdsByThreadId = new Map<string, Set<string>>()
  const assignedToOtherThreadIds = new Set<string>()
  const allChannelIds = new Set<string>()
  for (const mapping of mappings) {
    if (mapping.assignedUserId != null && mapping.assignedUserId.toLowerCase() !== actorUserId) {
      assignedToOtherThreadIds.add(mapping.messageThreadId)
    }
    const mappedSet = channelIdsByThreadId.get(mapping.messageThreadId) ?? new Set<string>()
    mappedSet.add(mapping.channelId)
    channelIdsByThreadId.set(mapping.messageThreadId, mappedSet)
    allChannelIds.add(mapping.channelId)
  }

  const channels = await findWithDecryption(
    em,
    CommunicationChannel,
    {
      id: { $in: Array.from(allChannelIds) },
      tenantId,
      ...channelOrgScopeWhere(organizationId),
      deletedAt: null,
    },
    undefined,
    dscope,
  )
  const channelsById = new Map(channels.map((channel) => [channel.id, channel]))

  const accessibleThreadIds = new Set<string>()
  for (const [threadId, mappedChannelIds] of channelIdsByThreadId.entries()) {
    if (mappedChannelIds.size === 0 || assignedToOtherThreadIds.has(threadId)) continue
    let allAccessible = true
    for (const channelId of mappedChannelIds) {
      const channel = channelsById.get(channelId)
      if (!channel) {
        allAccessible = false
        break
      }
      try {
        assertCanAccessChannel(channel, userId, [])
      } catch {
        allAccessible = false
        break
      }
    }
    if (allAccessible) accessibleThreadIds.add(threadId)
  }

  const readable = new Set<string>()
  for (const [messageId, threadId] of threadIdByMessageId.entries()) {
    if (accessibleThreadIds.has(threadId)) readable.add(messageId)
  }
  return readable
}

// ── _channel + _channelPayload + _channelContact ──────────────────────────────

const messageChannelEnricher: ResponseEnricher<
  MessageRecord,
  {
    _channel?: ChannelEnrichment | null
    _channelPayload?: ChannelPayloadEnrichment | null
    _channelContact?: ChannelContactEnrichment | null
  }
> = {
  id: 'communication_channels.message-channel',
  targetEntity: 'messages.message',
  features: ['communication_channels.view'],
  priority: 30,
  timeout: 2000,
  fallback: { _channel: null, _channelPayload: null, _channelContact: null },
  critical: false,

  async enrichOne(record, ctx) {
    const [out] = await this.enrichMany!([record], ctx)
    return out
  },

  async enrichMany(records, ctx) {
    if (records.length === 0) return records
    const messageIds = records.map((r) => r.id)
    const em = ctxEm(ctx)
    const tenantId = ctx.tenantId as string
    const organizationId = ctx.organizationId ?? null
    const dscope = { tenantId, organizationId }

    const participantMessageIdSet = await loadParticipantMessageIds(em, messageIds, ctx)
    if (participantMessageIdSet.size === 0) {
      return records.map((record) => ({
        ...record,
        _channel: null,
        _channelPayload: null,
        _channelContact: null,
      }))
    }
    const participantMessageIds = Array.from(participantMessageIdSet.keys())

    // 1) MessageChannelLink — one bounded `$in` query for the whole page, shared by
    // all three enrichments (channel metadata, channel payload, conversation
    // contact). The result set is already bounded by the `messageId $in messageIds`
    // filter (the host list endpoint caps the page at 100), so no separate row
    // limit is needed.
    const links = await findWithDecryption(
      em,
      MessageChannelLink,
      {
        messageId: { $in: participantMessageIds },
        tenantId,
        organizationId,
      },
      undefined,
      dscope,
    )
    const linksByMessage = new Map<string, MessageChannelLink>()
    for (const link of links) linksByMessage.set(link.messageId, link)

    // 2) ExternalConversation — one query, shared by the channel-capabilities hop and
    // the conversation-contact enrichment.
    const conversationIds = Array.from(
      new Set(
        links
          .map((l) => l.externalConversationId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    )
    const conversationsById = new Map<string, ExternalConversation>()
    if (conversationIds.length > 0) {
      const conversations = await findWithDecryption(
        em,
        ExternalConversation,
        { id: { $in: conversationIds }, tenantId, organizationId },
        undefined,
        dscope,
      )
      for (const conversation of conversations) {
        conversationsById.set(conversation.id, conversation)
      }
    }

    // 3) CommunicationChannel — capabilities snapshot. Resolve by `id` (not
    // `providerKey`): multi-user channels share the same `providerKey` (e.g. two
    // users with Gmail), so a providerKey-keyed map collapses them and returns the
    // wrong owner's capabilities. The hop is `link → ExternalConversation → CommunicationChannel`.
    const channelIds = Array.from(
      new Set(
        Array.from(conversationsById.values())
          .map((conversation) => conversation.channelId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    )
    const channelsById = new Map<string, CommunicationChannel>()
    if (channelIds.length > 0) {
      const channels = await findWithDecryption(
        em,
        CommunicationChannel,
        { id: { $in: channelIds }, tenantId, organizationId, deletedAt: null },
        undefined,
        dscope,
      )
      for (const channel of channels) channelsById.set(channel.id, channel)
    }

    const channelByMessageId = new Map<string, CommunicationChannel>()
    for (const link of links) {
      if (!link.externalConversationId) continue
      const conversation = conversationsById.get(link.externalConversationId)
      if (!conversation) continue
      const channel = conversation.channelId ? channelsById.get(conversation.channelId) : undefined
      if (channel) channelByMessageId.set(link.messageId, channel)
    }

    return records.map((r) => {
      if (!participantMessageIdSet.has(r.id)) {
        return { ...r, _channel: null, _channelPayload: null, _channelContact: null }
      }

      const link = linksByMessage.get(r.id)
      if (!link) {
        return { ...r, _channel: null, _channelPayload: null, _channelContact: null }
      }

      const channel = channelByMessageId.get(r.id)
      const channelEnrichment: ChannelEnrichment = {
        providerKey: link.providerKey,
        channelType: link.channelType,
        direction: link.direction,
        deliveryStatus: link.deliveryStatus ?? null,
        capabilities: (channel?.capabilities as Record<string, unknown> | null) ?? null,
      }

      const isAuthor = participantMessageIdSet.get(r.id) === true && link.direction !== 'inbound'
      const payloadEnrichment: ChannelPayloadEnrichment = {
        channelContentType: link.channelContentType ?? null,
        channelPayload: isAuthor
          ? link.channelPayload ?? null
          : redactBcc(link.channelPayload ?? null),
        interactiveState: link.interactiveState ?? null,
        channelMetadata: isAuthor
          ? link.channelMetadata ?? null
          : redactBcc(link.channelMetadata ?? null),
        sanitizedHtml: sanitizeEmailPayloadHtml(link.channelContentType, link.channelPayload),
      }

      const conversation = link.externalConversationId
        ? conversationsById.get(link.externalConversationId)
        : undefined
      const contactEnrichment: ChannelContactEnrichment | null = conversation
        ? {
            contactPersonId: conversation.contactPersonId ?? null,
            assignedUserId: conversation.assignedUserId ?? null,
            subject: conversation.subject ?? null,
          }
        : null

      return {
        ...r,
        _channel: channelEnrichment,
        _channelPayload: payloadEnrichment,
        _channelContact: contactEnrichment,
      }
    })
  },
}

// ── _reactions ──────────────────────────────────────────────────────────────

const messageReactionsEnricher: ResponseEnricher<
  MessageRecord,
  { _reactions?: ReactionGroup[] }
> = {
  id: 'communication_channels.message-reactions',
  targetEntity: 'messages.message',
  features: ['communication_channels.view'],
  priority: 25,
  timeout: 1500,
  fallback: { _reactions: [] },
  critical: false,

  async enrichOne(record, ctx) {
    const [out] = await this.enrichMany!([record], ctx)
    return out
  },

  async enrichMany(records, ctx) {
    if (records.length === 0) return records
    const messageIds = records.map((r) => r.id)
    const em = ctxEm(ctx)
    const participantMessageIdMap = await loadParticipantMessageIds(em, messageIds, ctx)
    const readableMessageIdSet = new Set<string>(participantMessageIdMap.keys())
    const remainingIds = messageIds.filter((id) => !readableMessageIdSet.has(id))
    if (remainingIds.length > 0) {
      const channelReadableIds = await loadChannelReadableMessageIds(em, remainingIds, ctx)
      for (const id of channelReadableIds) readableMessageIdSet.add(id)
    }
    if (readableMessageIdSet.size === 0) {
      return records.map((r) => ({ ...r, _reactions: [] }))
    }
    const organizationId = normalizeOrganizationId(ctx.organizationId)
    const dscope = { tenantId: ctx.tenantId, organizationId }
    const reactions = await findWithDecryption(
      em,
      MessageReaction,
      {
        messageId: { $in: Array.from(readableMessageIdSet) },
        tenantId: ctx.tenantId,
        organizationId,
      },
      undefined,
      dscope,
    )

    const byMessage = new Map<string, MessageReaction[]>()
    for (const reaction of reactions) {
      const existing = byMessage.get(reaction.messageId) ?? []
      existing.push(reaction)
      byMessage.set(reaction.messageId, existing)
    }

    return records.map((r) => {
      const rows = byMessage.get(r.id) ?? []
      const grouped = groupReactions(rows, ctx.userId)
      return { ...r, _reactions: grouped }
    })
  },
}

export type ReactionGroup = {
  emoji: string
  count: number
  users: Array<{
    userId?: string | null
    externalId?: string | null
    displayName?: string | null
    providerKey?: string | null
  }>
  reactedByMe: boolean
  /**
   * MessageReaction.id of the current user's reaction row, if any. Exposed so
   * the reaction-bar UI can issue
   *   `DELETE /api/communication_channels/messages/{messageId}/reactions/{myReactionId}`
   * when the user toggles their own reaction off. Null when `reactedByMe` is
   * false or the row was added by an external participant (provider-side).
   */
  myReactionId: string | null
}

function groupReactions(rows: MessageReaction[], currentUserId: string): ReactionGroup[] {
  const map = new Map<string, ReactionGroup>()
  for (const row of rows) {
    const key = row.emoji
    if (!map.has(key)) {
      map.set(key, { emoji: key, count: 0, users: [], reactedByMe: false, myReactionId: null })
    }
    const group = map.get(key)!
    group.count += 1
    group.users.push({
      userId: row.reactedByUserId ?? null,
      externalId: row.reactedByExternalId ?? null,
      displayName: row.reactedByDisplayName ?? null,
      providerKey: row.providerKey ?? null,
    })
    if (row.reactedByUserId && row.reactedByUserId === currentUserId) {
      group.reactedByMe = true
      if (!group.myReactionId) group.myReactionId = row.id ?? null
    }
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count)
}

// ── Export ──────────────────────────────────────────────────────────────────

export const enrichers: ResponseEnricher[] = [
  messageChannelEnricher as unknown as ResponseEnricher,
  messageReactionsEnricher as unknown as ResponseEnricher,
]

export default enrichers
