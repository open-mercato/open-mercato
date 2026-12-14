import { createHash } from 'node:crypto'
import { ELEVENLABS_CONVERSATION_ID_PARAM } from './constants'

export type ToolRouteErrorCode = 'not_allowed' | 'expired' | 'invalid_arguments' | 'conflict' | 'unavailable'

export const TOOL_ROUTE_ERROR_CODES: readonly ToolRouteErrorCode[] = [
  'not_allowed',
  'expired',
  'invalid_arguments',
  'conflict',
  'unavailable',
]

/** Deterministic JSON: object keys sorted at every level, so equal arguments hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  return 'null'
}

/**
 * Width of the replay window. A tool call that times out on the ElevenLabs side (`response_timeout_secs`,
 * 5-300 s, provisioned at the OM budget + 1 s) is typically re-issued by the LLM within seconds, so a
 * repeat inside this window replays the stored result. A later identical call (the caller asking again
 * minutes on) executes afresh instead of replaying a stale answer for the rest of the conversation.
 */
export const TOOL_IDEMPOTENCY_WINDOW_MS = 120_000

export function toolIdempotencyBucket(now: Date): number {
  return Math.floor(now.getTime() / TOOL_IDEMPOTENCY_WINDOW_MS)
}

/**
 * Gateway idempotency key (spec Flow 2, Phase 0): ElevenLabs sends no tool call id, so a repeated
 * call is recognised by `sha256(conversation_id + toolName + canonical args + time bucket)`. The bucket
 * (fixed 120 s, epoch-aligned) bounds replays without any gateway support: two identical calls replay
 * only when they fall in the same bucket, so never more than 120 s apart. A retry that straddles a
 * bucket boundary executes again, which is the pre-idempotency behaviour (tools stay idempotent per
 * conversation where they write).
 */
export function buildToolIdempotencyKey(remoteConversationId: string, toolName: string, args: unknown, now: Date = new Date()): string {
  return createHash('sha256')
    .update(remoteConversationId, 'utf8')
    .update('\u0000', 'utf8')
    .update(toolName, 'utf8')
    .update('\u0000', 'utf8')
    .update(canonicalJson(args), 'utf8')
    .update('\u0000', 'utf8')
    .update(String(toolIdempotencyBucket(now)), 'utf8')
    .digest('hex')
}

export type ParsedToolBody =
  | { ok: true; remoteConversationId: string; args: Record<string, unknown> }
  | { ok: false }

/** Splits the server-set `conversation_id` from the LLM-filled arguments. */
export function parseToolBody(body: unknown): ParsedToolBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false }
  const { [ELEVENLABS_CONVERSATION_ID_PARAM]: conversationId, ...args } = body as Record<string, unknown>
  if (typeof conversationId !== 'string') return { ok: false }
  const trimmed = conversationId.trim()
  if (!trimmed || trimmed.length > 200) return { ok: false }
  return { ok: true, remoteConversationId: trimmed, args }
}

const NOT_ALLOWED_CODES = new Set([
  'tool_not_allowed',
  'agent_principal_missing',
  'NOT_FOUND',
  'NOT_EXPOSED',
  'UNAUTHORIZED',
  'MUTATION_NOT_ALLOWED',
  'MUTATION_REQUIRES_APPROVAL',
  'MUTATION_REQUESTER_UNRESOLVED',
  'SUBJECT_MISMATCH',
  'AGENT_POLICY_DENIED',
])
const EXPIRED_CODES = new Set(['run_not_found', 'run_not_active'])
const INVALID_ARGUMENT_CODES = new Set(['invalid_request', 'VALIDATION_ERROR'])
const CONFLICT_CODES = new Set(['duplicate_call'])

/**
 * Maps a gateway or executor refusal to the safe code the agent may speak about. Everything not
 * listed — rate limits (`RATE_LIMITED`, `RATE_LIMIT_UNAVAILABLE`), timeouts and execution errors —
 * becomes `unavailable`; internals never reach ElevenLabs.
 */
export function mapGatewayError(code: string): ToolRouteErrorCode {
  if (NOT_ALLOWED_CODES.has(code)) return 'not_allowed'
  if (EXPIRED_CODES.has(code)) return 'expired'
  if (INVALID_ARGUMENT_CODES.has(code)) return 'invalid_arguments'
  if (CONFLICT_CODES.has(code)) return 'conflict'
  return 'unavailable'
}
