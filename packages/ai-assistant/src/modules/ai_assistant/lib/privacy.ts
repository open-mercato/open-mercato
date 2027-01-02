import { isGuidShape } from '@open-mercato/shared/lib/crud/ids'
import { readOwnedChatUploads } from './chat-attachment-access'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportFileRef,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  AiAgentRun,
  AiAgentRunStep,
  AiAgentRunToolCall,
  AiChatConversation,
  AiChatConversationParticipant,
  AiChatMessage,
  AiModerationFlag,
  AiPendingAction,
  AiTokenUsageEvent,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
    organizationId: scope.organizationId,
  }
}

export type AttachmentDeleter = {
  deleteByIds?: (scope: PrivacyScope, ids: readonly string[], options: { touchedRefs: PrivacyRecordRef[]; requirePrimaryOwnerInTouchedRefs: true }) => Promise<unknown>
}

type ResolvedAiRecords = {
  conversations: AiChatConversation[]
  messages: AiChatMessage[]
  participants: AiChatConversationParticipant[]
  pendingActions: AiPendingAction[]
  usageEvents: AiTokenUsageEvent[]
  moderationFlags: AiModerationFlag[]
  runs: AiAgentRun[]
  runSteps: AiAgentRunStep[]
  runToolCalls: AiAgentRunToolCall[]
}

async function ownedUploads(em: EntityManager, scope: PrivacyScope, records: Array<AiChatMessage | AiPendingAction>) {
  const groups = new Map<string, { userId: string; organizationId: string; ids: Set<string> }>()
  for (const record of records) {
    if (!record.organizationId || !record.createdByUserId || !record.attachmentIds?.length) continue
    const key = record.organizationId + ':' + record.createdByUserId
    const group = groups.get(key) ?? { userId: record.createdByUserId, organizationId: record.organizationId, ids: new Set<string>() }
    for (const id of record.attachmentIds) if (isGuidShape(id)) group.ids.add(id.toLowerCase())
    groups.set(key, group)
  }
  const uploads = []
  for (const group of groups.values()) {
    const ids = [...group.ids]
    for (let offset = 0; offset < ids.length; offset += 100) {
      uploads.push(...await readOwnedChatUploads(em, ids.slice(offset, offset + 100), { ...group, tenantId: scope.tenantId }))
    }
  }
  return uploads
}

async function* batchActions(em: EntityManager, scope: PrivacyScope) {
  let cursor: string | undefined
  for (;;) {
    const page: AiPendingAction[] = await findWithDecryption(
      em, AiPendingAction,
      { ...scopeWhere(scope), records: { $ne: null }, ...(cursor ? { id: { $gt: cursor } } : {}) },
      { limit: 100, orderBy: { id: 'asc' }, disableIdentityMap: true }, scope,
    )
    yield* page
    if (page.length < 100) return
    cursor = page[page.length - 1].id
  }
}

export function createAiAssistantPrivacyHandler(
  em: EntityManager,
  attachmentService?: AttachmentDeleter | null,
): PrivacyHandler {
  const resolveRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
  ): Promise<ResolvedAiRecords> => {
    const empty: ResolvedAiRecords = {
      conversations: [],
      messages: [],
      participants: [],
      pendingActions: [],
      usageEvents: [],
      moderationFlags: [],
      runs: [],
      runSteps: [],
      runToolCalls: [],
    }
    if (!request.scope.tenantId || !request.subject || !UUID_RE.test(request.subject.id)) {
      return empty
    }

    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }

    if (request.subject.kind === 'customers:person') {
      const personId = request.subject.id
      const directPending = await findWithDecryption<AiPendingAction>(
        targetEm,
        AiPendingAction,
        { ...base, targetRecordId: personId },
        undefined,
        decryptScope,
      )
      const pendingMap = new Map<string, AiPendingAction>(directPending.map((row) => [row.id, row]))

      // Also check batch pending actions where records[] includes the person id
      for await (const action of batchActions(targetEm, request.scope)) {
        if (
          Array.isArray(action.records)
          && action.records.some((entry) => entry && typeof entry === 'object' && entry.recordId === personId)
        ) {
          pendingMap.set(action.id, action)
        }
      }

      return {
        ...empty,
        pendingActions: Array.from(pendingMap.values()),
      }
    }

    if (request.subject.kind !== 'auth:user') {
      return empty
    }

    const userId = request.subject.id
    const conversations = await findWithDecryption(
      targetEm,
      AiChatConversation,
      { ...base, ownerUserId: userId },
      undefined,
      decryptScope,
    )
    // Conversation IDs are client supplied and can repeat in other organizations.
    const ownedConversations = conversations.map(row => ({
      conversationId: row.conversationId, organizationId: row.organizationId ?? null,
    }))

    const [
      messages,
      participants,
      pendingActions,
      usageEvents,
      moderationFlags,
      runs,
    ] = await Promise.all([
      findWithDecryption<AiChatMessage>(
        targetEm,
        AiChatMessage,
        {
          ...base,
          $or: [
            { createdByUserId: userId },
            ...ownedConversations,
          ],
        },
        undefined,
        decryptScope,
      ),
      targetEm.find(AiChatConversationParticipant, {
        ...base,
        $or: [
          { userId },
          ...ownedConversations,
        ],
      }),
      findWithDecryption<AiPendingAction>(
        targetEm,
        AiPendingAction,
        {
          ...base,
          $or: [
            { createdByUserId: userId },
            ...ownedConversations,
          ],
        },
        undefined,
        decryptScope,
      ),
      targetEm.find(AiTokenUsageEvent, { ...base, userId }),
      targetEm.find(AiModerationFlag, { ...base, userId }),
      findWithDecryption<AiAgentRun>(targetEm, AiAgentRun, {
        ...base,
        $or: [
          { userId },
          ...ownedConversations,
        ],
      }, undefined, decryptScope),
    ])

    const runIds = runs.map((run) => run.id)
    const [runSteps, runToolCalls] = runIds.length > 0
      ? await Promise.all([
          findWithDecryption(targetEm, AiAgentRunStep, { ...base, runId: { $in: runIds } }, undefined, decryptScope),
          findWithDecryption(targetEm, AiAgentRunToolCall, { ...base, runId: { $in: runIds } }, undefined, decryptScope),
        ])
      : [[], []]

    return {
      conversations,
      messages,
      participants,
      pendingActions,
      usageEvents,
      moderationFlags,
      runs,
      runSteps,
      runToolCalls,
    }
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const base = scopeWhere(scope)
      const found = new Map<string, PrivacySubject>()
      const add = (kind: string, id: string) => found.set(`${kind}:${id}`, { kind, id })

      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (userIds.length > 0) {
        const [convs, parts, actions, usages, flags, runs] = await Promise.all([
          em.find(AiChatConversation, { ...base, ownerUserId: { $in: userIds } }, { fields: ['ownerUserId'] }),
          em.find(AiChatConversationParticipant, { ...base, userId: { $in: userIds } }, { fields: ['userId'] }),
          em.find(AiPendingAction, { ...base, createdByUserId: { $in: userIds } }, { fields: ['createdByUserId'] }),
          em.find(AiTokenUsageEvent, { ...base, userId: { $in: userIds } }, { fields: ['userId'] }),
          em.find(AiModerationFlag, { ...base, userId: { $in: userIds } }, { fields: ['userId'] }),
          em.find(AiAgentRun, { ...base, userId: { $in: userIds } }, { fields: ['userId'] }),
        ])
        for (const c of convs) add('auth:user', c.ownerUserId)
        for (const p of parts) add('auth:user', p.userId)
        for (const a of actions) add('auth:user', a.createdByUserId)
        for (const u of usages) add('auth:user', u.userId)
        for (const f of flags) add('auth:user', f.userId)
        for (const r of runs) {
          if (r.userId) add('auth:user', r.userId)
        }
      }

      const personIds = getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id))
      if (personIds.length > 0) {
        const actions = await em.find(
          AiPendingAction,
          { ...base, targetRecordId: { $in: personIds } },
          { fields: ['targetRecordId'] },
        )
        const persons = new Set(personIds)
        for await (const action of batchActions(em, scope)) {
          if (!Array.isArray(action.records)) continue
          for (const entry of action.records) {
            if (entry?.recordId && persons.has(entry.recordId)) add('customers:person', entry.recordId)
          }
        }
        for (const a of actions) {
          if (a.targetRecordId) add('customers:person', a.targetRecordId)
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const uploads = await ownedUploads(em, request.scope, [...records.messages, ...records.pendingActions])
      const fileIds = new Set(uploads.map(upload => upload.id))

      const sections = [
        ...(records.conversations.length > 0 ? [{ key: 'ai_chat_conversations', records: records.conversations.length }] : []),
        ...(records.messages.length > 0 ? [{ key: 'ai_chat_messages', records: records.messages.length }] : []),
        ...(records.participants.length > 0 ? [{ key: 'ai_chat_conversation_participants', records: records.participants.length }] : []),
        ...(records.pendingActions.length > 0 ? [{ key: 'ai_pending_actions', records: records.pendingActions.length }] : []),
        ...(records.usageEvents.length > 0 ? [{ key: 'ai_token_usage_events', records: records.usageEvents.length }] : []),
        ...(records.moderationFlags.length > 0 ? [{ key: 'ai_moderation_flags', records: records.moderationFlags.length }] : []),
        ...(records.runs.length > 0 ? [{ key: 'ai_agent_runs', records: records.runs.length }] : []),
        ...(records.runSteps.length > 0 ? [{ key: 'ai_agent_run_steps', records: records.runSteps.length }] : []),
        ...(records.runToolCalls.length > 0 ? [{ key: 'ai_agent_run_tool_calls', records: records.runToolCalls.length }] : []),
      ]
      return { sections, files: fileIds.size }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveRecords(em, request)
      const sections: PrivacyExportResult['sections'] = []
      const files: PrivacyExportFileRef[] = []
      const allowedFiles = new Set(
        (await ownedUploads(em, request.scope, [...records.messages, ...records.pendingActions]))
          .map(row => row.id.toLowerCase()),
      )
      const seenFiles = new Set<string>()
      const addFile = (id: string) => {
        const normalized = id.toLowerCase()
        if (allowedFiles.has(normalized) && !seenFiles.has(normalized)) {
          seenFiles.add(normalized)
          files.push({ attachmentId: normalized, fileName: `ai-attachment-${normalized}` })
        }
      }

      if (records.conversations.length > 0) {
        sections.push({
          key: 'ai_chat_conversations',
          records: records.conversations.map((c) => ({
            id: c.id,
            conversationId: c.conversationId,
            agentId: c.agentId,
            title: c.title ?? null,
            status: c.status,
            visibility: c.visibility,
            lastMessageAt: toIso(c.lastMessageAt),
            createdAt: toIso(c.createdAt),
          })),
        })
      }

      if (records.messages.length > 0) {
        sections.push({
          key: 'ai_chat_messages',
          records: records.messages.map((m) => {
            for (const attId of m.attachmentIds ?? []) addFile(attId)
            return {
              id: m.id,
              conversationId: m.conversationId,
              role: m.role,
              content: m.content,
              model: m.model ?? null,
              createdAt: toIso(m.createdAt),
            }
          }),
        })
      }

      if (records.participants.length > 0) {
        sections.push({
          key: 'ai_chat_conversation_participants',
          records: records.participants.map((p) => ({
            id: p.id,
            conversationId: p.conversationId,
            userId: p.userId,
            role: p.role,
            createdAt: toIso(p.createdAt),
          })),
        })
      }

      if (records.pendingActions.length > 0) {
        sections.push({
          key: 'ai_pending_actions',
          records: records.pendingActions.map((a) => {
            for (const attId of a.attachmentIds ?? []) addFile(attId)
            return {
              id: a.id,
              agentId: a.agentId,
              toolName: a.toolName,
              conversationId: a.conversationId ?? null,
              targetEntityType: a.targetEntityType ?? null,
              targetRecordId: a.targetRecordId ?? null,
              status: a.status,
              createdAt: toIso(a.createdAt),
            }
          }),
        })
      }

      if (records.usageEvents.length > 0) {
        sections.push({
          key: 'ai_token_usage_events',
          records: records.usageEvents.map((u) => ({
            id: u.id,
            agentId: u.agentId,
            modelId: u.modelId,
            inputTokens: u.inputTokens,
            outputTokens: u.outputTokens,
            createdAt: toIso(u.createdAt),
          })),
        })
      }

      if (records.moderationFlags.length > 0) {
        sections.push({
          key: 'ai_moderation_flags',
          records: records.moderationFlags.map((f) => ({
            id: f.id,
            agentId: f.agentId,
            providerId: f.providerId,
            modelId: f.modelId,
            categories: f.categories,
            createdAt: toIso(f.createdAt),
          })),
        })
      }

      if (records.runs.length > 0) {
        sections.push({
          key: 'ai_agent_runs',
          records: records.runs.map((r) => ({
            id: r.id,
            agentId: r.agentId,
            conversationId: r.conversationId ?? null,
            status: r.status,
            inputText: r.inputText ?? null,
            outputText: r.outputText ?? null,
            startedAt: toIso(r.startedAt),
            completedAt: toIso(r.completedAt),
          })),
        })
      }

      if (records.runSteps.length > 0) {
        sections.push({
          key: 'ai_agent_run_steps',
          records: records.runSteps.map((s) => ({
            id: s.id,
            runId: s.runId,
            stepIndex: s.stepIndex,
            modelId: s.modelId,
            finishReason: s.finishReason,
            text: s.text ?? null,
          })),
        })
      }

      if (records.runToolCalls.length > 0) {
        sections.push({
          key: 'ai_agent_run_tool_calls',
          records: records.runToolCalls.map((tc) => ({
            id: tc.id,
            runId: tc.runId,
            toolName: tc.toolName,
            args: tc.args ?? null,
            result: tc.result ?? null,
          })),
        })
      }

      return { sections, files: files.length > 0 ? files : undefined }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveRecords(ownerEm, request)
        const uploads = await ownedUploads(ownerEm, request.scope, [...records.messages, ...records.pendingActions])
        const filesToDelete = uploads.map(row => row.id)

        const touched: PrivacyRecordRef[] = []
        const deletedRefs: PrivacyRecordRef[] = []
        const orgId = request.scope.organizationId ?? null
        const pushDeleted = (entityType: string, recordId: string, recordOrgId?: string | null) => {
          const ref: PrivacyRecordRef = { entityType, recordId, organizationId: recordOrgId ?? orgId }
          touched.push(ref)
          deletedRefs.push(ref)
        }

        for (const tc of records.runToolCalls) pushDeleted('ai_assistant:ai_agent_run_tool_call', tc.id, tc.organizationId)
        for (const step of records.runSteps) pushDeleted('ai_assistant:ai_agent_run_step', step.id, step.organizationId)
        for (const run of records.runs) pushDeleted('ai_assistant:ai_agent_run', run.id, run.organizationId)
        for (const flag of records.moderationFlags) pushDeleted('ai_assistant:ai_moderation_flag', flag.id, flag.organizationId)
        for (const usage of records.usageEvents) pushDeleted('ai_assistant:ai_token_usage_event', usage.id, usage.organizationId)
        for (const action of records.pendingActions) pushDeleted('ai_assistant:ai_pending_action', action.id, action.organizationId)
        for (const msg of records.messages) pushDeleted('ai_assistant:ai_chat_message', msg.id, msg.organizationId)
        for (const part of records.participants) pushDeleted('ai_assistant:ai_chat_conversation_participant', part.id, part.organizationId)
        for (const conv of records.conversations) pushDeleted('ai_assistant:ai_chat_conversation', conv.id, conv.organizationId)
        const attachmentOwnerRefs: PrivacyRecordRef[] = []
        const seenUploadOwners = new Set<string>()
        for (const upload of uploads) {
          const uploadOrgId = upload.organizationId ?? orgId
          const ownerKey = `${upload.entityId}\0${upload.recordId}\0${uploadOrgId ?? ''}`
          if (seenUploadOwners.has(ownerKey)) continue
          seenUploadOwners.add(ownerKey)
          attachmentOwnerRefs.push({
            entityType: upload.entityId,
            recordId: upload.recordId,
            organizationId: uploadOrgId,
          })
        }

        const deletedCount = deletedRefs.length
        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(records.conversations.length > 0 ? [{ table: 'ai_chat_conversations', action: 'delete' as const, count: records.conversations.length }] : []),
          ...(records.messages.length > 0 ? [{ table: 'ai_chat_messages', action: 'delete' as const, count: records.messages.length }] : []),
          ...(records.participants.length > 0 ? [{ table: 'ai_chat_conversation_participants', action: 'delete' as const, count: records.participants.length }] : []),
          ...(records.pendingActions.length > 0 ? [{ table: 'ai_pending_actions', action: 'delete' as const, count: records.pendingActions.length }] : []),
          ...(records.usageEvents.length > 0 ? [{ table: 'ai_token_usage_events', action: 'delete' as const, count: records.usageEvents.length }] : []),
          ...(records.moderationFlags.length > 0 ? [{ table: 'ai_moderation_flags', action: 'delete' as const, count: records.moderationFlags.length }] : []),
          ...(records.runs.length > 0 ? [{ table: 'ai_agent_runs', action: 'delete' as const, count: records.runs.length }] : []),
          ...(records.runSteps.length > 0 ? [{ table: 'ai_agent_run_steps', action: 'delete' as const, count: records.runSteps.length }] : []),
          ...(records.runToolCalls.length > 0 ? [{ table: 'ai_agent_run_tool_calls', action: 'delete' as const, count: records.runToolCalls.length }] : []),
        ]

        if (opts.dryRun) {
          return {
            deleted: deletedCount,
            anonymized: 0,
            retained: [],
            touched,
            filesToDelete,
            deletedRefs,
            anonymizedRefs: [],
            attachmentOwnerRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        if (records.runToolCalls.length > 0) {
          await ownerEm.nativeDelete(AiAgentRunToolCall, { ...scopeWhere(request.scope), id: { $in: records.runToolCalls.map((r) => r.id) } })
        }
        if (records.runSteps.length > 0) {
          await ownerEm.nativeDelete(AiAgentRunStep, { ...scopeWhere(request.scope), id: { $in: records.runSteps.map((r) => r.id) } })
        }
        if (records.runs.length > 0) {
          await ownerEm.nativeDelete(AiAgentRun, { ...scopeWhere(request.scope), id: { $in: records.runs.map((r) => r.id) } })
        }
        if (records.moderationFlags.length > 0) {
          await ownerEm.nativeDelete(AiModerationFlag, { ...scopeWhere(request.scope), id: { $in: records.moderationFlags.map((r) => r.id) } })
        }
        if (records.usageEvents.length > 0) {
          await ownerEm.nativeDelete(AiTokenUsageEvent, { ...scopeWhere(request.scope), id: { $in: records.usageEvents.map((r) => r.id) } })
        }
        if (records.pendingActions.length > 0) {
          await ownerEm.nativeDelete(AiPendingAction, { ...scopeWhere(request.scope), id: { $in: records.pendingActions.map((r) => r.id) } })
        }
        if (records.messages.length > 0) {
          await ownerEm.nativeDelete(AiChatMessage, { ...scopeWhere(request.scope), id: { $in: records.messages.map((r) => r.id) } })
        }
        if (records.participants.length > 0) {
          await ownerEm.nativeDelete(AiChatConversationParticipant, { ...scopeWhere(request.scope), id: { $in: records.participants.map((r) => r.id) } })
        }
        if (records.conversations.length > 0) {
          await ownerEm.nativeDelete(AiChatConversation, { ...scopeWhere(request.scope), id: { $in: records.conversations.map((r) => r.id) } })
        }

        return {
          deleted: deletedCount,
          anonymized: 0,
          retained: [],
          touched,
          filesToDelete,
          deletedRefs,
          anonymizedRefs: [],
          attachmentOwnerRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return opts.dryRun ? runErase(em) : em.transactional(runErase)
    },

    async pruneExpired(
      scope: PrivacyScope,
      olderThan: Date,
      opts: { dryRun: boolean; limit: number },
    ): Promise<{ deleted: number; anonymized: number; done: boolean }> {
      if (!scope.tenantId || opts.limit <= 0) {
        return { deleted: 0, anonymized: 0, done: true }
      }

      const base = scopeWhere(scope)
      const prune = async (tx: EntityManager) => {
        const eligible: AiChatConversation[] = []
        let cursor: string | undefined
        while (eligible.length <= opts.limit) {
          const page: AiChatConversation[] = await tx.find(AiChatConversation, {
            ...base,
            ...(cursor ? { id: { $gt: cursor } } : {}),
            $or: [
              { lastMessageAt: { $lt: olderThan } },
              { lastMessageAt: null, createdAt: { $lt: olderThan } },
            ],
          }, { orderBy: { id: 'asc' }, limit: opts.limit + 1, disableIdentityMap: true })
          if (!page.length) break
          const blocked = await tx.find(AiPendingAction, {
            ...base, conversationId: { $in: page.map(row => row.conversationId) },
            status: { $in: ['pending', 'executing'] },
          }, { fields: ['conversationId'] })
          const active = new Set(blocked.map(action => action.conversationId))
          eligible.push(...page.filter(row => !active.has(row.conversationId)))
          if (page.length <= opts.limit) break
          cursor = page[page.length - 1].id
        }
        const done = eligible.length <= opts.limit
        const batch = eligible.slice(0, opts.limit)
        if (!batch.length) return { deleted: 0, anonymized: 0, done: true, uploads: [] }
        const where = { ...base, $or: batch.map(row => ({ conversationId: row.conversationId, organizationId: row.organizationId ?? null })) }
        const messages = await tx.find(AiChatMessage, where)
        const participants = await tx.find(AiChatConversationParticipant, where)
        const runs = await tx.find(AiAgentRun, where, { fields: ['id'] })
        const runScope = { ...base, runId: { $in: runs.map(run => run.id) } }
        const steps = runs.length ? await tx.count(AiAgentRunStep, runScope) : 0
        const tools = runs.length ? await tx.count(AiAgentRunToolCall, runScope) : 0
        const deleted = batch.length + messages.length + participants.length + runs.length + steps + tools
        if (opts.dryRun) return { deleted, anonymized: 0, done, uploads: [] }
        const uploads = await ownedUploads(tx, scope, messages)
        if (runs.length) {
          await tx.nativeDelete(AiAgentRunToolCall, runScope)
          await tx.nativeDelete(AiAgentRunStep, runScope)
          await tx.nativeDelete(AiAgentRun, { ...base, id: runScope.runId })
        }
        if (messages.length) await tx.nativeDelete(AiChatMessage, { ...base, id: { $in: messages.map(row => row.id) } })
        if (participants.length) await tx.nativeDelete(AiChatConversationParticipant, { ...base, id: { $in: participants.map(row => row.id) } })
        await tx.nativeDelete(AiChatConversation, { ...base, id: { $in: batch.map(row => row.id) } })
        return { deleted, anonymized: 0, done, uploads }
      }
      const { uploads, ...result } = await em.transactional(prune)
      if (uploads.length) {
        await attachmentService?.deleteByIds?.(scope, uploads.map(row => row.id), {
          touchedRefs: uploads.map(row => ({ entityType: row.entityId, recordId: row.recordId, organizationId: row.organizationId })),
          requirePrimaryOwnerInTouchedRefs: true,
        })
      }
      return result
    },
  }
}
