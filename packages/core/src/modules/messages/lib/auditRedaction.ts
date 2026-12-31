import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import type { ActionLogRedactionProvider } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isRecord } from '@open-mercato/shared/lib/utils'
import { Message, MessageRecipient } from '../data/entities'
import {
  hasChannelThreadReadAccess,
  type ChannelThreadCallerContext,
  type MessageScope,
} from './routeHelpers'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from './channelThreadAccess'

type AuditEntry = Parameters<ActionLogRedactionProvider['loadContext']>[3][number]

const uuid = z.uuid()
const AUTHORITY_BATCH_SIZE = 500
const CHANNEL_LOOKUP_CONCURRENCY = 8

type MessageAuditReadContext = {
  viewerUserId: string | null
  authorEntries: ReadonlySet<AuditEntry>
  nonAuthorEntries: ReadonlySet<AuditEntry>
}

const EMPTY_AUDIT_CONTEXT: MessageAuditReadContext = {
  viewerUserId: null,
  authorEntries: new Set(),
  nonAuthorEntries: new Set(),
}

async function loadReadableEntries(
  em: EntityManager,
  caller: ChannelThreadCallerContext,
  scope: MessageScope,
  entriesByMessageId: ReadonlyMap<string, AuditEntry[]>,
): Promise<MessageAuditReadContext> {
  const messageIds = Array.from(entriesByMessageId.keys())
  const { userId, tenantId, organizationId } = scope
  const channelCandidates = new Map<string, { message: Message; entries: AuditEntry[] }>()
  const authorEntries = new Set<AuditEntry>()
  const nonAuthorEntries = new Set<AuditEntry>()

  for (let offset = 0; offset < messageIds.length; offset += AUTHORITY_BATCH_SIZE) {
    const ids = messageIds.slice(offset, offset + AUTHORITY_BATCH_SIZE)
    const messages = await findWithDecryption(
      em,
      Message,
      { id: { $in: ids }, tenantId, organizationId, deletedAt: null },
      { fields: ['id', 'tenantId', 'organizationId', 'senderUserId', 'visibility', 'isDraft', 'threadId', 'sourceEntityType'] },
      { tenantId, organizationId },
    )
    const recipientIds = messages.filter((message) => message.senderUserId !== userId && !message.isDraft)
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
<<<<<<< HEAD
      if (message.senderUserId === userId) {
        for (const entry of entries) readable.add(entry)
=======
      if (isAuthor(message)) {
        for (const entry of entries) authorEntries.add(entry)
>>>>>>> 9d74be3db1 (fix(messages): hide BCC recipients from non-senders, forwards, and broadcasts (#13961) (#14409))
        continue
      }
      if (message.isDraft) continue

      for (const entry of entries) {
        const snapshots = [entry.snapshotBefore, entry.snapshotAfter].filter((snapshot) => snapshot != null)
        if (snapshots.length === 0) continue
        if (recipientMessageIds.has(message.id) && snapshots.every((snapshot) => wasRecipient(snapshot, message.id, userId))) {
          nonAuthorEntries.add(entry)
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
        for (const entry of entries) nonAuthorEntries.add(entry)
      }
    }))
  }

  return { viewerUserId: userId, authorEntries, nonAuthorEntries }
}

function isHiddenBccRecipient(recipient: unknown, viewerUserId: string | null): boolean {
  if (!isRecord(recipient)) return false
  const role = recipient.recipientType ?? recipient.type
  if (role !== 'bcc') return false
  const recipientUserId = recipient.recipientUserId ?? recipient.userId
  return viewerUserId === null || recipientUserId !== viewerUserId
}

function redactBccRecipientsList(list: unknown[], viewerUserId: string | null): { changed: boolean; value: unknown[] } {
  const filtered = list.filter((item) => !isHiddenBccRecipient(item, viewerUserId))
  return filtered.length === list.length
    ? { changed: false, value: list }
    : { changed: true, value: filtered }
}

function redactBccFromSnapshot<T>(snapshot: T, viewerUserId: string | null): T {
  if (!isRecord(snapshot) || !Array.isArray(snapshot.recipients)) return snapshot
  const result = redactBccRecipientsList(snapshot.recipients, viewerUserId)
  if (!result.changed) return snapshot
  return { ...snapshot, recipients: result.value } as T
}

function redactBccFromChanges(
  changes: Record<string, unknown> | null,
  viewerUserId: string | null,
): Record<string, unknown> | null {
  if (!isRecord(changes)) return changes
  let changed = false
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(changes)) {
    if (key === 'recipients' && Array.isArray(value)) {
      const directList = redactBccRecipientsList(value, viewerUserId)
      if (directList.changed) {
        changed = true
        next[key] = directList.value
        continue
      }
    } else if (key === 'recipients' && isRecord(value)) {
      const fromList = Array.isArray(value.from) ? redactBccRecipientsList(value.from, viewerUserId) : null
      const toList = Array.isArray(value.to) ? redactBccRecipientsList(value.to, viewerUserId) : null
      const oldList = Array.isArray(value.old) ? redactBccRecipientsList(value.old, viewerUserId) : null
      const newList = Array.isArray(value.new) ? redactBccRecipientsList(value.new, viewerUserId) : null
      if (fromList?.changed || toList?.changed || oldList?.changed || newList?.changed) {
        changed = true
        next[key] = {
          ...value,
          ...(fromList ? { from: fromList.value } : {}),
          ...(toList ? { to: toList.value } : {}),
          ...(oldList ? { old: oldList.value } : {}),
          ...(newList ? { new: newList.value } : {}),
        }
        continue
      }
    } else if (key.startsWith('recipients.') && isRecord(value)) {
      const hiddenFrom = isHiddenBccRecipient(value.from, viewerUserId) || isHiddenBccRecipient(value.old, viewerUserId)
      const hiddenTo = isHiddenBccRecipient(value.to, viewerUserId) || isHiddenBccRecipient(value.new, viewerUserId)
      if (hiddenFrom || hiddenTo) {
        changed = true
        continue
      }
    }
    next[key] = value
  }
  return changed ? next : changes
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
): ActionLogRedactionProvider<MessageAuditReadContext> {
  return {
    async loadContext(em, scope, viewerUserId, entries) {
      if (!scope.tenantId || !viewerUserId || !uuid.safeParse(viewerUserId).success) return EMPTY_AUDIT_CONTEXT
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
<<<<<<< HEAD
        getTelemetryRuntime()?.reportError(error, { module: 'messages', code: 'messages.audit_visibility_failed' })
        return new Set()
=======
        reportTelemetryError(error, { module: 'messages', code: 'messages.audit_visibility_failed' })
        return EMPTY_AUDIT_CONTEXT
>>>>>>> 9d74be3db1 (fix(messages): hide BCC recipients from non-senders, forwards, and broadcasts (#13961) (#14409))
      }
    },
    redactEntry(entry, context) {
      if (context.authorEntries.has(entry)) return entry
      if (context.nonAuthorEntries.has(entry)) {
        const snapshotBefore = redactBccFromSnapshot(entry.snapshotBefore, context.viewerUserId)
        const snapshotAfter = redactBccFromSnapshot(entry.snapshotAfter, context.viewerUserId)
        const changesJson = redactBccFromChanges(entry.changesJson, context.viewerUserId)
        if (
          snapshotBefore === entry.snapshotBefore
          && snapshotAfter === entry.snapshotAfter
          && changesJson === entry.changesJson
        ) {
          return entry
        }
        return { ...entry, snapshotBefore, snapshotAfter, changesJson }
      }
      return { ...entry, snapshotBefore: null, snapshotAfter: null, changesJson: null }
    },
  }
}
