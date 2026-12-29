import { createModuleEvents } from '@open-mercato/shared/modules/events'
import type { AiPendingActionReconciliationMetadata } from './lib/pending-action-types'

/**
 * AI Assistant Module Events
 *
 * Typed declarations for the pending-action lifecycle events emitted by
 * the Phase 3 WS-C mutation approval flow. The event IDs are FROZEN per
 * `BACKWARD_COMPATIBILITY.md` §5 (contract surface #5) and MUST NOT be
 * renamed; additive payload changes are allowed.
 *
 * - `ai.action.confirmed` — emitted by `executePendingActionConfirm`
 *   (Step 5.8) after the `pending → confirmed → executing → {confirmed|
 *   failed}` transition. The handler's outcome lives in
 *   `executionResult`; partial-stale rows carry the surviving stale
 *   records via `failedRecords`.
 * - `ai.action.cancelled` — emitted by `executePendingActionCancel`
 *   (Step 5.9) after the atomic `pending → cancelled` transition.
 * - `ai.action.expired` — emitted by the Step 5.9 expired short-circuit
 *   AND by the Step 5.12 cleanup worker when the TTL elapses. The
 *   worker is the actor in that path, so `resolvedByUserId` is NOT part
 *   of the payload.
 */
const events = [
  {
    id: 'ai.action.confirmed',
    label: 'AI Pending Action Confirmed',
    entity: 'ai_pending_action',
    category: 'system' as const,
  },
  {
    id: 'ai.action.cancelled',
    label: 'AI Pending Action Cancelled',
    entity: 'ai_pending_action',
    category: 'system' as const,
  },
  {
    id: 'ai.action.expired',
    label: 'AI Pending Action Expired',
    entity: 'ai_pending_action',
    category: 'system' as const,
  },
  {
    id: 'ai.token_usage.recorded',
    label: 'AI Token Usage Recorded',
    entity: 'token_usage',
    category: 'system' as const,
    clientBroadcast: false,
    portalBroadcast: false,
  },
  {
    id: 'ai_assistant.conversation.shared',
    label: 'AI Conversation Shared',
    entity: 'ai_chat_conversation',
    category: 'lifecycle' as const,
    clientBroadcast: true,
  },
  {
    id: 'ai_assistant.conversation.unshared',
    label: 'AI Conversation Unshared',
    entity: 'ai_chat_conversation',
    category: 'lifecycle' as const,
    clientBroadcast: true,
  },
  {
    id: 'ai_assistant.moderation_flag.created',
    label: 'AI Moderation Flag Created',
    entity: 'ai_moderation_flag',
    category: 'system' as const,
  },
  {
    id: 'ai_assistant.agent_run.completed',
    label: 'AI Agent Run Completed',
    entity: 'ai_agent_run',
    category: 'system' as const,
    clientBroadcast: false,
  },
  {
    id: 'ai_assistant.mcp_tool_policy.updated',
    label: 'MCP Tool Write Policy Updated',
    entity: 'ai_mcp_tool_policy',
    category: 'lifecycle' as const,
    clientBroadcast: false,
  },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'ai_assistant',
  events,
})

/** Type-safe event emitter for the ai_assistant module. */
export const emitAiAssistantEvent = eventsConfig.emit

/** Event IDs declared by the ai_assistant module. */
export type AiAssistantEventId = (typeof events)[number]['id']

/**
 * Typed payload contracts for each ai_assistant event. Payloads are
 * additive-only — extend existing fields rather than renaming/removing.
 */
export interface AiActionFailedRecordPayload {
  recordId: string
  error: { code: string; message: string }
}

export interface AiActionExecutionResultPayload {
  recordId?: string
  commandName?: string
  error?: { code: string; message: string }
  reconciliation?: AiPendingActionReconciliationMetadata
}

export interface AiActionConfirmedPayload {
  pendingActionId: string
  agentId: string
  toolName: string
  status: string
  tenantId: string | null
  organizationId: string | null
  userId: string
  resolvedByUserId: string
  resolvedAt: string
  executionResult: AiActionExecutionResultPayload | null
  failedRecords?: AiActionFailedRecordPayload[] | null
}

export interface AiActionCancelledPayload {
  pendingActionId: string
  agentId: string
  toolName: string
  status: string
  tenantId: string | null
  organizationId: string | null
  userId: string
  resolvedByUserId: string
  resolvedAt: string
  executionResult: AiActionExecutionResultPayload | null
  reason?: string
}

export interface AiActionExpiredPayload {
  pendingActionId: string
  agentId: string
  toolName: string
  status: string
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  resolvedByUserId: null
  resolvedAt: string
  expiresAt?: string
  expiredAt?: string
}

export interface AiConversationSharedPayload {
  conversationId: string
  tenantId: string
  organizationId: string | null
  ownerUserId: string
  participantUserId: string
  role: string
  recipientUserIds?: string[]
}

export interface AiConversationUnsharedPayload {
  conversationId: string
  tenantId: string
  organizationId: string | null
  ownerUserId: string
  participantUserId: string
  recipientUserIds?: string[]
}

/**
 * Emitted (best-effort) when the input moderation gate blocks a turn and the
 * audit row is persisted. Carries category flags only — never prompt content.
 *
 * Spec `2026-06-04-ai-input-moderation-and-safety-identifiers`.
 */
export interface AiModerationFlagCreatedPayload {
  id: string
  tenantId: string
  organizationId: string | null
  agentId: string
  userId: string
  categories: string[]
}

/**
 * Emitted (persistent, best-effort) after an agent run and its steps/tool
 * calls are committed. Carries ids only — subscribers load content through
 * the `aiAgentRunReader` DI service.
 *
 * Spec `2026-10-21-chat-run-tracing-and-citations`.
 */
export interface AiAgentRunCompletedPayload {
  runId: string
  tenantId: string
  organizationId: string | null
  agentId: string
  channel: string
  status: string
  conversationId: string | null
}

export interface AiMcpToolPolicyUpdatedPayload {
  tenantId: string
  organizationId: string | null
  updatedByUserId: string | null
  updatedAt: string | null
  changedTools: string[]
}

export default eventsConfig
