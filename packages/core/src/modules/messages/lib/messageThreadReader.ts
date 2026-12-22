import { QueryOrder, type FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Message } from '../data/entities'

export const MESSAGE_THREAD_READER = 'messageThreadReader'

export const MESSAGE_THREAD_READER_DEFAULT_LIMIT = 200

export type MessageThreadReaderScope = {
  tenantId: string
  organizationId: string | null
}

export type MessageThreadMembership = {
  threadKey: string
  messages: Array<{ id: string; updatedAt: string | null }>
}

export type MessageThreadReader = {
  listThreadMessageIds(
    scope: MessageThreadReaderScope,
    messageId: string,
    options?: { limit?: number },
  ): Promise<MessageThreadMembership | null>
}

function buildScopeFilter(scope: MessageThreadReaderScope): { tenantId: string; organizationId?: string } {
  return scope.organizationId === null
    ? { tenantId: scope.tenantId }
    : { tenantId: scope.tenantId, organizationId: scope.organizationId }
}

function resolveLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return MESSAGE_THREAD_READER_DEFAULT_LIMIT
  const normalized = Math.floor(limit)
  return normalized > 0 ? normalized : MESSAGE_THREAD_READER_DEFAULT_LIMIT
}

function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value !== 'string' || value.length === 0) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

export function createMessageThreadReader(em: EntityManager): MessageThreadReader {
  return {
    async listThreadMessageIds(scope, messageId, options) {
      if (!scope.tenantId || !messageId) return null
      const scopeFilter = buildScopeFilter(scope)
      const anchorFilter: FilterQuery<Message> = { id: messageId, ...scopeFilter }
      const anchor = await findOneWithDecryption(
        em,
        Message,
        anchorFilter,
        { fields: ['id', 'threadId'], disableIdentityMap: true },
        scope,
      )
      if (!anchor) return null

      const threadKey = anchor.threadId ?? anchor.id
      const threadFilter: FilterQuery<Message> = {
        ...scopeFilter,
        $or: [{ threadId: threadKey }, { id: threadKey }],
        deletedAt: null,
        isDraft: false,
      }
      const rows = await findWithDecryption(
        em,
        Message,
        threadFilter,
        {
          fields: ['id', 'updatedAt'],
          orderBy: { sentAt: QueryOrder.DESC_NULLS_FIRST, id: QueryOrder.DESC },
          limit: resolveLimit(options?.limit),
          disableIdentityMap: true,
        },
        scope,
      )

      return {
        threadKey,
        messages: rows.map((row) => ({ id: row.id, updatedAt: toIsoTimestamp(row.updatedAt) })),
      }
    },
  }
}
