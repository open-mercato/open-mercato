import type { ElevenLabsConversation } from '../data/entities'

/**
 * Payload of every `elevenlabs.conversation.*` lifecycle event. Ids, status, outcome and timing only:
 * no transcript, summary, collected data or invitee, and the subject only as entity type + id, so it is safe
 * for `clientBroadcast` and for external delivery through the `webhooks` module.
 */
export type ConversationEventPayload = {
  id: string
  conversationId: string
  bindingId: string
  agentRunId: string | null
  workflowInstanceId: string | null
  phoneCallId: string | null
  channel: string
  status: string
  outcome: string | null
  subjectEntityType: string | null
  subjectId: string | null
  requestedAt: string | null
  answeredAt: string | null
  endedAt: string | null
  durationSec: number | null
  tenantId: string
  organizationId: string
}

type ConversationEventSource = Pick<
  ElevenLabsConversation,
  | 'id'
  | 'bindingId'
  | 'agentRunId'
  | 'phoneCallId'
  | 'channel'
  | 'status'
  | 'outcome'
  | 'subjectEntityType'
  | 'subjectId'
  | 'context'
  | 'requestedAt'
  | 'answeredAt'
  | 'endedAt'
  | 'tenantId'
  | 'organizationId'
>

/** Reads the workflow origin stored in the conversation context by the runtime runner. */
export function conversationWorkflowInstanceId(conversation: Pick<ElevenLabsConversation, 'context'>): string | null {
  const value = conversation.context?.workflowInstanceId
  return typeof value === 'string' && value ? value : null
}

function toIso(value: Date | null | undefined): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null
}

/** Talk time in whole seconds (answer to end); null until both are known. */
export function conversationDurationSec(conversation: Pick<ElevenLabsConversation, 'answeredAt' | 'endedAt'>): number | null {
  const answered = conversation.answeredAt?.getTime()
  const ended = conversation.endedAt?.getTime()
  if (answered === undefined || ended === undefined || Number.isNaN(answered) || Number.isNaN(ended)) return null
  const seconds = Math.round((ended - answered) / 1000)
  return seconds >= 0 ? seconds : null
}

export function buildConversationEventPayload(conversation: ConversationEventSource): ConversationEventPayload {
  return {
    id: conversation.id,
    conversationId: conversation.id,
    bindingId: conversation.bindingId,
    agentRunId: conversation.agentRunId ?? null,
    workflowInstanceId: conversationWorkflowInstanceId(conversation),
    phoneCallId: conversation.phoneCallId ?? null,
    channel: conversation.channel,
    status: conversation.status,
    outcome: conversation.outcome ?? null,
    subjectEntityType: conversation.subjectEntityType ?? null,
    subjectId: conversation.subjectId ?? null,
    requestedAt: toIso(conversation.requestedAt),
    answeredAt: toIso(conversation.answeredAt),
    endedAt: toIso(conversation.endedAt),
    durationSec: conversationDurationSec(conversation),
    tenantId: conversation.tenantId,
    organizationId: conversation.organizationId,
  }
}
