import type { Expression, SqlBool } from 'kysely'
import { expressionBuilder, sql } from 'kysely'
import type { ChannelInboxPredicate } from '../../messages/lib/participantScope'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { assertCanAccessChannel, channelOrgScopeWhere } from './access-control'
import { ChannelThreadMapping, CommunicationChannel } from '../data/entities'

const logger = createLogger('communication_channels').child({ component: 'channel-thread-access' })

export type ChannelThreadScope = {
  tenantId: string
  organizationId: string | null
}

export type ChannelThreadReference = {
  /** `messages.message.thread_id` of the thread the caller is acting on. */
  messageThreadId?: string | null
  /** `ExternalConversation.id`, as carried by a message's `sourceEntityId`. */
  externalConversationId?: string | null
}

export type ChannelThreadActor = {
  userId: string | null
  features: string[]
}

export type ChannelThreadAccess = {
  messageThreadId: string
  externalConversationId: string
  channelId: string
  channelType: string
  /** Whether {@link ChannelThreadActor} may act on the channel behind this thread. */
  canAccess: boolean
}

/**
 * Resolve the channel behind a message thread and decide whether the caller may
 * act on it (#5535).
 *
 * An inbound channel message has a synthetic sender (the channel system user)
 * and, when the conversation is unassigned, no `message_recipients` row at all.
 * The `messages` module's sender-or-recipient predicate therefore denies every
 * operator on such a thread, including a tenant admin — the participant test
 * asks a question that a thread whose correspondent is not a platform user
 * cannot answer. For those threads the authorization that actually applies is
 * this module's own channel access rule, so `messages` resolves this facade
 * from DI (mirroring `communicationChannelsResolveChannelType`) instead of
 * reaching into these entities.
 *
 * Thread-wide access requires access to every mapped channel. An explicit
 * external conversation resolves its own channel. Both checks reuse
 * {@link assertCanAccessChannel}, including its owner-only mailbox policy.
 * Returns `null` when no mapped channel resolves in scope.
 *
 * Always tenant/organization scoped: a thread that does not resolve inside the
 * caller's scope reads as not channel-linked rather than being looked up
 * globally.
 */
export async function resolveChannelThreadAccess(
  container: AppContainer,
  scope: ChannelThreadScope,
  reference: ChannelThreadReference,
  actor: ChannelThreadActor,
): Promise<ChannelThreadAccess | null> {
  const messageThreadId = reference.messageThreadId ?? null
  const externalConversationId = reference.externalConversationId ?? null
  if (!messageThreadId && !externalConversationId) return null

  const em = (container.resolve('em') as EntityManager).fork()
  const dscope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }
  const baseFilter = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }

  const mappings = await findWithDecryption(
    em,
    ChannelThreadMapping,
    messageThreadId ? { messageThreadId, ...baseFilter } : { externalConversationId, ...baseFilter },
    { orderBy: { createdAt: 'ASC', id: 'ASC' } },
    dscope,
  )
  if (mappings.length === 0) return null

  const channelIds = [...new Set(mappings.map((mapping) => mapping.channelId))]
  const channels = await findWithDecryption(
    em,
    CommunicationChannel,
    {
      id: { $in: channelIds },
      tenantId: scope.tenantId,
      ...channelOrgScopeWhere(scope.organizationId),
      deletedAt: null,
    },
    undefined,
    dscope,
  )
  const channelsById = new Map(channels.map((channel) => [channel.id, channel]))
  const mapping = mappings.find((candidate) => channelsById.has(candidate.channelId))
  const channel = mapping && channelsById.get(mapping.channelId)
  if (!mapping || !channel) return null

  let canAccess = channelsById.size === channelIds.length
  try {
    for (const mappedChannel of channelsById.values()) {
      assertCanAccessChannel(mappedChannel, actor.userId, actor.features)
    }
  } catch {
    canAccess = false
  }

  return {
    messageThreadId: mapping.messageThreadId,
    externalConversationId: mapping.externalConversationId,
    channelId: mapping.channelId,
    channelType: channel.channelType,
    canAccess,
  }
}

/**
 * By default, never throws: a lookup failure degrades to "not
 * channel-linked", which leaves the caller on its pre-existing rule. For the
 * reply guard that is the fail-closed answer — the participant test still
 * applies and a transient database error cannot widen access. Callers that
 * allow an internal thread must opt into `throwOnError` and deny the error.
 */
export async function resolveChannelThreadAccessSafely(
  container: AppContainer,
  scope: ChannelThreadScope,
  reference: ChannelThreadReference,
  actor: ChannelThreadActor,
  options?: { throwOnError?: boolean },
): Promise<ChannelThreadAccess | null> {
  try {
    return await resolveChannelThreadAccess(container, scope, reference, actor)
  } catch (err) {
    if (options?.throwOnError) throw err
    logger.warn('channel thread access resolution failed, treating the thread as internal', { err })
    return null
  }
}

/** DI service type for cross-module callers (resolve `communicationChannelsResolveChannelThreadAccess`). */
export type ResolveChannelThreadAccessService = typeof resolveChannelThreadAccessSafely

type ChannelInboxDatabase = {
  m: { id: string; thread_id: string | null }
  message_channel_links: {
    message_id: string
    external_conversation_id: string | null
    direction: string
    tenant_id: string
    organization_id: string | null
  }
  channel_thread_mappings: {
    external_conversation_id: string
    message_thread_id: string
    channel_id: string
    tenant_id: string
    organization_id: string | null
    assigned_user_id: string | null
  }
  external_conversations: {
    id: string
    channel_id: string
    tenant_id: string
    organization_id: string | null
  }
  communication_channels: {
    id: string
    tenant_id: string
    organization_id: string | null
    user_id: string | null
    deleted_at: Date | null
  }
}

export type ChannelInboxScope = {
  tenantId: string
  organizationId: string | null
}

export type ChannelInboxActor = {
  userId: string | null
}

/**
 * SQL predicate over the outer `messages as m` row: "this is a customer message on
 * an unassigned conversation of a channel the actor may work" (#6106).
 *
 * The `messages` inbox list widens its participant rule with this predicate instead
 * of collecting thread ids, so there is no scan, no cap and nothing to truncate. It
 * is the list-shaped counterpart of {@link resolveChannelThreadAccess}, and it is
 * deliberately never wider than that facade:
 *
 *   - **Inbound only** — the message carries an inbound `message_channel_links` row.
 *     An operator's own reply, a `send-as-user` message and an internal note have no
 *     inbound link and never match.
 *   - **Unassigned only** — the thread mapping has `assigned_user_id IS NULL`. A
 *     conversation routed to a colleague stays on that colleague's recipient row.
 *   - **Channel-owner rule** — the channel is live in the caller's scope and is
 *     either shared (`user_id IS NULL`) or owned by the actor. Every mailbox
 *     mapped to the thread must satisfy this rule (#10852). This mirrors
 *     {@link assertCanAccessChannel} and {@link channelOwnerScopeWhere}; a personal
 *     mailbox of someone else never matches.
 *   - Tenant and organization scoped exactly like `resolveChannelThreadAccess`
 *     (mapping: the caller's organization; channel: the organization or tenant-wide).
 *
 * Callers own the `messages`-side conditions (`visibility`, `source_entity_type`,
 * the actor having no recipient row) and the `messages.view` RBAC gate: the channel
 * owner rule grants every shared channel regardless of features.
 *
 * The outer message MUST be aliased `m` (columns `m.id`, `m.thread_id`).
 * Exposed through DI as `communicationChannelsBuildChannelInboxPredicate`.
 */
export function buildChannelInboxPredicate(
  _outer: Parameters<ChannelInboxPredicate>[0],
  scope: ChannelInboxScope,
  actor: ChannelInboxActor,
): Expression<SqlBool> {
  const eb = expressionBuilder<ChannelInboxDatabase, 'm'>()
  const organizationId = scope.organizationId ?? null

  const inaccessibleMapping = eb
    .selectFrom('channel_thread_mappings as mapped')
    .leftJoin('communication_channels as cc', (join) => join
      .onRef('cc.id', '=', 'mapped.channel_id')
      .onRef('cc.tenant_id', '=', 'mapped.tenant_id')
      .on('cc.deleted_at', 'is', null)
      .on((cond) => organizationId
        ? cond.or([cond('cc.organization_id', '=', organizationId), cond('cc.organization_id', 'is', null)])
        : cond('cc.organization_id', 'is', null))
      .on((cond) => actor.userId
        ? cond.or([cond('cc.user_id', 'is', null), cond('cc.user_id', '=', actor.userId)])
        : cond('cc.user_id', 'is', null)))
    .select('mapped.channel_id')
    .whereRef('mapped.message_thread_id', '=', 'm.thread_id')
    .where('mapped.tenant_id', '=', scope.tenantId)
    .where('mapped.organization_id', organizationId ? '=' : 'is', organizationId)
    .where('cc.id', 'is', null)

  return eb.exists(
    eb
      .selectFrom('message_channel_links as mcl')
      .innerJoin('channel_thread_mappings as ctm', (join) => join
        .onRef('ctm.external_conversation_id', '=', 'mcl.external_conversation_id')
        .onRef('ctm.tenant_id', '=', 'mcl.tenant_id'))
      .innerJoin('external_conversations as ec', (join) => join
        .onRef('ec.id', '=', 'mcl.external_conversation_id')
        .onRef('ec.channel_id', '=', 'ctm.channel_id')
        .onRef('ec.tenant_id', '=', 'ctm.tenant_id'))
      .select(sql<number>`1`.as('one'))
      .whereRef('mcl.message_id', '=', 'm.id')
      .whereRef('ctm.message_thread_id', '=', 'm.thread_id')
      .where('mcl.direction', '=', 'inbound')
      .where('mcl.tenant_id', '=', scope.tenantId)
      .where('ctm.tenant_id', '=', scope.tenantId)
      .where('ec.tenant_id', '=', scope.tenantId)
      .where((cond) =>
        organizationId
          ? cond('mcl.organization_id', '=', organizationId)
          : cond('mcl.organization_id', 'is', null),
      )
      .where((cond) =>
        organizationId
          ? cond('ctm.organization_id', '=', organizationId)
          : cond('ctm.organization_id', 'is', null),
      )
      .where((cond) =>
        organizationId
          ? cond('ec.organization_id', '=', organizationId)
          : cond('ec.organization_id', 'is', null),
      )
      .where('ctm.assigned_user_id', 'is', null)
      .where(eb.not(eb.exists(inaccessibleMapping))),
  )
}

/** DI service type for cross-module callers (resolve `communicationChannelsBuildChannelInboxPredicate`). */
export type BuildChannelInboxPredicateService = typeof buildChannelInboxPredicate
