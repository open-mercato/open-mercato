import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { ElevenLabsAgentBinding, ElevenLabsConversation, ElevenLabsWebhookReceipt } from '../../data/entities'

/**
 * Read model of conversations for the backend (list, detail, binding panel, customer widget). Never
 * returns `context` (encrypted personal data) or invitee references; transcripts are read through
 * `phone_calls` and tool calls through the AO run, each behind its own feature.
 */

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null)

export const conversationItemSchema = z.object({
  id: z.string().uuid(),
  bindingId: z.string().uuid(),
  bindingName: z.string().nullable(),
  bindingKey: z.string().nullable(),
  status: z.string(),
  outcome: z.string().nullable(),
  channel: z.string(),
  subjectEntityType: z.string().nullable(),
  subjectId: z.string().nullable(),
  agentRunId: z.string().nullable(),
  phoneCallId: z.string().nullable(),
  remoteConversationId: z.string().nullable(),
  lastError: z.string().nullable(),
  requestedAt: z.string().nullable(),
  answeredAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  deadlineAt: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
})
export type ConversationItem = z.infer<typeof conversationItemSchema>

export const conversationReceiptSchema = z.object({
  eventType: z.string(),
  status: z.string(),
  receivedAt: z.string().nullable(),
  processedAt: z.string().nullable(),
})

export const conversationListQuerySchema = z.object({
  bindingId: z.string().uuid().optional(),
  subjectId: z.string().uuid().optional(),
  agentRunId: z.string().uuid().optional(),
  status: z.string().regex(/^[a-z_]{1,30}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})
export type ConversationListQuery = z.infer<typeof conversationListQuerySchema>

type BindingLabel = { name: string; key: string }

export function serializeConversation(conversation: ElevenLabsConversation, binding: BindingLabel | null): ConversationItem {
  return {
    id: conversation.id,
    bindingId: conversation.bindingId,
    bindingName: binding?.name ?? null,
    bindingKey: binding?.key ?? null,
    status: conversation.status,
    outcome: conversation.outcome ?? null,
    channel: conversation.channel,
    subjectEntityType: conversation.subjectEntityType ?? null,
    subjectId: conversation.subjectId ?? null,
    agentRunId: conversation.agentRunId ?? null,
    phoneCallId: conversation.phoneCallId ?? null,
    remoteConversationId: conversation.remoteConversationId ?? null,
    lastError: conversation.lastError ?? null,
    requestedAt: iso(conversation.requestedAt),
    answeredAt: iso(conversation.answeredAt),
    endedAt: iso(conversation.endedAt),
    deadlineAt: iso(conversation.deadlineAt),
    createdAt: iso(conversation.createdAt),
    updatedAt: iso(conversation.updatedAt),
  }
}

const LIST_FIELDS = [
  'id', 'tenantId', 'organizationId', 'bindingId', 'status', 'outcome', 'channel', 'subjectEntityType', 'subjectId',
  'agentRunId', 'phoneCallId', 'remoteConversationId', 'lastError', 'requestedAt', 'answeredAt', 'endedAt',
  'deadlineAt', 'createdAt', 'updatedAt',
] as const

async function loadBindingLabels(em: EntityManager, scope: IntegrationScope, ids: string[]): Promise<Map<string, BindingLabel>> {
  if (ids.length === 0) return new Map()
  const bindings = await findWithDecryption(
    em,
    ElevenLabsAgentBinding,
    { id: { $in: ids }, ...scope },
    { fields: ['id', 'name', 'key'] },
    scope,
  )
  return new Map(bindings.map((binding) => [binding.id, { name: binding.name, key: binding.key }]))
}

export async function listConversations(
  em: EntityManager,
  scope: IntegrationScope,
  query: ConversationListQuery,
): Promise<{ items: ConversationItem[]; total: number; page: number; pageSize: number; totalPages: number }> {
  const where: FilterQuery<ElevenLabsConversation> = { ...scope }
  if (query.bindingId) where.bindingId = query.bindingId
  if (query.subjectId) where.subjectId = query.subjectId
  if (query.agentRunId) where.agentRunId = query.agentRunId
  if (query.status) where.status = query.status as ElevenLabsConversation['status']
  const [rows, total] = await Promise.all([
    findWithDecryption(
      em,
      ElevenLabsConversation,
      where,
      {
        fields: [...LIST_FIELDS],
        orderBy: { createdAt: 'desc' },
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      },
      scope,
    ),
    em.count(ElevenLabsConversation, where),
  ])
  const labels = await loadBindingLabels(em, scope, [...new Set(rows.map((row) => row.bindingId))])
  return {
    items: rows.map((row) => serializeConversation(row, labels.get(row.bindingId) ?? null)),
    total,
    page: query.page,
    pageSize: query.pageSize,
    totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
  }
}

export async function loadConversationDetail(
  em: EntityManager,
  scope: IntegrationScope,
  id: string,
): Promise<{ conversation: ConversationItem; receipts: Array<z.infer<typeof conversationReceiptSchema>> } | null> {
  const [row] = await findWithDecryption(em, ElevenLabsConversation, { id, ...scope }, { fields: [...LIST_FIELDS], limit: 1 }, scope)
  if (!row) return null
  const labels = await loadBindingLabels(em, scope, [row.bindingId])
  const receipts = row.remoteConversationId
    ? await findWithDecryption(
        em,
        ElevenLabsWebhookReceipt,
        { remoteConversationId: row.remoteConversationId, ...scope },
        { orderBy: { receivedAt: 'asc' } },
        scope,
      )
    : []
  return {
    conversation: serializeConversation(row, labels.get(row.bindingId) ?? null),
    receipts: receipts.map((receipt) => ({
      eventType: receipt.eventType,
      status: receipt.status,
      receivedAt: iso(receipt.receivedAt),
      processedAt: iso(receipt.processedAt),
    })),
  }
}
