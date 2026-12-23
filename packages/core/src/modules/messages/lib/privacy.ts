import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  Message,
  MessageAccessToken,
  MessageConfirmation,
  MessageExternalParticipant,
  MessageObject,
  MessageRecipient,
  MessageChannelInboxState,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

function isInboundExternalMessage(message: Message): boolean {
  if (message.sourceEntityType === 'inbox_ops:inbox_email') return true
  if (message.type.toLowerCase().includes('inbound')) return true
  if (!message.sendViaEmail && !message.externalEmailSentAt) return true
  return false
}

export type MessagesPrivacyService = {
  clearBySource(
    scope: PrivacyScope,
    sourceEntityType: string,
    sourceIds: readonly string[],
  ): Promise<PrivacyRecordRef[]>
}

export function createMessagesPrivacyService(em: EntityManager): MessagesPrivacyService {
  return {
    async clearBySource(
      scope: PrivacyScope,
      sourceEntityType: string,
      sourceIds: readonly string[],
    ): Promise<PrivacyRecordRef[]> {
      if (!scope.tenantId || !sourceEntityType) return []
      const validIds = Array.from(new Set(sourceIds.filter((id) => UUID_RE.test(id))))
      if (validIds.length === 0) return []

      const base = scopeWhere(scope)
      const messages = await findWithDecryption(em, Message, {
        ...base,
        sourceEntityType,
        sourceEntityId: { $in: validIds },
      }, undefined, scope)
      if (messages.length === 0) return []

      const messageIds = messages.map((msg) => msg.id)
      const messageObjects = await em.find(MessageObject, {
        messageId: { $in: messageIds },
      })

      const touched: PrivacyRecordRef[] = []
      for (const msg of messages) {
        msg.subject = ''
        msg.body = ''
        msg.externalEmail = null
        msg.externalName = null
        msg.externalEmailHash = null
        msg.externalEmailError = null
        msg.actionData = null
        msg.actionResult = null
        touched.push({
          entityType: 'messages:message',
          recordId: msg.id,
          organizationId: msg.organizationId ?? null,
        })
      }

      for (const obj of messageObjects) {
        if (obj.entitySnapshot !== null && obj.entitySnapshot !== undefined) {
          obj.entitySnapshot = null
          touched.push({
            entityType: 'messages:message_object',
            recordId: obj.id,
            organizationId: scope.organizationId ?? null,
          })
        }
      }

      await em.flush()
      return touched
    },
  }
}

async function findExternalMessagesByEmails(
  em: EntityManager,
  scope: PrivacyScope,
  emails: readonly string[],
  opts?: PrivacyFindSubjectsOptions,
): Promise<Message[]> {
  if (emails.length === 0) return []
  const normalized = Array.from(new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean)))
  if (normalized.length === 0) return []

  const emailSet = new Set(normalized)
  const hashes = Array.from(new Set(normalized.flatMap((email) => lookupHashCandidates(email))))
  const base = scopeWhere(scope)
  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const found = new Map<string, Message>()
  const markIncomplete = opts?.markScanIncomplete ?? (() => {
    throw new Error('[internal] Message privacy scan did not complete')
  })

  if (hashes.length > 0) {
    const indexed = await findWithDecryption(
      em,
      Message,
      {
        ...base,
        externalEmailHash: { $in: hashes },
      },
      undefined,
      decryptScope,
    )
    for (const msg of indexed) {
      if (msg.externalEmail && looksLikeEncryptedPayload(msg.externalEmail)) {
        // Blind-index hash matched even if decryption key was unavailable in this call
        if (msg.externalEmailHash && hashes.includes(msg.externalEmailHash)) {
          found.set(msg.id, msg)
        } else {
          markIncomplete()
        }
        continue
      }
      const emailVal = typeof msg.externalEmail === 'string' ? msg.externalEmail.trim().toLowerCase() : ''
      if (emailSet.has(emailVal) || (msg.externalEmailHash && hashes.includes(msg.externalEmailHash))) {
        found.set(msg.id, msg)
      }
    }
  }

  // Fallback decrypting scan for unindexed rows without external_email_hash
  const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS
  let lastId: string | null = null
  for (;;) {
    if (Date.now() >= deadline) {
      markIncomplete()
      break
    }
    const batch: Message[] = await findWithDecryption(
      em,
      Message,
      {
        ...base,
        externalEmail: { $ne: null },
        externalEmailHash: null,
        ...(lastId ? { id: { $gt: lastId } } : {}),
      },
      { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
      decryptScope,
    )
    if (batch.length === 0) break
    for (const msg of batch) {
      lastId = msg.id
      if (looksLikeEncryptedPayload(msg.externalEmail)) {
        markIncomplete()
        continue
      }
      const value = typeof msg.externalEmail === 'string' ? msg.externalEmail.trim().toLowerCase() : ''
      if (value && emailSet.has(value)) {
        found.set(msg.id, msg)
      }
    }
    if (batch.length < SCAN_BATCH_SIZE) break
  }

  return Array.from(found.values())
}

type ResolvedMessageRecords = {
  sentMessages: Message[]
  externalMessages: Message[]
  recipients: MessageRecipient[]
  channelStates: MessageChannelInboxState[]
  accessTokens: MessageAccessToken[]
  confirmations: MessageConfirmation[]
  objects: MessageObject[]
  externalParticipants: MessageExternalParticipant[]
}

export function createMessagesPrivacyHandler(em: EntityManager): PrivacyHandler {
  const resolveRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
  ): Promise<ResolvedMessageRecords> => {
    const empty: ResolvedMessageRecords = {
      sentMessages: [],
      externalMessages: [],
      recipients: [],
      channelStates: [],
      accessTokens: [],
      confirmations: [],
      objects: [],
      externalParticipants: [],
    }
    if (!request.scope.tenantId) return empty

    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const subject = request.subject
    const emails = getLookupValuesByKind(request.lookup, 'email')

    let sentMessages: Message[] = []
    let recipients: MessageRecipient[] = []
    let channelStates: MessageChannelInboxState[] = []
    let accessTokens: MessageAccessToken[] = []
    let confirmations: MessageConfirmation[] = []
    let objects: MessageObject[] = []

    const isUserSubject = subject && (subject.kind === 'auth:user' || subject.kind === 'customer_accounts:user') && UUID_RE.test(subject.id)

    if (isUserSubject && subject) {
      if (subject.kind === 'auth:user') {
        channelStates = await findWithDecryption(targetEm, MessageChannelInboxState, {
          ...base, recipientUserId: subject.id,
        }, undefined, decryptScope)
      }
      const [sent, rawRecipients, rawTokens, scopedConfirmations] = await Promise.all([
        findWithDecryption(targetEm, Message, { ...base, senderUserId: subject.id }, undefined, decryptScope),
        targetEm.find(MessageRecipient, { recipientUserId: subject.id }),
        targetEm.find(MessageAccessToken, { recipientUserId: subject.id }),
        targetEm.find(MessageConfirmation, { ...base, confirmedByUserId: subject.id }),
      ])
      sentMessages = sent
      confirmations = scopedConfirmations

      const candidateMessageIds = Array.from(
        new Set([
          ...rawRecipients.map((r) => r.messageId),
          ...rawTokens.map((t) => t.messageId),
        ]),
      )
      if (candidateMessageIds.length > 0) {
        const scopedMessages = await targetEm.find(
          Message,
          { ...base, id: { $in: candidateMessageIds } },
          { fields: ['id'] },
        )
        const allowedIds = new Set(scopedMessages.map((m) => m.id))
        recipients = rawRecipients.filter((r) => allowedIds.has(r.messageId))
        accessTokens = rawTokens.filter((t) => allowedIds.has(t.messageId))
      }
    }

    if (subject && UUID_RE.test(subject.id)) {
      const rawObjects = await targetEm.find(MessageObject, { entityId: subject.id })
      if (rawObjects.length > 0) {
        const objMessageIds = Array.from(new Set(rawObjects.map((o) => o.messageId)))
        const scopedObjMessages = await targetEm.find(
          Message,
          { ...base, id: { $in: objMessageIds } },
          { fields: ['id'] },
        )
        const allowedIds = new Set(scopedObjMessages.map((m) => m.id))
        objects = rawObjects.filter((o) => allowedIds.has(o.messageId))
      }
    }

    const externalMessages = emails.length > 0
      ? await findExternalMessagesByEmails(targetEm, request.scope, emails)
      : []

    const participantHashes = Array.from(new Set(emails.flatMap((email) => lookupHashCandidates(email))))
    const externalParticipants = participantHashes.length > 0
      ? await findWithDecryption(
          targetEm,
          MessageExternalParticipant,
          { ...base, emailHash: { $in: participantHashes } },
          { orderBy: { createdAt: 'asc' } },
          decryptScope,
        )
      : []

    return {
      sentMessages,
      externalMessages,
      recipients,
      channelStates,
      accessTokens,
      confirmations,
      objects,
      externalParticipants,
    }
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const base = scopeWhere(scope)
      const found = new Map<string, PrivacySubject>()
      const add = (kind: string, id: string) => found.set(`${kind}:${id}`, { kind, id })

      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (userIds.length > 0) {
        const [sent, recs, confs, states] = await Promise.all([
          em.find(Message, { ...base, senderUserId: { $in: userIds } }, { fields: ['senderUserId'] }),
          em.find(MessageRecipient, { recipientUserId: { $in: userIds } }, { fields: ['recipientUserId', 'messageId'] }),
          em.find(MessageConfirmation, { ...base, confirmedByUserId: { $in: userIds } }, { fields: ['confirmedByUserId'] }),
          findWithDecryption(em, MessageChannelInboxState, { ...base, recipientUserId: { $in: userIds } }, { fields: ['recipientUserId'] }, scope),
        ])
        for (const state of states) add('auth:user', state.recipientUserId)
        for (const msg of sent) add('auth:user', msg.senderUserId)
        for (const conf of confs) {
          if (conf.confirmedByUserId) add('auth:user', conf.confirmedByUserId)
        }
        if (recs.length > 0) {
          const msgIds = Array.from(new Set(recs.map((r) => r.messageId)))
          const scopedMsgs = await em.find(Message, { ...base, id: { $in: msgIds } }, { fields: ['id'] })
          const allowed = new Set(scopedMsgs.map((m) => m.id))
          for (const rec of recs) {
            if (allowed.has(rec.messageId)) add('auth:user', rec.recipientUserId)
          }
        }
      }

      const personIds = getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id))
      const portalUserIds = getLookupValuesByKind(lookup, 'portal_user_id').filter((id) => UUID_RE.test(id))
      const entityCheckIds = Array.from(new Set([...personIds, ...portalUserIds]))
      if (entityCheckIds.length > 0) {
        const objs = await em.find(MessageObject, { entityId: { $in: entityCheckIds } }, { fields: ['entityId', 'messageId'] })
        if (objs.length > 0) {
          const msgIds = Array.from(new Set(objs.map((o) => o.messageId)))
          const scopedMsgs = await em.find(Message, { ...base, id: { $in: msgIds } }, { fields: ['id'] })
          const allowed = new Set(scopedMsgs.map((m) => m.id))
          const personSet = new Set(personIds)
          const portalSet = new Set(portalUserIds)
          for (const obj of objs) {
            if (!allowed.has(obj.messageId)) continue
            if (personSet.has(obj.entityId)) add('customers:person', obj.entityId)
            if (portalSet.has(obj.entityId)) add('customer_accounts:user', obj.entityId)
          }
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const uniqueMessages = new Map<string, Message>()
      for (const m of records.sentMessages) uniqueMessages.set(m.id, m)
      for (const m of records.externalMessages) uniqueMessages.set(m.id, m)

      const sections = [
        ...(uniqueMessages.size > 0 ? [{ key: 'messages', records: uniqueMessages.size }] : []),
        ...(records.recipients.length > 0 ? [{ key: 'message_recipients', records: records.recipients.length }] : []),
        ...(records.channelStates.length > 0 ? [{ key: 'message_channel_inbox_states', records: records.channelStates.length }] : []),
        ...(records.objects.length > 0 ? [{ key: 'message_objects', records: records.objects.length }] : []),
        ...(records.confirmations.length > 0 ? [{ key: 'message_confirmations', records: records.confirmations.length }] : []),
        ...(records.accessTokens.length > 0 ? [{ key: 'message_access_tokens', records: records.accessTokens.length }] : []),
        ...(records.externalParticipants.length > 0 ? [{ key: 'message_external_participants', records: records.externalParticipants.length }] : []),
      ]

      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveRecords(em, request)
      const uniqueMessages = new Map<string, Message>()
      for (const m of records.sentMessages) uniqueMessages.set(m.id, m)
      for (const m of records.externalMessages) uniqueMessages.set(m.id, m)

      const sections: PrivacyExportResult['sections'] = []
      if (uniqueMessages.size > 0) {
        sections.push({
          key: 'messages',
          records: Array.from(uniqueMessages.values()).map((msg) => ({
            id: msg.id,
            type: msg.type,
            senderUserId: msg.senderUserId,
            subject: msg.subject,
            body: msg.body,
            status: msg.status,
            sendViaEmail: msg.sendViaEmail,
            externalEmail: msg.externalEmail ?? null,
            externalName: msg.externalName ?? null,
            sentAt: toIso(msg.sentAt),
            createdAt: toIso(msg.createdAt),
          })),
        })
      }

      if (records.recipients.length > 0) {
        sections.push({
          key: 'message_recipients',
          records: records.recipients.map((rec) => ({
            id: rec.id,
            messageId: rec.messageId,
            recipientUserId: rec.recipientUserId,
            recipientType: rec.recipientType,
            status: rec.status,
            readAt: toIso(rec.readAt),
            createdAt: toIso(rec.createdAt),
          })),
        })
      }

      if (records.channelStates.length > 0) {
        sections.push({
          key: 'message_channel_inbox_states',
          records: records.channelStates.map((state) => ({
            id: state.id, messageId: state.messageId, recipientUserId: state.recipientUserId,
            status: state.status, readAt: toIso(state.readAt), archivedAt: toIso(state.archivedAt),
            deletedAt: toIso(state.deletedAt), createdAt: toIso(state.createdAt), updatedAt: toIso(state.updatedAt),
          })),
        })
      }

      if (records.objects.length > 0) {
        sections.push({
          key: 'message_objects',
          records: records.objects.map((obj) => ({
            id: obj.id,
            messageId: obj.messageId,
            entityModule: obj.entityModule,
            entityType: obj.entityType,
            entityId: obj.entityId,
            entitySnapshot: obj.entitySnapshot ?? null,
            createdAt: toIso(obj.createdAt),
          })),
        })
      }

      if (records.confirmations.length > 0) {
        sections.push({
          key: 'message_confirmations',
          records: records.confirmations.map((conf) => ({
            id: conf.id,
            messageId: conf.messageId,
            confirmed: conf.confirmed,
            confirmedAt: toIso(conf.confirmedAt),
            createdAt: toIso(conf.createdAt),
          })),
        })
      }

      if (records.externalParticipants.length > 0) {
        sections.push({
          key: 'message_external_participants',
          records: records.externalParticipants.map((row) => ({
            id: row.id,
            messageId: row.messageId,
            role: row.role,
            email: row.email,
            name: row.name ?? null,
            deliveryStatus: row.deliveryStatus ?? null,
            sentAt: toIso(row.sentAt),
            createdAt: toIso(row.createdAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveRecords(ownerEm, request)
        const objectsWithSnapshot = records.objects.filter(
          (obj) => obj.entitySnapshot !== null && obj.entitySnapshot !== undefined,
        )

        const touched: PrivacyRecordRef[] = []
        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []
        const orgId = request.scope.organizationId ?? null
        const subject = request.subject
        const sentCount = records.sentMessages.length
        const retained: PrivacyEraseResult['retained'] = []
        const blockers: NonNullable<PrivacyEraseResult['blockers']> = []
        if (subject && sentCount > 0) {
          const reason = 'other_party'
          retained.push({
            table: 'messages',
            count: sentCount,
            reason,
            retainedUntil: null,
            subject,
            disposition: 'retained_personal_data',
            requiresRootRef: subject,
          })
          if (resolveEffectiveEraseMode(opts, 'anonymize') === 'hard_delete' && !opts.fallbackToAnonymize) {
            blockers.push({
              table: 'messages',
              count: sentCount,
              reason,
              subject,
              canFallbackAnonymize: true,
              requiresRootRef: subject,
            })
          }
        }

        if (blockers.length > 0) {
          return {
            deleted: 0,
            anonymized: 0,
            retained,
            touched: [],
            filesToDelete: [],
            deletedRefs: [],
            anonymizedRefs: [],
            blockers,
            tableBreakdown: blockers.map(({ table, count, reason }) => ({ table, action: 'blocked', count, reason })),
          }
        }

        for (const rec of records.recipients) {
          const ref: PrivacyRecordRef = { entityType: 'messages:message_recipient', recordId: rec.id, organizationId: orgId }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        for (const state of records.channelStates) {
          const ref: PrivacyRecordRef = { entityType: 'messages:message_channel_inbox_state', recordId: state.id, organizationId: state.organizationId }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        for (const token of records.accessTokens) {
          const ref: PrivacyRecordRef = { entityType: 'messages:message_access_token', recordId: token.id, organizationId: orgId }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        for (const conf of records.confirmations) {
          const ref: PrivacyRecordRef = {
            entityType: 'messages:message_confirmation',
            recordId: conf.id,
            organizationId: conf.organizationId ?? orgId,
          }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        for (const row of records.externalParticipants) {
          const ref: PrivacyRecordRef = {
            entityType: 'messages:message_external_participant',
            recordId: row.id,
            organizationId: row.organizationId ?? orgId,
          }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        for (const msg of records.externalMessages) {
          const ref: PrivacyRecordRef = {
            entityType: 'messages:message',
            recordId: msg.id,
            organizationId: msg.organizationId ?? orgId,
          }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const obj of objectsWithSnapshot) {
          const ref: PrivacyRecordRef = {
            entityType: 'messages:message_object',
            recordId: obj.id,
            organizationId: orgId,
          }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }

        const deletedCount =
          records.recipients.length + records.channelStates.length + records.accessTokens.length + records.confirmations.length + records.externalParticipants.length
        const anonymizedCount = records.externalMessages.length + objectsWithSnapshot.length

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...retained.map(({ table, count, reason }) => ({ table, action: 'retain' as const, count, reason })),
          ...(records.recipients.length > 0 ? [{ table: 'message_recipients', action: 'delete' as const, count: records.recipients.length }] : []),
          ...(records.channelStates.length > 0 ? [{ table: 'message_channel_inbox_states', action: 'delete' as const, count: records.channelStates.length }] : []),
          ...(records.accessTokens.length > 0 ? [{ table: 'message_access_tokens', action: 'delete' as const, count: records.accessTokens.length }] : []),
          ...(records.confirmations.length > 0 ? [{ table: 'message_confirmations', action: 'delete' as const, count: records.confirmations.length }] : []),
          ...(records.externalParticipants.length > 0 ? [{ table: 'message_external_participants', action: 'delete' as const, count: records.externalParticipants.length }] : []),
          ...(records.externalMessages.length > 0 ? [{ table: 'messages', action: 'anonymize' as const, count: records.externalMessages.length }] : []),
          ...(objectsWithSnapshot.length > 0 ? [{ table: 'message_objects', action: 'anonymize' as const, count: objectsWithSnapshot.length }] : []),
        ]

        if (opts.dryRun) {
          return {
            deleted: deletedCount,
            anonymized: anonymizedCount,
            retained,
            touched,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers,
            tableBreakdown,
          }
        }

        if (records.channelStates.length > 0 && subject) {
          await ownerEm.nativeDelete(MessageChannelInboxState, {
            ...scopeWhere(request.scope), recipientUserId: subject.id,
            id: { $in: records.channelStates.map((state) => state.id) },
          })
        }
        if (records.recipients.length > 0) {
          await ownerEm.nativeDelete(MessageRecipient, {
            id: { $in: records.recipients.map((r) => r.id) },
          })
        }
        if (records.accessTokens.length > 0) {
          await ownerEm.nativeDelete(MessageAccessToken, {
            id: { $in: records.accessTokens.map((t) => t.id) },
          })
        }
        if (records.confirmations.length > 0) {
          await ownerEm.nativeDelete(MessageConfirmation, {
            id: { $in: records.confirmations.map((c) => c.id) },
          })
        }

        if (records.externalParticipants.length > 0) {
          await ownerEm.nativeDelete(MessageExternalParticipant, {
            id: { $in: records.externalParticipants.map((row) => row.id) },
          })
        }

        for (const msg of records.externalMessages) {
          msg.externalEmail = null
          msg.externalName = null
          msg.externalEmailHash = null
          msg.externalEmailError = null
          if (isInboundExternalMessage(msg)) {
            msg.subject = ''
            msg.body = ''
          }
        }

        for (const obj of objectsWithSnapshot) {
          obj.entitySnapshot = null
        }

        await ownerEm.flush()

        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained,
          touched,
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs,
          blockers,
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return runErase(em)
    },
  }
}
