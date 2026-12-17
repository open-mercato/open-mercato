import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgresEntityManager } from '@mikro-orm/postgresql'
import { MessageChannelInboxState } from '../data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { resolveChannelInboxPredicate } from './channelThreadWidening'
import { channelInboxWideningClause, type MessagesParticipantScopeDatabase } from './participantScope'
import type { MessageScope } from './routeHelpers'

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
