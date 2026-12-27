/**
 * Shared enums + error type for the Phase 3 WS-C mutation approval gate
 * (spec §8 `AiPendingAction` + §9 server contract).
 *
 * These values are referenced by the entity, the repository, the
 * `/api/ai/actions/*` routes (Steps 5.7 / 5.8 / 5.9), and the cleanup
 * worker (Step 5.12). Colocated here so every consumer shares the same
 * source of truth.
 */

export const AI_PENDING_ACTION_STATUSES = [
  'pending',
  'confirmed',
  'cancelled',
  'expired',
  'executing',
  'failed',
] as const

export type AiPendingActionStatus = (typeof AI_PENDING_ACTION_STATUSES)[number]

export const AI_PENDING_ACTION_QUEUE_MODES = ['inline', 'stack'] as const

export type AiPendingActionQueueMode = (typeof AI_PENDING_ACTION_QUEUE_MODES)[number]

export const AI_PENDING_ACTION_CHANNELS = ['agent', 'mcp', 'tools-api'] as const

export type AiPendingActionChannel = (typeof AI_PENDING_ACTION_CHANNELS)[number]

export const AI_PENDING_ACTION_OPERATIONS = [
  'create',
  'update',
  'delete',
  'transfer',
  'reindex',
  'accept',
  'transition',
  'execute',
] as const

export type AiPendingActionOperation = (typeof AI_PENDING_ACTION_OPERATIONS)[number]

export const AI_RAW_TOOL_AGENT_ID = 'ai_assistant.raw_tool'

export const AI_PENDING_ACTION_APPROVE_FEATURE = 'ai_assistant.pending_actions.approve'

export const NO_RESOLVER_SIDE_EFFECTS_MESSAGE =
  'Tool did not declare a field-diff resolver; action will proceed without a preview.'

/**
 * Allowed state-machine edges for `AiPendingAction.status`:
 *
 * ```
 *     pending ──┬─▶ confirmed ──▶ executing ──┬─▶ failed
 *               │                             └─▶ confirmed (terminal success with executionResult)
 *               ├─▶ cancelled
 *               └─▶ expired
 * ```
 *
 * Every other transition is rejected with `AiPendingActionStateError`.
 */
export const AI_PENDING_ACTION_ALLOWED_TRANSITIONS: Record<
  AiPendingActionStatus,
  ReadonlyArray<AiPendingActionStatus>
> = {
  pending: ['confirmed', 'cancelled', 'expired'],
  confirmed: ['executing'],
  executing: ['confirmed', 'failed'],
  cancelled: [],
  expired: [],
  failed: [],
}

export const AI_PENDING_ACTION_TERMINAL_STATUSES: ReadonlyArray<AiPendingActionStatus> = [
  'confirmed',
  'cancelled',
  'expired',
  'failed',
]

/**
 * Per-record batch diff entry, mirrored in `AiPendingAction.records`.
 *
 * When present, the batch diff is authoritative and `fieldDiff` at the
 * top level is ignored by every consumer (spec §8 rule 2).
 */
export type AiPendingActionRecordDiff = {
  recordId: string
  entityType: string
  label: string
  fieldDiff: AiPendingActionFieldDiff[]
  recordVersion: string | null
  attachmentIds?: string[]
}

/**
 * Per-record failure shape populated by the confirm handler (Step 5.8)
 * when partial success occurs inside a batch.
 */
export type AiPendingActionFailedRecord = {
  recordId: string
  error: { code: string; message: string }
}

export type AiPendingActionFieldDiff = {
  field: string
  fieldLabel?: string
  before: unknown
  after: unknown
  beforeDisplay?: unknown
  afterDisplay?: unknown
}

/**
 * Structured error context the confirm-executor stamps on
 * `executionResult.error` when a tool handler throws. Additive — every
 * field is optional so older serialized snapshots remain valid.
 *
 *  - `details`: free-form structured payload extracted from the thrown
 *    error (e.g. ZodError `issues`, `cause`, custom error properties).
 *    Forwarded verbatim to the operator's "Fix with AI" prompt so the
 *    model can correct the call instead of staring at "Invalid input".
 *  - `input`: a JSON-serializable echo of the arguments the handler was
 *    invoked with. Lets the model compare what it sent vs. what the
 *    schema expected. PII-redaction is the caller's responsibility (the
 *    confirm-executor passes through `normalizedInput` which has already
 *    been Zod-parsed and stripped of unknown keys).
 *  - `name`: the constructor name of the thrown error (e.g. `ZodError`,
 *    `TypeError`) — useful when the message is generic.
 *  - `stack`: short stack snippet for handler-side diagnostics. Kept off
 *    by default (only populated when `OM_AI_INCLUDE_HANDLER_STACK=1`).
 */
export type AiPendingActionExecutionErrorDetails = {
  issues?: Array<{ path?: (string | number)[]; message?: string; code?: string }>
  fieldErrors?: Record<string, string[]>
  cause?: unknown
  [key: string]: unknown
}

export type AiPendingActionReconciliationOutcome = 'applied' | 'not_applied'

export type AiPendingActionReconciliationMetadata = {
  outcome: AiPendingActionReconciliationOutcome
  auditVerified: true
  reconciledByUserId: string
  reconciledAt: string
  reason?: string
}

export type AiPendingActionExecutionResult = {
  recordId?: string
  commandName?: string
  error?: {
    code: string
    message: string
    name?: string
    details?: AiPendingActionExecutionErrorDetails
    input?: unknown
    stack?: string
  }
  reconciliation?: AiPendingActionReconciliationMetadata
}

/**
 * Thrown by the repository when a caller attempts an illegal status
 * transition (e.g. `confirmed → pending`). Callers at the route layer
 * turn this into a `409 Conflict` response.
 */
export class AiPendingActionStateError extends Error {
  public readonly code = 'ai_pending_action_invalid_transition'

  constructor(
    public readonly from: AiPendingActionStatus,
    public readonly to: AiPendingActionStatus,
  ) {
    super(`Illegal AiPendingAction status transition: ${from} → ${to}`)
    this.name = 'AiPendingActionStateError'
  }
}

export function isAiPendingActionStatus(
  value: unknown,
): value is AiPendingActionStatus {
  return (
    typeof value === 'string' &&
    (AI_PENDING_ACTION_STATUSES as readonly string[]).includes(value)
  )
}

export function isAiPendingActionQueueMode(
  value: unknown,
): value is AiPendingActionQueueMode {
  return (
    typeof value === 'string' &&
    (AI_PENDING_ACTION_QUEUE_MODES as readonly string[]).includes(value)
  )
}

export function isAiPendingActionChannel(
  value: unknown,
): value is AiPendingActionChannel {
  return (
    typeof value === 'string' &&
    (AI_PENDING_ACTION_CHANNELS as readonly string[]).includes(value)
  )
}

export function isTerminalAiPendingActionStatus(
  status: AiPendingActionStatus,
): boolean {
  return AI_PENDING_ACTION_TERMINAL_STATUSES.includes(status)
}

export function isAllowedAiPendingActionTransition(
  from: AiPendingActionStatus,
  to: AiPendingActionStatus,
): boolean {
  return (AI_PENDING_ACTION_ALLOWED_TRANSITIONS[from] ?? []).includes(to)
}

/**
 * Default TTL for a pending action (spec §8 rule `expiresAt defaults to 10 min;
 * overridable per agent`). The runtime default is 15 min here because the
 * Step 5.5 brief pins it there; the repo reads `AI_PENDING_ACTION_TTL_SECONDS`
 * from the environment to allow override without a code change.
 */
export const AI_PENDING_ACTION_DEFAULT_TTL_SECONDS = 900
export const AI_PENDING_ACTION_TTL_ENV_VAR = 'AI_PENDING_ACTION_TTL_SECONDS'

export function resolveAiPendingActionTtlSeconds(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[AI_PENDING_ACTION_TTL_ENV_VAR]
  if (raw == null) return AI_PENDING_ACTION_DEFAULT_TTL_SECONDS
  const parsed = Number.parseInt(String(raw), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return AI_PENDING_ACTION_DEFAULT_TTL_SECONDS
  }
  return parsed
}

export const MCP_PENDING_ACTION_DEFAULT_TTL_SECONDS = 86400
export const MCP_PENDING_ACTION_TTL_ENV_VAR = 'OM_MCP_PENDING_ACTION_TTL_SECONDS'

export function resolveMcpPendingActionTtlSeconds(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[MCP_PENDING_ACTION_TTL_ENV_VAR]
  if (raw == null) return MCP_PENDING_ACTION_DEFAULT_TTL_SECONDS
  const parsed = Number.parseInt(String(raw), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return MCP_PENDING_ACTION_DEFAULT_TTL_SECONDS
  }
  return parsed
}

/**
 * Conservative default age threshold before an unresolved `executing` pending
 * action becomes eligible for explicit, audit-verified operator reconciliation.
 * Elapsed time alone never transitions, expires, cancels, or replays a row.
 */
export const AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS = 1800
export const AI_PENDING_ACTION_EXECUTING_STALE_ENV_VAR = 'AI_PENDING_ACTION_EXECUTING_STALE_SECONDS'

export function resolveAiPendingActionExecutingStaleSeconds(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[AI_PENDING_ACTION_EXECUTING_STALE_ENV_VAR]
  if (raw == null) return AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS
  const parsed = Number.parseInt(String(raw), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS
  }
  return parsed
}

export function hasNonEmptyFieldDiffEntry(entry: AiPendingActionFieldDiff): boolean {
  const before = entry.beforeDisplay ?? entry.before
  const after = entry.afterDisplay ?? entry.after
  return (before ?? '') !== '' || (after ?? '') !== ''
}

export function hasMeaningfulFieldDiff(
  fieldDiff: ReadonlyArray<AiPendingActionFieldDiff> | null | undefined,
): boolean {
  return Array.isArray(fieldDiff) && fieldDiff.some(hasNonEmptyFieldDiffEntry)
}

export function hasMeaningfulRecordDiffs(
  records: ReadonlyArray<AiPendingActionRecordDiff> | null | undefined,
): boolean {
  return Array.isArray(records) && records.some((record) => hasMeaningfulFieldDiff(record.fieldDiff))
}

function normalizeKnownOperation(
  value: unknown,
  options: { allowAmbiguousVerbs?: boolean } = {},
): AiPendingActionOperation | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if ((AI_PENDING_ACTION_OPERATIONS as readonly string[]).includes(normalized)) {
    return normalized as AiPendingActionOperation
  }
  if (normalized === 'remove' || normalized === 'destroy') return 'delete'
  if (normalized === 'add' || normalized === 'insert' || normalized === 'log') return 'create'
  if (options.allowAmbiguousVerbs && normalized === 'record') return 'create'
  if (
    normalized === 'edit' ||
    normalized === 'modify' ||
    normalized === 'patch' ||
    normalized === 'set' ||
    normalized === 'apply' ||
    normalized === 'stop'
  ) {
    return 'update'
  }
  if (normalized === 'move' || normalized === 'reassign') return 'transfer'
  if (normalized === 'approve') return 'accept'
  if (normalized === 'run' || normalized === 'start' || normalized === 'trigger') return 'execute'
  return null
}

function inferOperationFromToolName(toolName: string | null | undefined): AiPendingActionOperation | null {
  if (typeof toolName !== 'string' || toolName.trim().length === 0) return null
  const trimmed = toolName.trim().toLowerCase()
  const dotIndex = trimmed.lastIndexOf('.')
  if (dotIndex >= 0) {
    const actionSegment = trimmed.slice(dotIndex + 1)
    const tokens = actionSegment.split(/[_-]+/).filter(Boolean)
    if (tokens.length === 0) return null
    const candidate =
      (tokens[0] === 'bulk' || tokens[0] === 'batch') && tokens.length > 1
        ? tokens[1]
        : tokens[0]
    return normalizeKnownOperation(candidate, { allowAmbiguousVerbs: true })
  }
  const tokens = trimmed.split(/[_-]+/).filter(Boolean)
  for (const token of tokens) {
    const match = normalizeKnownOperation(token, { allowAmbiguousVerbs: false })
    if (match) return match
  }
  return null
}

function isNonEmptyDiffValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== ''
}

function inferOperationFromDiff(
  fieldDiff: ReadonlyArray<AiPendingActionFieldDiff> | null | undefined,
  records: ReadonlyArray<AiPendingActionRecordDiff> | null | undefined,
): AiPendingActionOperation {
  const rows: AiPendingActionFieldDiff[] = Array.isArray(records) && records.length > 0
    ? records.flatMap((record) => (Array.isArray(record.fieldDiff) ? record.fieldDiff : []))
    : Array.isArray(fieldDiff)
      ? fieldDiff
      : []
  const meaningful = rows.filter(hasNonEmptyFieldDiffEntry)
  if (meaningful.length === 0) return 'update'
  const allRemoved = meaningful.every((entry) => {
    const before = entry.beforeDisplay ?? entry.before
    const after = entry.afterDisplay ?? entry.after
    return isNonEmptyDiffValue(before) && !isNonEmptyDiffValue(after)
  })
  if (allRemoved) return 'delete'
  const allAdded = meaningful.every((entry) => {
    const before = entry.beforeDisplay ?? entry.before
    const after = entry.afterDisplay ?? entry.after
    return !isNonEmptyDiffValue(before) && isNonEmptyDiffValue(after)
  })
  if (allAdded) return 'create'
  return 'update'
}

export function resolvePendingActionOperation(input: {
  operation?: unknown
  toolName?: string | null
  normalizedInput?: Record<string, unknown> | null
  fieldDiff?: ReadonlyArray<AiPendingActionFieldDiff> | null
  records?: ReadonlyArray<AiPendingActionRecordDiff> | null
}): AiPendingActionOperation {
  const explicit = normalizeKnownOperation(input.operation, { allowAmbiguousVerbs: true })
  if (explicit) return explicit
  const fromInput = normalizeKnownOperation(input.normalizedInput?.operation, {
    allowAmbiguousVerbs: true,
  })
  if (fromInput) return fromInput
  const fromTool = inferOperationFromToolName(input.toolName)
  if (fromTool) return fromTool
  return inferOperationFromDiff(input.fieldDiff, input.records)
}
