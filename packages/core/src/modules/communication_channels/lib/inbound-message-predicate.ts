import type { EntityManager } from '@mikro-orm/postgresql'
import type { Expression, SqlBool } from 'kysely'
import { expressionBuilder, sql } from 'kysely'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { InboundMessagePredicate } from '../../messages/lib/participantScope'
import { MessageChannelLink } from '../data/entities'

type InboundMessageDatabase = {
  m: { id: string }
  message_channel_links: {
    message_id: string
    direction: string
    tenant_id: string
    organization_id: string | null
  }
}

export type InboundMessageScope = {
  tenantId: string
  organizationId: string | null
}

/**
 * SQL predicate over `messages as m`: whether the message has an inbound
 * `message_channel_links` row in the caller's scope.
 *
 * Used by `messages` to deny sender-side author privileges (`sent`, `drafts`,
 * `all`, enrichers) to the technical sender of an external/channel message —
 * including legacy inbound messages that predate the `cc:` idempotency key.
 * Exposed through DI as `communicationChannelsBuildInboundMessagePredicate`.
 */
export function buildInboundMessagePredicate(
  _outer: Parameters<InboundMessagePredicate>[0],
  scope: InboundMessageScope,
): Expression<SqlBool> {
  const eb = expressionBuilder<InboundMessageDatabase, 'm'>()
  const organizationId = scope.organizationId ?? null

  return eb.exists(
    eb
      .selectFrom('message_channel_links as mcl_in')
      .select(sql<number>`1`.as('one'))
      .whereRef('mcl_in.message_id', '=', 'm.id')
      .where('mcl_in.direction', '=', 'inbound')
      .where('mcl_in.tenant_id', '=', scope.tenantId)
      .where((cond) =>
        organizationId
          ? cond('mcl_in.organization_id', '=', organizationId)
          : cond('mcl_in.organization_id', 'is', null),
      ),
  )
}

/**
 * Batched lookup returning the subset of `messageIds` that have an inbound
 * `MessageChannelLink` in the caller's tenant/organization scope.
 * Exposed through DI as `communicationChannelsIsInboundMessage`.
 */
export async function findInboundChannelMessageIds(
  em: EntityManager,
  scope: InboundMessageScope,
  messageIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(messageIds.filter((id) => typeof id === 'string' && id.length > 0)))
  if (!scope.tenantId || uniqueIds.length === 0) return new Set()
  const organizationId = scope.organizationId ?? null
  const links = await findWithDecryption(
    em,
    MessageChannelLink,
    {
      messageId: { $in: uniqueIds },
      direction: 'inbound',
      tenantId: scope.tenantId,
      organizationId,
    },
    { fields: ['messageId'] },
    { tenantId: scope.tenantId, organizationId },
  )
  return new Set(links.map((link) => link.messageId))
}

export type BuildInboundMessagePredicateService = typeof buildInboundMessagePredicate
export type FindInboundChannelMessageIdsService = typeof findInboundChannelMessageIds
