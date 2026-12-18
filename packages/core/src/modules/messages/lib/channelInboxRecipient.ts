import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgresEntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { MessageChannelInboxState } from '../data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { hasChannelInboxHub, resolveChannelInboxPredicate } from './channelThreadWidening'
import {
  channelInboxWideningClause,
  type ChannelInboxPredicate,
  type MessagesParticipantScopeDatabase,
} from './participantScope'
import { canUseChannelThreadFallback, type MessageScope } from './routeHelpers'

type ContainerLike = { resolve: <T = unknown>(name: string) => T }

type InboxLookup = [container: ContainerLike, em: EntityManager, scope: MessageScope, messageId: string]
type InboxPreview = Readonly<Pick<MessageChannelInboxState, 'status' | 'readAt'>>
type TenantOrgScope = { tenantId: string; organizationId: string | null }

export type MessagesClearChannelInboxStatesService = {
  clearForThread: (em: EntityManager, scope: TenantOrgScope, threadId: string) => Promise<void>
  clearForMessages: (em: EntityManager, scope: TenantOrgScope, messageIds: string[]) => Promise<void>
  pruneForTenant: (em: EntityManager, container: ContainerLike, tenantId: string, userId?: string) => Promise<void>
}

async function deleteChannelInboxStateForUser(
  em: EntityManager,
  scope: MessageScope,
  messageId?: string,
): Promise<void> {
  if (!scope.userId || !scope.tenantId) return
  if (typeof (em as { nativeDelete?: unknown }).nativeDelete === 'function') {
    await em.nativeDelete(MessageChannelInboxState, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      recipientUserId: scope.userId,
      ...(messageId ? { messageId } : {}),
    })
    return
  }
  const postgresEm = em as PostgresEntityManager
  if (typeof postgresEm.getKysely !== 'function') return
  let query = postgresEm
    .getKysely<MessagesParticipantScopeDatabase>()
    .deleteFrom('message_channel_inbox_states')
    .where('tenant_id', '=', scope.tenantId)
    .where('recipient_user_id', '=', scope.userId)
  query = scope.organizationId
    ? query.where('organization_id', '=', scope.organizationId)
    : query.where('organization_id', 'is', null)
  if (messageId) {
    query = query.where('message_id', '=', messageId)
  }
  await query.execute()
}

export async function clearChannelInboxStatesForThread(
  em: EntityManager,
  scope: TenantOrgScope,
  threadId: string,
): Promise<void> {
  if (!scope.tenantId || !threadId) return
  const postgresEm = em as PostgresEntityManager
  if (typeof postgresEm.getKysely !== 'function') return
  const db = postgresEm.getKysely<MessagesParticipantScopeDatabase>()
  let query = db
    .deleteFrom('message_channel_inbox_states')
    .where('tenant_id', '=', scope.tenantId)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('messages as m')
          .select(sql<number>`1`.as('one'))
          .whereRef('m.id', '=', 'message_channel_inbox_states.message_id')
          .where('m.tenant_id', '=', scope.tenantId)
          .where('m.thread_id', '=', threadId)
          .where((cond) =>
            scope.organizationId
              ? cond('m.organization_id', '=', scope.organizationId)
              : cond('m.organization_id', 'is', null),
          ),
      ),
    )
  query = scope.organizationId
    ? query.where('organization_id', '=', scope.organizationId)
    : query.where('organization_id', 'is', null)
  await query.execute()
}

export async function clearChannelInboxStatesForMessages(
  em: EntityManager,
  scope: TenantOrgScope,
  messageIds: string[],
): Promise<void> {
  if (!scope.tenantId || messageIds.length === 0) return
  if (typeof (em as { nativeDelete?: unknown }).nativeDelete === 'function') {
    await em.nativeDelete(MessageChannelInboxState, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      messageId: { $in: messageIds },
    })
    return
  }
  const postgresEm = em as PostgresEntityManager
  if (typeof postgresEm.getKysely !== 'function') return
  let query = postgresEm
    .getKysely<MessagesParticipantScopeDatabase>()
    .deleteFrom('message_channel_inbox_states')
    .where('tenant_id', '=', scope.tenantId)
    .where('message_id', 'in', messageIds)
  query = scope.organizationId
    ? query.where('organization_id', '=', scope.organizationId)
    : query.where('organization_id', 'is', null)
  await query.execute()
}

export async function pruneIneligibleChannelInboxStates(
  em: EntityManager,
  scope: MessageScope,
  predicate: ChannelInboxPredicate | null,
): Promise<void> {
  if (!scope.userId || !scope.tenantId) return
  if (!predicate) {
    await deleteChannelInboxStateForUser(em, scope)
    return
  }
  const postgresEm = em as PostgresEntityManager
  if (typeof postgresEm.getKysely !== 'function') return
  const db = postgresEm.getKysely<MessagesParticipantScopeDatabase>()
  let query = db
    .deleteFrom('message_channel_inbox_states')
    .where('tenant_id', '=', scope.tenantId)
    .where('recipient_user_id', '=', scope.userId)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('messages as m')
            .select(sql<number>`1`.as('one'))
            .whereRef('m.id', '=', 'message_channel_inbox_states.message_id')
            .where('m.tenant_id', '=', scope.tenantId)
            .where('m.deleted_at', 'is', null)
            .where('m.is_draft', '=', false)
            .where((cond) =>
              scope.organizationId
                ? cond('m.organization_id', '=', scope.organizationId)
                : cond('m.organization_id', 'is', null),
            )
            .where((meb) => channelInboxWideningClause(meb, scope.userId, predicate, 'eligible')),
        ),
      ),
    )
  query = scope.organizationId
    ? query.where('organization_id', '=', scope.organizationId)
    : query.where('organization_id', 'is', null)
  await query.execute()
}

export async function pruneIneligibleChannelInboxStatesForTenant(
  em: EntityManager,
  container: ContainerLike,
  tenantId: string,
  userId?: string,
): Promise<void> {
  if (!tenantId) return
  const postgresEm = em as PostgresEntityManager
  if (typeof postgresEm.getKysely !== 'function') return
  const db = postgresEm.getKysely<MessagesParticipantScopeDatabase>()
  let query = db
    .selectFrom('message_channel_inbox_states')
    .select(['recipient_user_id', 'organization_id'])
    .distinct()
    .where('tenant_id', '=', tenantId)
  if (userId) {
    query = query.where('recipient_user_id', '=', userId)
  }
  const rows = await query.execute()
  for (const row of rows) {
    const rowScope: MessageScope = {
      tenantId,
      organizationId: row.organization_id ?? null,
      userId: row.recipient_user_id,
    }
    const allowed = await canUseChannelThreadFallback({ container }, rowScope)
    if (!allowed) {
      await deleteChannelInboxStateForUser(em, rowScope)
    }
  }
}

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
  if (!hasChannelInboxHub(container)) return null

  const predicate = await resolveChannelInboxPredicate(container, scope)
  if (!predicate) {
    if (typeof (em as { nativeDelete?: unknown }).nativeDelete === 'function') {
      await deleteChannelInboxStateForUser(em, scope, messageId)
    }
    return null
  }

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
  if (!eligible) {
    if (typeof (em as { nativeDelete?: unknown }).nativeDelete === 'function') {
      await deleteChannelInboxStateForUser(em, scope, messageId)
    }
    return null
  }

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
