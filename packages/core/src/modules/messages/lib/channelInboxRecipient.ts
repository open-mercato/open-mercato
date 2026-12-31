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
  clearForThreads?: (em: EntityManager, scope: TenantOrgScope, threadIds: string[]) => Promise<void>
  clearForMessages: (em: EntityManager, scope: TenantOrgScope, messageIds: string[]) => Promise<void>
  pruneForTenant: (em: EntityManager, container: ContainerLike, tenantId: string, userId?: string) => Promise<void>
}

async function deleteChannelInboxStatesForUsers(
  em: EntityManager,
  scope: TenantOrgScope,
  userIds: string[],
  messageId?: string,
): Promise<void> {
  if (!scope.tenantId || userIds.length === 0) return
  if (typeof (em as { nativeDelete?: unknown }).nativeDelete === 'function') {
    await em.nativeDelete(MessageChannelInboxState, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      recipientUserId: userIds.length === 1 ? userIds[0] : { $in: userIds },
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
  query = userIds.length === 1
    ? query.where('recipient_user_id', '=', userIds[0])
    : query.where('recipient_user_id', 'in', userIds)
  query = scope.organizationId
    ? query.where('organization_id', '=', scope.organizationId)
    : query.where('organization_id', 'is', null)
  if (messageId) {
    query = query.where('message_id', '=', messageId)
  }
  await query.execute()
}

async function deleteChannelInboxStateForUser(
  em: EntityManager,
  scope: MessageScope,
  messageId?: string,
): Promise<void> {
  if (!scope.userId || !scope.tenantId) return
  await deleteChannelInboxStatesForUsers(
    em,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    [scope.userId],
    messageId,
  )
}

export async function clearChannelInboxStatesForThreads(
  em: EntityManager,
  scope: TenantOrgScope,
  threadIds: string[],
): Promise<void> {
  const uniqueThreadIds = Array.from(new Set(threadIds.filter((id) => typeof id === 'string' && id.length > 0)))
  if (!scope.tenantId || uniqueThreadIds.length === 0) return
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
          .where((cond) =>
            uniqueThreadIds.length === 1
              ? cond('m.thread_id', '=', uniqueThreadIds[0])
              : cond('m.thread_id', 'in', uniqueThreadIds),
          )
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

export async function clearChannelInboxStatesForThread(
  em: EntityManager,
  scope: TenantOrgScope,
  threadId: string,
): Promise<void> {
  if (!scope.tenantId || !threadId) return
  await clearChannelInboxStatesForThreads(em, scope, [threadId])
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
  const disallowedUsersByOrg = new Map<string | null, Set<string>>()
  for (const row of rows) {
    const rowScope: MessageScope = {
      tenantId,
      organizationId: row.organization_id ?? null,
      userId: row.recipient_user_id,
    }
    const allowed = await canUseChannelThreadFallback({ container }, rowScope)
    if (!allowed) {
      const orgId = rowScope.organizationId
      const users = disallowedUsersByOrg.get(orgId) ?? new Set<string>()
      users.add(rowScope.userId)
      disallowedUsersByOrg.set(orgId, users)
    }
  }
  for (const [orgId, users] of disallowedUsersByOrg.entries()) {
    await deleteChannelInboxStatesForUsers(
      em,
      { tenantId, organizationId: orgId },
      Array.from(users),
    )
  }
}

export async function isChannelInboxRecipientEligible(
  container: ContainerLike,
  em: EntityManager,
  scope: MessageScope,
  messageId: string,
): Promise<boolean> {
  if (!scope.userId || !scope.tenantId) return false
  if (!hasChannelInboxHub(container)) return false

  const predicate = await resolveChannelInboxPredicate(container, scope)
  if (!predicate) return false

  const postgresEm = em as PostgresEntityManager
  if (typeof postgresEm.getKysely !== 'function') return false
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
  return Boolean(eligible)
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
