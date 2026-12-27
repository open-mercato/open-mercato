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
    $and: [{ $or: [{ organizationId: scope.organizationId }, { organizationId: null }] }],
  }
}

export type AttachmentDeleter = {
  deleteByIds?: (scope: PrivacyScope, ids: readonly string[]) => Promise<unknown>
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
      const directPending = await findWithDecryption(
        targetEm,
        AiPendingAction,
        { ...base, targetRecordId: personId },
        undefined,
        decryptScope,
      )
      const pendingMap = new Map<string, AiPendingAction>(directPending.map((row) => [row.id, row]))

      // Also check batch pending actions where records[] includes the person id
      const batchCandidates = await findWithDecryption(
        targetEm,
        AiPendingAction,
        { ...base, records: { $ne: null } },
        undefined,
        decryptScope,
      )
      for (const action of batchCandidates) {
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
    const ownedConvIds = conversations.map((c) => c.conversationId)

    const [
      messages,
      participants,
      pendingActions,
      usageEvents,
      moderationFlags,
      runs,
    ] = await Promise.all([
      findWithDecryption(
        targetEm,
        AiChatMessage,
        {
          ...base,
          $or: [
            { createdByUserId: userId },
            ...(ownedConvIds.length > 0 ? [{ conversationId: { $in: ownedConvIds } }] : []),
          ],
        },
        undefined,
        decryptScope,
      ),
      targetEm.find(AiChatConversationParticipant, {
        ...base,
        $or: [
          { userId },
          ...(ownedConvIds.length > 0 ? [{ conversationId: { $in: ownedConvIds } }] : []),
        ],
      }),
      findWithDecryption(
        targetEm,
        AiPendingAction,
        {
          ...base,
          $or: [
            { createdByUserId: userId },
            ...(ownedConvIds.length > 0 ? [{ conversationId: { $in: ownedConvIds } }] : []),
          ],
        },
        undefined,
        decryptScope,
      ),
      targetEm.find(AiTokenUsageEvent, { ...base, userId }),
      targetEm.find(AiModerationFlag, { ...base, userId }),
      targetEm.find(AiAgentRun, {
        ...base,
        $or: [
          { userId },
          ...(ownedConvIds.length > 0 ? [{ conversationId: { $in: ownedConvIds } }] : []),
        ],
      }),
    ])

    const runIds = runs.map((run) => run.id)
    const [runSteps, runToolCalls] = runIds.length > 0
      ? await Promise.all([
          targetEm.find(AiAgentRunStep, { ...base, runId: { $in: runIds } }),
          targetEm.find(AiAgentRunToolCall, { ...base, runId: { $in: runIds } }),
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
        for (const a of actions) {
          if (a.targetRecordId) add('customers:person', a.targetRecordId)
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const fileIds = new Set<string>()
      for (const msg of records.messages) {
        for (const attId of msg.attachmentIds ?? []) if (attId) fileIds.add(attId)
      }
      for (const action of records.pendingActions) {
        for (const attId of action.attachmentIds ?? []) if (attId) fileIds.add(attId)
      }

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
      const seenFiles = new Set<string>()
      const addFile = (id: string) => {
        if (id && !seenFiles.has(id)) {
          seenFiles.add(id)
          files.push({ attachmentId: id, fileName: `ai-attachment-${id}` })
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
        const fileIdSet = new Set<string>()
        for (const msg of records.messages) {
          for (const attId of msg.attachmentIds ?? []) if (attId) fileIdSet.add(attId)
        }
        for (const action of records.pendingActions) {
          for (const attId of action.attachmentIds ?? []) if (attId) fileIdSet.add(attId)
        }
        const filesToDelete = Array.from(fileIdSet)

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
            blockers: [],
            tableBreakdown,
          }
        }

        if (records.runToolCalls.length > 0) {
          await ownerEm.nativeDelete(AiAgentRunToolCall, { id: { $in: records.runToolCalls.map((r) => r.id) } })
        }
        if (records.runSteps.length > 0) {
          await ownerEm.nativeDelete(AiAgentRunStep, { id: { $in: records.runSteps.map((r) => r.id) } })
        }
        if (records.runs.length > 0) {
          await ownerEm.nativeDelete(AiAgentRun, { id: { $in: records.runs.map((r) => r.id) } })
        }
        if (records.moderationFlags.length > 0) {
          await ownerEm.nativeDelete(AiModerationFlag, { id: { $in: records.moderationFlags.map((r) => r.id) } })
        }
        if (records.usageEvents.length > 0) {
          await ownerEm.nativeDelete(AiTokenUsageEvent, { id: { $in: records.usageEvents.map((r) => r.id) } })
        }
        if (records.pendingActions.length > 0) {
          await ownerEm.nativeDelete(AiPendingAction, { id: { $in: records.pendingActions.map((r) => r.id) } })
        }
        if (records.messages.length > 0) {
          await ownerEm.nativeDelete(AiChatMessage, { id: { $in: records.messages.map((r) => r.id) } })
        }
        if (records.participants.length > 0) {
          await ownerEm.nativeDelete(AiChatConversationParticipant, { id: { $in: records.participants.map((r) => r.id) } })
        }
        if (records.conversations.length > 0) {
          await ownerEm.nativeDelete(AiChatConversation, { id: { $in: records.conversations.map((r) => r.id) } })
        }

        return {
          deleted: deletedCount,
          anonymized: 0,
          retained: [],
          touched,
          filesToDelete,
          deletedRefs,
          anonymizedRefs: [],
          blockers: [],
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return runErase(em)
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
      const candidates = await em.find(
        AiChatConversation,
        {
          ...base,
          $or: [
            { lastMessageAt: { $lt: olderThan } },
            { lastMessageAt: null, createdAt: { $lt: olderThan } },
          ],
        },
        { orderBy: { createdAt: 'asc' }, limit: opts.limit + 1 },
      )

      const hasMore = candidates.length > opts.limit
      const page = hasMore ? candidates.slice(0, opts.limit) : candidates
      if (page.length === 0) {
        return { deleted: 0, anonymized: 0, done: true }
      }

      const candidateConvIds = page.map((c) => c.conversationId)
      const activePending = await em.find(
        AiPendingAction,
        {
          ...base,
          conversationId: { $in: candidateConvIds },
          status: 'pending',
        },
        { fields: ['conversationId'] },
      )
      const blockedConvIds = new Set(
        activePending
          .map((a) => a.conversationId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      )

      const eligible = page.filter((c) => !blockedConvIds.has(c.conversationId))
      if (eligible.length === 0) {
        return { deleted: 0, anonymized: 0, done: !hasMore }
      }

      const eligibleConvIds = eligible.map((c) => c.conversationId)
      const [messages, participants] = await Promise.all([
        em.find(AiChatMessage, { ...base, conversationId: { $in: eligibleConvIds } }),
        em.find(AiChatConversationParticipant, { ...base, conversationId: { $in: eligibleConvIds } }),
      ])

      const attachmentIds = Array.from(
        new Set(
          messages.flatMap((m) => m.attachmentIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0),
        ),
      )
      const totalDeleted = eligible.length + messages.length + participants.length

      if (opts.dryRun) {
        return { deleted: totalDeleted, anonymized: 0, done: !hasMore }
      }

      if (messages.length > 0) {
        await em.nativeDelete(AiChatMessage, { id: { $in: messages.map((m) => m.id) } })
      }
      if (participants.length > 0) {
        await em.nativeDelete(AiChatConversationParticipant, { id: { $in: participants.map((p) => p.id) } })
      }
      await em.nativeDelete(AiChatConversation, { id: { $in: eligible.map((c) => c.id) } })

      if (attachmentIds.length > 0 && attachmentService?.deleteByIds) {
        await attachmentService.deleteByIds(scope, attachmentIds)
      }

      return { deleted: totalDeleted, anonymized: 0, done: !hasMore }
    },
  }
}
