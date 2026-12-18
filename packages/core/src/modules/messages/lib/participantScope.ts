import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgresEntityManager } from '@mikro-orm/postgresql'
import { MessageChannelInboxState } from '../data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { canUseChannelThreadFallback, type MessageScope } from './routeHelpers'
import { sql } from 'kysely'
import type { Expression, ExpressionBuilder, Nullable, SelectQueryBuilder, SqlBool } from 'kysely'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from './composeSourceChannelType'

/**
 * Minimal Kysely schema contract the message participant-scope predicate depends
 * on. Both the messages list route (`api/route.ts`) and the
 * `communication_channels.message-channel` response enricher build their access
 * filter from {@link applyMessageParticipantScope}, so a column rename or a change
 * to the visibility rules updates both call sites at once instead of silently
 * desyncing the enricher's security boundary from the list route (#4133, #4099).
 */
export type MessagesParticipantScopeDatabase = {
  messages: {
    id: string
    tenant_id: string
    organization_id: string | null
    sender_user_id: string
    thread_id: string | null
    visibility: string | null
    source_entity_type: string | null
    source_entity_id: string | null
    external_email_hash: string | null
    is_draft: boolean
    type: string
    sent_at: Date | null
    action_data: unknown
    deleted_at: Date | null
  }
  message_channel_inbox_states: {
    tenant_id: string
    organization_id: string | null
    recipient_user_id: string
    archived_at: Date | null
  }
  message_recipients: {
    message_id: string
    recipient_user_id: string
    deleted_at: Date | null
    archived_at: Date | null
    status: string
    read_at: Date | null
  }
  message_objects: {
    message_id: string
  }
  attachments: {
    entity_id: string
    record_id: string
  }
}

type MessagesTable = MessagesParticipantScopeDatabase['messages']
type MessageRecipientsTable = MessagesParticipantScopeDatabase['message_recipients']

type MessagesFrom = MessagesParticipantScopeDatabase & { m: MessagesTable }
type MessagesJoinedFrom = MessagesFrom & { r: Nullable<MessageRecipientsTable> }

/**
 * Channel-inbox predicate (#6106): a SQL condition over the outer `messages as m`
 * row, built by the channels hub through DI (`communicationChannelsBuildChannelInboxPredicate`)
 * and bound to the caller's scope by `resolveChannelInboxPredicate`. It answers
 * "inbound message on an unassigned conversation of a channel the caller may work".
 * `messages` never touches the hub's tables itself.
 */
export type ChannelInboxPredicate = (eb: ExpressionBuilder<MessagesFrom, 'm'>) => Expression<SqlBool>

export function channelInboxStateColumn<Column extends 'status' | 'read_at' | 'archived_at' | 'deleted_at'>(
  userId: string,
  column: Column,
) {
  return sql<MessageRecipientsTable[Column] | null>`(
    select ${sql.ref('state.' + column)} from message_channel_inbox_states as state
    where state.message_id = m.id and state.recipient_user_id = ${userId}
      and state.tenant_id = m.tenant_id and state.organization_id is not distinct from m.organization_id
  )`
}

export function channelInboxWideningClause(
  eb: ExpressionBuilder<MessagesFrom, 'm'>,
  userId: string,
  predicate: ChannelInboxPredicate,
  folder: 'eligible' | 'all' | 'inbox' | 'archived' | 'unread' = 'all',
): Expression<SqlBool> {
  return eb.and([
    eb('m.visibility', '=', 'public'),
    eb('m.source_entity_type', '=', EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE),
    eb.not(
      eb.exists(
        eb
          .selectFrom('message_recipients as rx')
          .select(sql<number>`1`.as('one'))
          .whereRef('rx.message_id', '=', 'm.id')
          .where('rx.recipient_user_id', '=', userId),
      ),
    ),
    predicate(eb),
    ...(folder === 'eligible' ? [] : [eb(channelInboxStateColumn(userId, 'deleted_at'), 'is', null)]),
    ...(folder === 'all' || folder === 'eligible' ? [] : [
      eb(channelInboxStateColumn(userId, 'archived_at'), folder === 'archived' ? 'is not' : 'is', null),
    ]),
    ...(folder === 'unread' ? [
      eb(sql<string>`coalesce(${channelInboxStateColumn(userId, 'status')}, 'unread')`, '=', 'unread'),
    ] : []),
  ])
}

/**
 * Apply the shared message participant-scope predicate to a query already built
 * from `messages as m`. A message is visible to `userId` when they are the
 * sender, a non-deleted recipient, or — when `channelInboxPredicate` is given —
 * the message is a channel-inbox message they may work (see
 * {@link channelInboxWideningClause}). It is the single source of truth — the
 * recipient-visibility boundary cannot drift between the list route and the
 * enricher.
 *
 * Callers that do not resolve a channel-inbox predicate (no `messages.view`, no
 * hub) pass nothing and keep the participant-only rule.
 *
 * Message-level tenant / organization / soft-delete scoping stays with the
 * caller (both call sites already apply it uniformly to every query), but the
 * shared {@link MessagesParticipantScopeDatabase} type keeps those column names
 * coupled at compile time as well.
 */
export function applyMessageParticipantScope<O>(
  query: SelectQueryBuilder<MessagesFrom, 'm', O>,
  userId: string,
  channelInboxPredicate?: ChannelInboxPredicate | null,
): SelectQueryBuilder<MessagesJoinedFrom, 'm' | 'r', O> {
  return query
    .leftJoin('message_recipients as r', (join) =>
      join
        .onRef('m.id', '=', 'r.message_id')
        .on('r.recipient_user_id', '=', userId)
        .on('r.deleted_at', 'is', null),
    )
    .where((eb) => {
      const branches: Expression<SqlBool>[] = [
        eb('m.sender_user_id', '=', userId),
        eb('r.message_id', 'is not', null),
      ]
      if (channelInboxPredicate) {
        branches.push(channelInboxWideningClause(eb, userId, channelInboxPredicate))
      }
      return eb.or(branches)
    })
}

export type ChannelInboxScope = {
  userId: string
  tenantId: string
  organizationId: string | null
}

type BuildChannelInboxPredicate = (
  eb: Parameters<ChannelInboxPredicate>[0],
  scope: { tenantId: string; organizationId: string | null },
  actor: { userId: string | null },
) => ReturnType<ChannelInboxPredicate>

/**
 * The channel-inbox predicate for the caller, or `null` when nothing widens (#6106).
 *
 * `null` unless the caller holds `messages.view` (RBAC, wildcard-aware, never the
 * JWT) — the hub's channel-owner rule grants every shared channel regardless of
 * features, so the feature gate has to come first. A missing hub, or a hub service
 * that is not callable, also reads as `null`: the participant-only rule stays in
 * force.
 *
 * No query runs here. The returned predicate is a SQL fragment the caller embeds in
 * its own query, so there is no thread-id scan, no cap and no per-request lookup.
 */
export async function resolveChannelInboxPredicate(
  container: SoftResolver,
  scope: ChannelInboxScope,
): Promise<ChannelInboxPredicate | null> {
  const callerScope = { userId: scope.userId, tenantId: scope.tenantId, organizationId: scope.organizationId }
  if (!(await canUseChannelThreadFallback({ container }, callerScope))) return null

  const build = tryResolve<BuildChannelInboxPredicate>(container, 'communicationChannelsBuildChannelInboxPredicate')
  if (typeof build !== 'function') return null

  const hubScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const actor = { userId: scope.userId }
  return (eb) => build(eb, hubScope, actor)
}

type ContainerLike = { resolve: <T = unknown>(name: string) => T }

type InboxLookup = [container: ContainerLike, em: EntityManager, scope: MessageScope, messageId: string]
type InboxPreview = Readonly<Pick<MessageChannelInboxState, 'status' | 'readAt'>>

export function ensureChannelInboxRecipient(
  ...args: [...InboxLookup, mode?: 'create' | 'read' | 'undoDelete']
): Promise<MessageChannelInboxState | null>
export function ensureChannelInboxRecipient(
  ...args: [...InboxLookup, mode: 'create' | 'preview']
): Promise<InboxPreview | null>
export async function ensureChannelInboxRecipient(
  container: ContainerLike,
  em: EntityManager,
  scope: MessageScope,
  messageId: string,
  mode: 'create' | 'read' | 'undoDelete' | 'preview' = 'create',
): Promise<MessageChannelInboxState | InboxPreview | null> {
  if (!scope.userId || !scope.tenantId) return null

  const predicate = await resolveChannelInboxPredicate(container, scope)
  if (!predicate) return null

  const postgresEm = em as PostgresEntityManager
  const db = postgresEm.getKysely<MessagesParticipantScopeDatabase>()
  let query = db
    .selectFrom('messages as m')
    .select('m.id')
    .where('m.id', '=', messageId)
    .where('m.tenant_id', '=', scope.tenantId)
    .where('m.deleted_at', 'is', null)
    .where('m.is_draft', '=', false)
  query = scope.organizationId
    ? query.where('m.organization_id', '=', scope.organizationId)
    : query.where('m.organization_id', 'is', null)
  const eligible = await query
    .where((eb) => channelInboxWideningClause(eb, scope.userId, predicate, 'eligible'))
    .executeTakeFirst()
  if (!eligible) return null

  const where = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    messageId,
    recipientUserId: scope.userId,
  }
  const existing = await findOneWithDecryption(postgresEm, MessageChannelInboxState, where, undefined, scope)
  if (existing) return existing.deletedAt && mode !== 'undoDelete' ? null : existing
  if (mode === 'preview') return { status: 'unread', readAt: null }
  if (mode !== 'create') return null

  try {
    const writeEm = em.fork()
    writeEm.persist(writeEm.create(MessageChannelInboxState, { ...where, status: 'unread' }))
    await writeEm.flush()
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
  }

  return findOneWithDecryption(
    postgresEm,
    MessageChannelInboxState,
    { ...where, deletedAt: null },
    undefined,
    scope,
  )
}
