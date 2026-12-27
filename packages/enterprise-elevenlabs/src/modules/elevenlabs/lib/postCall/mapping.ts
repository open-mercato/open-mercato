import type { IngestPhoneCallInput, TranscriptSegmentInput } from '@open-mercato/core/modules/phone_calls/data/validators'
import { TRANSCRIPT_MAX_SEGMENTS, TRANSCRIPT_MAX_SEGMENT_TEXT } from '@open-mercato/core/modules/phone_calls/data/validators'
import type { ElevenLabsChannel } from '../../data/entities'
import { VOICE_CONVERSATION_SUMMARY_MAX_LENGTH } from '../../data/validators'
import { ELEVENLABS_PROVIDER_KEY } from './constants'
import type { NormalizedRemoteConversation, RemoteToolResult, RemoteTranscriptTurn } from './payload'

/** Terminal outcome of one post-call event, before anything is written. */
export type PostCallResolution =
  | { kind: 'completed'; outcome: string; summary: string | null; collected: Record<string, unknown> }
  | { kind: 'missed'; outcome: 'missed'; reason: string }
  | { kind: 'failed'; outcome: 'failed'; errorCode: string }

export type ConversationFacts = {
  id: string
  tenantId: string
  organizationId: string
  channel: ElevenLabsChannel | string
  subjectEntityType: string | null
  subjectId: string | null
  context: Record<string, unknown> | null
  requestedAt: Date
  bindingName: string | null
  remoteAgentId: string | null
  remoteConversationId: string
}

export type ProvisionedToolIndex = { remoteToolIds: ReadonlySet<string>; remoteToolNames: ReadonlySet<string> }

const CALL_INITIATION_MISSED_REASONS = new Set(['busy', 'no-answer', 'no_answer'])

export function resolveCallInitiationFailure(failureReason: string | null | undefined): PostCallResolution {
  const reason = (failureReason ?? 'unknown').trim().toLowerCase() || 'unknown'
  if (CALL_INITIATION_MISSED_REASONS.has(reason)) return { kind: 'missed', outcome: 'missed', reason }
  return { kind: 'failed', outcome: 'failed', errorCode: 'elevenlabs_call_initiation_failed' }
}

/**
 * Maps ElevenLabs analysis to the agent output `{ outcome, summary, collected }`. A data-collection item named
 * `outcome` (string) is the agent's own outcome (e.g. `booked`); otherwise a finished conversation is
 * `completed`. A conversation ElevenLabs reports as `failed` settles the run as an error.
 */
export function resolveTranscriptionOutcome(remote: NormalizedRemoteConversation): PostCallResolution {
  if (remote.status === 'failed') return { kind: 'failed', outcome: 'failed', errorCode: 'elevenlabs_conversation_failed' }
  const declared = remote.dataCollection.outcome
  const outcome = typeof declared === 'string' && declared.trim() ? declared.trim().slice(0, 100) : 'completed'
  const summary = remote.transcriptSummary ? remote.transcriptSummary.slice(0, VOICE_CONVERSATION_SUMMARY_MAX_LENGTH) : null
  return { kind: 'completed', outcome, summary, collected: { ...remote.dataCollection } }
}

function readString(record: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function unixToDate(seconds: number | null): Date | null {
  return seconds === null ? null : new Date(Math.round(seconds * 1000))
}

const CUSTOMER_PERSON_SUBJECT_TYPES = new Set([
  'customers:person',
  'customers.person',
  'customers:customer_person_profile',
  'customers:customer_entity',
])

export function isCustomerPersonSubject(entityType: string | null | undefined): boolean {
  return !!entityType && CUSTOMER_PERSON_SUBJECT_TYPES.has(entityType)
}

function buildPersonParticipant(conversation: ConversationFacts): IngestPhoneCallInput['participants'][number] {
  const subject = readRecord(conversation.context?.subject)
  const metadata: Record<string, unknown> = {}
  if (conversation.subjectId) {
    metadata.subjectEntityType = conversation.subjectEntityType
    metadata.subjectId = conversation.subjectId
    if (isCustomerPersonSubject(conversation.subjectEntityType)) metadata.personId = conversation.subjectId
  }
  return {
    role: 'callee',
    providerParticipantId: null,
    displayName: readString(subject, 'displayName'),
    phoneNumber: readString(subject, 'phoneNumber') ?? readString(subject, 'phone'),
    email: readString(subject, 'email'),
    metadata,
  }
}

export function buildPhoneCallIngestInput(params: {
  conversation: ConversationFacts
  remote: NormalizedRemoteConversation | null
  resolution: PostCallResolution
  eventType: string
  integrationId: string
}): IngestPhoneCallInput {
  const { conversation, remote, resolution } = params
  const startedAt = unixToDate(remote?.startTimeUnixSecs ?? null) ?? conversation.requestedAt
  const answeredAt = resolution.kind === 'completed'
    ? unixToDate(remote?.acceptedTimeUnixSecs ?? null) ?? startedAt
    : null
  const durationSeconds = remote?.durationSeconds !== null && remote?.durationSeconds !== undefined
    ? Math.round(remote.durationSeconds)
    : null
  const endedAt = durationSeconds !== null ? new Date(startedAt.getTime() + durationSeconds * 1000) : null
  const evaluation = remote?.evaluation ?? {}
  return {
    tenantId: conversation.tenantId,
    organizationId: conversation.organizationId,
    providerKey: ELEVENLABS_PROVIDER_KEY,
    integrationId: params.integrationId,
    externalCallId: conversation.remoteConversationId,
    externalConversationId: conversation.remoteConversationId,
    direction: conversation.channel === 'phone_outbound' ? 'outbound' : 'web',
    status: resolution.kind,
    participants: [
      {
        role: 'agent',
        providerParticipantId: remote?.agentId ?? conversation.remoteAgentId,
        displayName: conversation.bindingName,
        phoneNumber: null,
        email: null,
        metadata: {},
      },
      buildPersonParticipant(conversation),
    ],
    recording: null,
    startedAt,
    answeredAt,
    endedAt,
    durationSeconds,
    providerFacts: {
      channel: conversation.channel,
      omConversationId: conversation.id,
      terminationReason: remote?.terminationReason ?? null,
      analysis: {
        callSuccessful: remote?.callSuccessful ?? null,
        evaluation,
        dataCollectionKeys: Object.keys(remote?.dataCollection ?? {}),
      },
      ...(resolution.kind === 'missed' ? { failureReason: resolution.reason } : {}),
    },
    rawPayload: {
      eventType: params.eventType,
      conversationId: conversation.remoteConversationId,
      agentId: remote?.agentId ?? conversation.remoteAgentId,
      remoteStatus: remote?.status ?? null,
    },
  }
}

function segmentRole(role: RemoteTranscriptTurn['role']): TranscriptSegmentInput['role'] {
  if (role === 'agent') return 'agent'
  if (role === 'user') return 'callee'
  return 'unknown'
}

/** One segment per spoken turn; tool-only turns (no message) are left out. */
export function buildTranscriptSegments(transcript: RemoteTranscriptTurn[]): TranscriptSegmentInput[] {
  const spoken = transcript.filter((turn) => typeof turn.message === 'string' && turn.message.trim().length > 0)
  return spoken.slice(0, TRANSCRIPT_MAX_SEGMENTS).map((turn, index) => {
    const next = spoken[index + 1]
    return {
      role: segmentRole(turn.role),
      speaker: null,
      startSec: turn.timeInCallSecs,
      endSec: next && next.timeInCallSecs >= turn.timeInCallSecs ? next.timeInCallSecs : null,
      text: (turn.message ?? '').trim().slice(0, TRANSCRIPT_MAX_SEGMENT_TEXT),
    }
  })
}

type TraceToolCall = {
  toolName: string
  requestSummary?: unknown
  responseSummary?: unknown
  status: 'ok' | 'error'
  latencyMs?: number
}

export type TraceSpan = {
  externalSpanId: string
  parentExternalSpanId?: string | null
  sequence: number
  name: string
  kind: 'llm' | 'tool' | 'system'
  startedAt: string
  endedAt?: string | null
  durationMs?: number | null
  status: 'ok' | 'error'
  attributes?: Record<string, unknown>
  toolCalls?: TraceToolCall[]
}

/** Envelope for `agent_orchestrator.trace.ingest`. Never carries run status or output: those are settled by `complete()`. */
export type TraceIngestEnvelope = {
  runtime: 'external'
  externalRunId: string
  agentId: string
  spans: TraceSpan[]
}

function parseParams(value: string | null | undefined): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return { raw: value.slice(0, 2000) }
  }
}

function isProvisionedTool(index: ProvisionedToolIndex, toolId: string | null | undefined, toolName: string | null | undefined): boolean {
  return (!!toolId && index.remoteToolIds.has(toolId)) || (!!toolName && index.remoteToolNames.has(toolName))
}

/**
 * One `llm` span per agent turn and one `tool` span per transcript tool call, de-duplicated by the
 * transcript `request_id`. Calls to OM-provisioned tools are skipped: the AO tool gateway already
 * recorded them live as tool spans of the same run, so the turn only lists their request ids.
 * Span ids are derived from the transcript position and `request_id`, so a re-delivery appends nothing.
 */
export function buildTraceIngestEnvelope(params: {
  omConversationId: string
  agentId: string
  remote: NormalizedRemoteConversation
  provisioned: ProvisionedToolIndex
  fallbackStart: Date
}): TraceIngestEnvelope {
  const { remote } = params
  const baseMs = remote.startTimeUnixSecs !== null ? remote.startTimeUnixSecs * 1000 : params.fallbackStart.getTime()
  const callEndMs = remote.durationSeconds !== null ? baseMs + remote.durationSeconds * 1000 : null
  const results = new Map<string, RemoteToolResult>()
  for (const turn of remote.transcript) {
    for (const result of turn.toolResults) {
      if (result.request_id && !results.has(result.request_id)) results.set(result.request_id, result)
    }
  }

  const spans: TraceSpan[] = []
  const seenRequests = new Set<string>()
  let sequence = 0
  remote.transcript.forEach((turn, turnIndex) => {
    if (turn.role !== 'agent') return
    const startMs = baseMs + turn.timeInCallSecs * 1000
    const nextTurn = remote.transcript.slice(turnIndex + 1).find((candidate) => candidate.timeInCallSecs * 1000 + baseMs >= startMs)
    const endMs = nextTurn ? baseMs + nextTurn.timeInCallSecs * 1000 : callEndMs && callEndMs >= startMs ? callEndMs : startMs
    const turnSpanId = `elevenlabs:turn:${turnIndex}`
    const omToolRequestIds: string[] = []
    const toolSpans: TraceSpan[] = []
    turn.toolCalls.forEach((call, callIndex) => {
      const requestId = call.request_id?.trim() || `${turnIndex}:${callIndex}`
      if (seenRequests.has(requestId)) return
      seenRequests.add(requestId)
      if (isProvisionedTool(params.provisioned, call.tool_id, call.tool_name)) {
        omToolRequestIds.push(requestId)
        return
      }
      const result = results.get(requestId)
      const latencyMs = typeof result?.tool_latency_secs === 'number' && result.tool_latency_secs >= 0
        ? Math.round(result.tool_latency_secs * 1000)
        : undefined
      const status: 'ok' | 'error' = result?.is_error === true ? 'error' : 'ok'
      const toolName = call.tool_name?.trim() || 'unknown_tool'
      toolSpans.push({
        externalSpanId: `elevenlabs:tool:${requestId}`,
        parentExternalSpanId: turnSpanId,
        sequence: 0,
        name: `tool.${toolName}`,
        kind: 'tool',
        startedAt: new Date(startMs).toISOString(),
        endedAt: latencyMs !== undefined ? new Date(startMs + latencyMs).toISOString() : null,
        durationMs: latencyMs ?? null,
        status,
        attributes: { provider: ELEVENLABS_PROVIDER_KEY, requestId, toolType: call.type ?? null },
        toolCalls: [
          {
            toolName,
            requestSummary: parseParams(call.params_as_json),
            responseSummary: result?.result_value,
            status,
            ...(latencyMs !== undefined ? { latencyMs } : {}),
          },
        ],
      })
    })
    spans.push({
      externalSpanId: turnSpanId,
      parentExternalSpanId: null,
      sequence: sequence++,
      name: 'elevenlabs.agent_turn',
      kind: 'llm',
      startedAt: new Date(startMs).toISOString(),
      endedAt: new Date(endMs).toISOString(),
      durationMs: Math.max(0, Math.round(endMs - startMs)),
      status: 'ok',
      attributes: {
        provider: ELEVENLABS_PROVIDER_KEY,
        turnIndex,
        timeInCallSecs: turn.timeInCallSecs,
        messageChars: turn.message?.length ?? 0,
        interrupted: turn.interrupted,
        ...(omToolRequestIds.length > 0 ? { omToolRequestIds } : {}),
      },
    })
    for (const toolSpan of toolSpans) spans.push({ ...toolSpan, sequence: sequence++ })
  })
  return { runtime: 'external', externalRunId: params.omConversationId, agentId: params.agentId, spans }
}
