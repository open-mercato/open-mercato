import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { ActionLogRedactionProvider } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isRecord } from '@open-mercato/shared/lib/utils'
import { Message, MessageRecipient } from '../data/entities'
import {
  hasChannelThreadReadAccess,
  type ChannelThreadCallerContext,
  type MessageScope,
} from './routeHelpers'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from './channelThreadAccess'
import { resolveTechnicalSenderMessageIds } from './technicalSender'

type AuditEntry = Parameters<ActionLogRedactionProvider['loadContext']>[3][number]

const uuid = z.uuid()
const AUTHORITY_BATCH_SIZE = 500
const CHANNEL_LOOKUP_CONCURRENCY = 8

async function loadReadableEntries(
  em: EntityManager,
  caller: ChannelThreadCallerContext,
  scope: MessageScope,
  entriesByMessageId: ReadonlyMap<string, AuditEntry[]>,
): Promise<ReadonlySet<AuditEntry>> {
  const messageIds = Array.from(entriesByMessageId.keys())
  const { userId, tenantId, organizationId } = scope
  const channelCandidates = new Map<string, { message: Message; entries: AuditEntry[] }>()
  const readable = new Set<AuditEntry>()

  for (let offset = 0; offset < messageIds.length; offset += AUTHORITY_BATCH_SIZE) {
    const ids = messageIds.slice(offset, offset + AUTHORITY_BATCH_SIZE)
    const messages = await findWithDecryption(
      em,
      Message,
      { id: { $in: ids }, tenantId, organizationId, deletedAt: null },
      { fields: ['id', 'tenantId', 'organizationId', 'senderUserId', 'visibility', 'isDraft', 'threadId', 'sourceEntityType', 'idempotencyKey'] },
      { tenantId, organizationId },
    )
    const technicalSenderIds = await resolveTechnicalSenderMessageIds(
      caller.container,
      em,
      scope,
      messages.filter((message) => message.senderUserId === userId),
    )
    const isAuthor = (message: Message) => message.senderUserId === userId && !technicalSenderIds.has(message.id)
    const recipientIds = messages.filter((message) => !isAuthor(message) && !message.isDraft)
      .map((message) => message.id)
    const recipients = recipientIds.length === 0 ? [] : await findWithDecryption(
      em,
      MessageRecipient,
      { messageId: { $in: recipientIds }, recipientUserId: userId, deletedAt: null },
      { fields: ['id', 'messageId'] },
      { tenantId, organizationId },
    )
    const recipientMessageIds = new Set(recipients.map((recipient) => recipient.messageId))

    for (const message of messages) {
      const entries = entriesByMessageId.get(message.id) ?? []
      if (isAuthor(message)) {
        for (const entry of entries) readable.add(entry)
        continue
      }
      if (message.isDraft) continue

      for (const entry of entries) {
        const snapshots = [entry.snapshotBefore, entry.snapshotAfter].filter((snapshot) => snapshot != null)
        if (snapshots.length === 0) continue
        if (recipientMessageIds.has(message.id) && snapshots.every((snapshot) => wasRecipient(snapshot, message.id, userId))) {
          readable.add(entry)
          continue
        }
        if (message.visibility !== 'public' || message.sourceEntityType !== EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE
          || !snapshots.every((snapshot) => wasPublicOnThread(snapshot, message))) continue

        const threadId = message.threadId ?? message.id
        const candidate = channelCandidates.get(threadId) ?? { message, entries: [] }
        candidate.entries.push(entry)
        channelCandidates.set(threadId, candidate)
      }
    }
  }

  const candidates = Array.from(channelCandidates.values())
  for (let offset = 0; offset < candidates.length; offset += CHANNEL_LOOKUP_CONCURRENCY) {
    const batch = candidates.slice(offset, offset + CHANNEL_LOOKUP_CONCURRENCY)
    await Promise.all(batch.map(async ({ message, entries }) => {
      if (await hasChannelThreadReadAccess(caller, scope, message)) {
        for (const entry of entries) readable.add(entry)
      }
    }))
  }

  return readable
}

function wasRecipient(snapshot: unknown, messageId: string, userId: string): boolean {
  if (!isRecord(snapshot) || !isRecord(snapshot.message) || snapshot.message.id !== messageId
    || snapshot.message.isDraft !== false || !Array.isArray(snapshot.recipients)) return false
  return snapshot.recipients.some((recipient: unknown) =>
    isRecord(recipient) && recipient.messageId === messageId
    && recipient.recipientUserId === userId && recipient.deletedAt == null)
}

function wasPublicOnThread(snapshot: unknown, message: Message): boolean {
  if (!isRecord(snapshot) || !isRecord(snapshot.message)) return false
  const savedMessage = snapshot.message
  return savedMessage.id === message.id && savedMessage.visibility === 'public' && savedMessage.isDraft === false
    && savedMessage.sourceEntityType === message.sourceEntityType
    && (savedMessage.threadId ?? savedMessage.id) === (message.threadId ?? message.id)
}

export function createMessageAuditRedactionProvider(
  container: ChannelThreadCallerContext['container'],
): ActionLogRedactionProvider<ReadonlySet<AuditEntry>> {
  return {
    async loadContext(em, scope, viewerUserId, entries) {
      if (!scope.tenantId || !viewerUserId || !uuid.safeParse(viewerUserId).success) return new Set()
      const entriesByMessageId = new Map<string, AuditEntry[]>()
      for (const entry of entries) {
        const resourceId = uuid.safeParse(entry.resourceId)
        if (entry.resourceKind !== 'messages.message' || !resourceId.success
          || entry.tenantId !== scope.tenantId || entry.organizationId !== scope.organizationId) continue
        const batch = entriesByMessageId.get(resourceId.data) ?? []
        batch.push(entry)
        entriesByMessageId.set(resourceId.data, batch)
      }

      try {
        return await loadReadableEntries(em, { container }, { ...scope, userId: viewerUserId }, entriesByMessageId)
      } catch (error) {
        reportTelemetryError(error, { module: 'messages', code: 'messages.audit_visibility_failed' })
        return new Set()
      }
    },
    redactEntry(entry, readable) {
      return readable.has(entry) ? entry : { ...entry, snapshotBefore: null, snapshotAfter: null, changesJson: null }
    },
  }
}
