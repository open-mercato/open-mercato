import { z } from 'zod'

/**
 * Tolerant parsing of the ElevenLabs post-call payloads (webhook `data` and `GET /v1/convai/conversations/{id}`
 * share the conversation shape). Known fields are validated, unknown ones are ignored, a malformed transcript
 * turn is skipped instead of failing the whole conversation.
 */

export const POST_CALL_TRANSCRIPTION_EVENT = 'post_call_transcription'
export const CALL_INITIATION_FAILURE_EVENT = 'call_initiation_failure'
export const HANDLED_POST_CALL_EVENTS = [POST_CALL_TRANSCRIPTION_EVENT, CALL_INITIATION_FAILURE_EVENT] as const
export type HandledPostCallEvent = (typeof HANDLED_POST_CALL_EVENTS)[number]

export function isHandledPostCallEvent(value: string): value is HandledPostCallEvent {
  return (HANDLED_POST_CALL_EVENTS as readonly string[]).includes(value)
}

const optionalString = z.string().nullable().optional()
const optionalNumber = z.number().nullable().optional()

export const postCallEnvelopeSchema = z
  .object({
    type: z.string().min(1).max(100),
    event_timestamp: optionalNumber,
    data: z
      .object({
        conversation_id: z.string().min(1).max(200),
        agent_id: optionalString,
        failure_reason: optionalString,
      })
      .loose(),
  })
  .loose()
export type PostCallEnvelope = z.infer<typeof postCallEnvelopeSchema>

const toolCallSchema = z
  .object({
    request_id: optionalString,
    tool_name: optionalString,
    params_as_json: optionalString,
    type: optionalString,
    tool_id: optionalString,
  })
  .loose()
export type RemoteToolCall = z.infer<typeof toolCallSchema>

const toolResultSchema = z
  .object({
    request_id: optionalString,
    tool_name: optionalString,
    result_value: z.unknown().optional(),
    is_error: z.boolean().nullable().optional(),
    tool_latency_secs: optionalNumber,
    tool_id: optionalString,
  })
  .loose()
export type RemoteToolResult = z.infer<typeof toolResultSchema>

const turnSchema = z
  .object({
    role: z.string(),
    message: optionalString,
    time_in_call_secs: optionalNumber,
    interrupted: z.boolean().nullable().optional(),
    tool_calls: z.array(z.unknown()).nullable().optional(),
    tool_results: z.array(z.unknown()).nullable().optional(),
  })
  .loose()

export type RemoteTranscriptTurn = {
  role: 'agent' | 'user' | 'other'
  message: string | null
  timeInCallSecs: number
  interrupted: boolean
  toolCalls: RemoteToolCall[]
  toolResults: RemoteToolResult[]
}

const metadataSchema = z
  .object({
    start_time_unix_secs: optionalNumber,
    accepted_time_unix_secs: optionalNumber,
    call_duration_secs: optionalNumber,
    termination_reason: optionalString,
    main_language: optionalString,
  })
  .loose()

const analysisSchema = z
  .object({
    call_successful: optionalString,
    transcript_summary: optionalString,
    data_collection_results: z.record(z.string(), z.unknown()).nullable().optional(),
    evaluation_criteria_results: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .loose()

const dataCollectionItemSchema = z.object({ value: z.unknown().optional() }).loose()
const evaluationItemSchema = z.object({ result: optionalString }).loose()

export type NormalizedRemoteConversation = {
  conversationId: string
  agentId: string | null
  status: string | null
  transcript: RemoteTranscriptTurn[]
  startTimeUnixSecs: number | null
  acceptedTimeUnixSecs: number | null
  durationSeconds: number | null
  terminationReason: string | null
  language: string | null
  callSuccessful: 'success' | 'failure' | 'unknown' | null
  transcriptSummary: string | null
  dataCollection: Record<string, unknown>
  evaluation: Record<string, string>
}

function parseList<T>(schema: z.ZodType<T>, values: unknown[] | null | undefined): T[] {
  const parsed: T[] = []
  for (const value of values ?? []) {
    const result = schema.safeParse(value)
    if (result.success) parsed.push(result.data)
  }
  return parsed
}

function normalizeRole(role: string): RemoteTranscriptTurn['role'] {
  if (role === 'agent') return 'agent'
  if (role === 'user') return 'user'
  return 'other'
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function nonNegative(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** Normalizes the webhook `data` object or the `GET /v1/convai/conversations/{id}` body. */
export function normalizeRemoteConversation(raw: unknown): NormalizedRemoteConversation | null {
  const root = readRecord(raw)
  if (!root) return null
  const conversationId = typeof root.conversation_id === 'string' ? root.conversation_id.trim() : ''
  if (!conversationId) return null

  const transcript: RemoteTranscriptTurn[] = []
  for (const entry of Array.isArray(root.transcript) ? root.transcript : []) {
    const turn = turnSchema.safeParse(entry)
    if (!turn.success) continue
    transcript.push({
      role: normalizeRole(turn.data.role),
      message: typeof turn.data.message === 'string' ? turn.data.message : null,
      timeInCallSecs: nonNegative(turn.data.time_in_call_secs) ?? 0,
      interrupted: turn.data.interrupted === true,
      toolCalls: parseList(toolCallSchema, turn.data.tool_calls),
      toolResults: parseList(toolResultSchema, turn.data.tool_results),
    })
  }

  const metadata = metadataSchema.safeParse(root.metadata ?? {})
  const analysis = analysisSchema.safeParse(root.analysis ?? {})
  const meta = metadata.success ? metadata.data : {}
  const facts = analysis.success ? analysis.data : {}

  const dataCollection: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(facts.data_collection_results ?? {})) {
    const item = dataCollectionItemSchema.safeParse(value)
    if (item.success && item.data.value !== undefined && item.data.value !== null) dataCollection[key] = item.data.value
  }
  const evaluation: Record<string, string> = {}
  for (const [key, value] of Object.entries(facts.evaluation_criteria_results ?? {})) {
    const item = evaluationItemSchema.safeParse(value)
    if (item.success && typeof item.data.result === 'string') evaluation[key] = item.data.result
  }
  const callSuccessful = facts.call_successful
  return {
    conversationId,
    agentId: typeof root.agent_id === 'string' ? root.agent_id : null,
    status: typeof root.status === 'string' ? root.status : null,
    transcript,
    startTimeUnixSecs: nonNegative(meta.start_time_unix_secs),
    acceptedTimeUnixSecs: nonNegative(meta.accepted_time_unix_secs),
    durationSeconds: nonNegative(meta.call_duration_secs),
    terminationReason: meta.termination_reason ?? null,
    language: meta.main_language ?? null,
    callSuccessful:
      callSuccessful === 'success' || callSuccessful === 'failure' || callSuccessful === 'unknown' ? callSuccessful : null,
    transcriptSummary: facts.transcript_summary?.trim() ? facts.transcript_summary.trim() : null,
    dataCollection,
    evaluation,
  }
}

/** Remote conversation states (`GET` `status`) that are final; anything else is still being processed. */
export const REMOTE_FINAL_STATUSES = ['done', 'failed'] as const

export function isRemoteConversationFinal(status: string | null): boolean {
  return status === null || (REMOTE_FINAL_STATUSES as readonly string[]).includes(status)
}
