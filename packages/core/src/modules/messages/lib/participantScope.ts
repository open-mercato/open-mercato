import { sql } from 'kysely'
import type { Expression, ExpressionBuilder, Nullable, SelectQueryBuilder, SqlBool } from 'kysely'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from './composeSourceChannelType'
import { SYSTEM_SENDER_USER_ID } from './constants'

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
    idempotency_key: string | null
    external_email_hash: string | null
    is_draft: boolean
    status: string
    scheduled_at: Date | null
    type: string
    sent_at: Date | null
    action_data: unknown
    deleted_at: Date | null
  }
  message_channel_inbox_states: {
    tenant_id: string
    organization_id: string | null
    message_id: string
    recipient_user_id: string
    archived_at: Date | null
  }
  message_recipients: {
    message_id: string
    recipient_user_id: string
    recipient_type: string
    deleted_at: Date | null
    archived_at: Date | null
    status: string
    read_at: Date | null
  }
  message_objects: {
    message_id: string
    action_required: boolean
    action_type: string | null
  }
  message_external_participants: {
    message_id: string
    tenant_id: string
    organization_id: string | null
    email_hash: string
    role: string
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

/**
 * SQL predicate over `messages as m` identifying messages linked as inbound
 * external/channel deliveries (provided through DI by `communication_channels`).
 * Used by {@link buildAuthorSenderClause} to ensure a technical sender never
 * receives author-side visibility (#13873).
 */
export type InboundMessagePredicate = (eb: ExpressionBuilder<MessagesFrom, 'm'>) => Expression<SqlBool>

/**
 * SQL clause matching messages genuinely authored by `userId` (excluding
 * technical senders on external/channel messages and the sentinel system UUID).
 *
 * Uses NULL-safe comparisons so internal messages (`source_entity_type IS NULL`)
 * and operator replies (`idempotency_key IS NULL`) remain visible while every
 * `cc:`-keyed or inbound-linked channel message is excluded (#13873).
 */
export function buildAuthorSenderClause(
  eb: ExpressionBuilder<MessagesFrom, 'm'>,
  userId: string,
  inboundMessagePredicate?: InboundMessagePredicate | null,
): Expression<SqlBool> {
  const conditions: Expression<SqlBool>[] = [
    eb('m.sender_user_id', '=', userId),
    eb('m.sender_user_id', '!=', SYSTEM_SENDER_USER_ID),
    eb.or([
      eb('m.source_entity_type', 'is', null),
      eb('m.source_entity_type', '!=', EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE),
      eb('m.idempotency_key', 'is', null),
      eb.not(eb('m.idempotency_key', 'like', 'cc:%')),
    ]),
  ]
  if (inboundMessagePredicate) {
    conditions.push(eb.not(inboundMessagePredicate(eb)))
  }
  return eb.and(conditions)
}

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
    eb('m.is_draft', '=', false),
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
 * genuine author (excluding technical senders on inbound channel messages), a
 * non-deleted recipient of a non-draft message, or — when `channelInboxPredicate`
 * is given — a non-draft channel-inbox message they may work (see
 * {@link channelInboxWideningClause}). Drafts (including scheduled drafts) are
 * visible to their author only (#13912). It is the single source of truth — the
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
  inboundMessagePredicate?: InboundMessagePredicate | null,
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
        buildAuthorSenderClause(eb, userId, inboundMessagePredicate),
        eb.and([
          eb('r.message_id', 'is not', null),
          eb('m.is_draft', '=', false),
        ]),
      ]
      if (channelInboxPredicate) {
        branches.push(channelInboxWideningClause(eb, userId, channelInboxPredicate))
      }
      return eb.or(branches)
    })
}
