/**
 * The AI SDK's structured-output failures, recognised structurally (by `name`)
 * so this module imports no AI SDK and survives the admission-queue crossing,
 * the same way `agentRunHttp` recognises provider refusals.
 *
 *  - `AI_NoObjectGeneratedError`: the model answered, but its answer is not JSON
 *    or does not match the schema the model was given. The answer text rides on
 *    the error.
 *  - `AI_NoOutputGeneratedError`: the tool loop ended without a final answer
 *    (for example the step budget ran out while the model was still calling
 *    tools). There is no text to recover.
 *
 * Neither is a crash: the run happened and produced an unusable answer. The
 * native runner hands what was recovered to the normal output checks, so the
 * failure is judged by the agent's AUTHORED schema and recorded as a schema
 * guardrail check, exactly like an answer that parsed but failed validation.
 */

export type StructuredOutputFailure = {
  reason: 'no_object' | 'no_output'
  recovered: unknown
  usage: { inputTokens?: number; outputTokens?: number } | null
}

const NO_OBJECT_ERROR = 'AI_NoObjectGeneratedError'
const NO_OUTPUT_ERROR = 'AI_NoOutputGeneratedError'
const JSON_FENCE_RE = /```(?:json)?\s*\n([\s\S]*?)\n```/

type ErrorLike = { name?: unknown; text?: unknown; usage?: unknown; cause?: unknown }

function asErrorLike(value: unknown): ErrorLike | null {
  return value && typeof value === 'object' ? (value as ErrorLike) : null
}

function findFailure(err: unknown): ErrorLike | null {
  const direct = asErrorLike(err)
  if (!direct) return null
  if (direct.name === NO_OBJECT_ERROR || direct.name === NO_OUTPUT_ERROR) return direct
  const cause = asErrorLike(direct.cause)
  if (cause && (cause.name === NO_OBJECT_ERROR || cause.name === NO_OUTPUT_ERROR)) return cause
  return null
}

/** Parse the model's raw answer text; `undefined` when it holds no JSON value. */
export function parseModelAnswerText(text: unknown): unknown {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const candidates = [trimmed]
  const fenced = JSON_FENCE_RE.exec(trimmed)
  if (fenced) candidates.push(fenced[1].trim())
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as unknown
    } catch {
      continue
    }
  }
  return undefined
}

function readUsage(usage: unknown): StructuredOutputFailure['usage'] {
  const record = asErrorLike(usage) as { inputTokens?: unknown; outputTokens?: unknown } | null
  if (!record) return null
  const inputTokens = typeof record.inputTokens === 'number' ? record.inputTokens : undefined
  const outputTokens = typeof record.outputTokens === 'number' ? record.outputTokens : undefined
  return inputTokens === undefined && outputTokens === undefined ? null : { inputTokens, outputTokens }
}

export function readStructuredOutputFailure(err: unknown): StructuredOutputFailure | null {
  const failure = findFailure(err)
  if (!failure) return null
  if (failure.name === NO_OUTPUT_ERROR) return { reason: 'no_output', recovered: undefined, usage: null }
  return { reason: 'no_object', recovered: parseModelAnswerText(failure.text), usage: readUsage(failure.usage) }
}

export function describeStructuredOutputFailure(failure: StructuredOutputFailure): string {
  return failure.reason === 'no_output'
    ? 'the model ended without a final structured answer'
    : 'the model answer did not match the structured-output schema'
}

/** Trace span attribute value (`om.step.kind`) marking the bounded 1-turn repair step. */
export const STRUCTURED_OUTPUT_REPAIR_STEP_KIND = 'structured_output_repair' as const

export type StructuredOutputRepairReason = 'no_object' | 'no_output' | 'schema_invalid'

export type RepairToolObservation = {
  toolName: string
  args?: unknown
  result?: unknown
  error?: string
}

const MAX_VALIDATION_ISSUES = 15
const MAX_ISSUE_MESSAGE_CHARS = 160
const MAX_VALIDATION_SUMMARY_CHARS = 1500
const MAX_PREVIOUS_OUTPUT_CHARS = 2000
const MAX_TOOL_OBSERVATION_ITEM_CHARS = 600
const MAX_TOOL_OBSERVATIONS_TOTAL_CHARS = 4000

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}/g,
  /\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?[^\s"',;]{6,}["']?/gi,
]

function redactRepairText(text: string): string {
  let cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]')
  }
  return cleaned
}

function truncateBounded(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 15))}...[truncated]`
}

function stringifyBounded(value: unknown, maxChars: number): string {
  let raw: string
  if (typeof value === 'string') {
    raw = value
  } else {
    try {
      raw = JSON.stringify(value) ?? 'null'
    } catch {
      raw = String(value)
    }
  }
  return truncateBounded(redactRepairText(raw), maxChars)
}

/** Read raw answer text from an `AI_NoObjectGeneratedError` (direct or 1-level cause). */
export function readStructuredOutputRawText(err: unknown): string | undefined {
  const failure = findFailure(err)
  if (!failure || failure.name !== NO_OBJECT_ERROR || typeof failure.text !== 'string') return undefined
  const trimmed = failure.text.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

type ZodIssueLike = {
  path?: ReadonlyArray<PropertyKey>
  code?: unknown
  message?: unknown
}

/**
 * Formats Zod validation issues into a concise, bounded, redacted bullet list
 * suitable for the 1-turn repair prompt (deterministic across offline replays).
 */
export function formatZodValidationErrors(
  error: { issues?: ReadonlyArray<ZodIssueLike>; message?: string },
  maxIssues = MAX_VALIDATION_ISSUES,
): string {
  const issues = Array.isArray(error.issues) ? error.issues : []
  if (issues.length === 0) {
    const fallback = typeof error.message === 'string' && error.message.trim().length > 0
      ? error.message.trim()
      : 'output did not match schema'
    return truncateBounded(`- (root): ${redactRepairText(fallback).replace(/\s+/g, ' ')}`, MAX_VALIDATION_SUMMARY_CHARS)
  }
  const lines: string[] = []
  const shown = issues.slice(0, maxIssues)
  for (const issue of shown) {
    const path = issue.path && issue.path.length > 0
      ? issue.path.map((segment: PropertyKey) => String(segment)).join('.')
      : '(root)'
    const code = typeof issue.code === 'string' && issue.code.length > 0 ? ` (${issue.code})` : ''
    const rawMsg = typeof issue.message === 'string' && issue.message.trim().length > 0
      ? issue.message.trim()
      : 'invalid value'
    const message = truncateBounded(redactRepairText(rawMsg).replace(/\s+/g, ' '), MAX_ISSUE_MESSAGE_CHARS)
    lines.push(`- ${path}: ${message}${code}`)
  }
  if (issues.length > maxIssues) {
    lines.push(`- ... and ${issues.length - maxIssues} more validation issue(s)`)
  }
  return truncateBounded(lines.join('\n'), MAX_VALIDATION_SUMMARY_CHARS)
}

function formatToolObservations(toolCalls: readonly RepairToolObservation[] | undefined): string | null {
  if (!toolCalls || toolCalls.length === 0) return null
  const lines: string[] = []
  let totalChars = 0
  for (const call of toolCalls) {
    const payload = call.error
      ? `error=${stringifyBounded(call.error, MAX_TOOL_OBSERVATION_ITEM_CHARS)}`
      : `result=${stringifyBounded(call.result, MAX_TOOL_OBSERVATION_ITEM_CHARS)}`
    const line = `- ${call.toolName}: ${payload}`
    if (totalChars + line.length + 1 > MAX_TOOL_OBSERVATIONS_TOTAL_CHARS) {
      lines.push('- ... additional tool observations omitted for brevity')
      break
    }
    lines.push(line)
    totalChars += line.length + 1
  }
  return lines.length > 0 ? lines.join('\n') : null
}

/**
 * Builds a deterministic, bounded, tool-free repair prompt for one formatting
 * retry. Reuses the primary call's `renderedInput` verbatim (preserving any
 * untrusted-input nonce delimiters) and never injects timestamps or random ids
 * so offline `modelReplay` matches the request deterministically.
 */
export function buildStructuredOutputRepairPrompt(args: {
  renderedInput: string
  failureReason: StructuredOutputRepairReason
  validationSummary: string
  previousOutput?: unknown
  toolCalls?: readonly RepairToolObservation[]
}): string {
  const sections: string[] = [args.renderedInput]
  const toolSummary = formatToolObservations(args.toolCalls)
  if (toolSummary) {
    sections.push(`[PRIOR_TOOL_OBSERVATIONS]\n${toolSummary}`)
  }
  if (args.previousOutput !== undefined) {
    sections.push(`[PREVIOUS_INVALID_OUTPUT]\n${stringifyBounded(args.previousOutput, MAX_PREVIOUS_OUTPUT_CHARS)}`)
  }
  const reasonLine =
    args.failureReason === 'no_output'
      ? 'The previous attempt ended without a final structured JSON answer.'
      : args.failureReason === 'no_object'
        ? 'The previous attempt could not be parsed as a valid structured JSON object.'
        : 'The previous JSON object failed output schema validation.'
  const summary = truncateBounded(redactRepairText(args.validationSummary), MAX_VALIDATION_SUMMARY_CHARS)
  sections.push(
    [
      '[STRUCTURED_OUTPUT_REPAIR]',
      `${reasonLine} Fix the validation errors below using only the input and prior tool observations above. Do NOT call any tools. Return ONLY the valid structured JSON matching the required output schema.`,
      summary,
    ].join('\n'),
  )
  return sections.join('\n\n')
}
