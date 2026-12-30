import type { GuardrailKindInput, GuardrailPhaseInput } from '../../data/validators'

/**
 * Typed agent-run error classes, extracted from `agentRuntime.ts` so both the
 * dispatch service and the `NativeAgentRunner` can import them without a
 * circular module edge.
 */

export class AgentNotFoundError extends Error {
  readonly code = 'agent_not_found'
  constructor(agentId: string) {
    super(`[internal] unknown agent id "${agentId}"`)
    this.name = 'AgentNotFoundError'
  }
}

// Run errors may cross the admission queue without their original prototype.
export function isAgentNotFoundError(err: unknown): err is { code: 'agent_not_found' } {
  if (err instanceof AgentNotFoundError) return true
  if (!err || typeof err !== 'object') return false
  const candidate = err as { name?: unknown; code?: unknown }
  return candidate.name === 'AgentNotFoundError' && candidate.code === 'agent_not_found'
}

export const AGENT_DEFINITION_STALE_CODE = 'agent_definition_stale_reference' as const

/**
 * Thrown when a persisted UI-defined agent references a tool or skill that was
 * removed, became a mutation tool, or became forbidden in a later code deploy.
 * Execution and rerun paths fail closed with HTTP 503; list/read paths catch
 * and return a degraded `stale: true` entry instead.
 */
export class AgentDefinitionStaleError extends Error {
  readonly code = AGENT_DEFINITION_STALE_CODE
  readonly status = 503
  readonly agentId: string
  readonly reason: string
  constructor(agentId: string, reason: string) {
    super(`[internal] ${AGENT_DEFINITION_STALE_CODE}: agent "${agentId}" cannot compile: ${reason}`)
    this.name = 'AgentDefinitionStaleError'
    this.agentId = agentId
    this.reason = reason
  }
}

/** Structural match, like {@link isAgentInvokeDeniedError}. */
export function isAgentDefinitionStaleError(
  err: unknown,
): err is { code: typeof AGENT_DEFINITION_STALE_CODE; agentId?: string; reason?: string; status?: number } {
  if (err instanceof AgentDefinitionStaleError) return true
  if (!err || typeof err !== 'object') return false
  return (err as { code?: unknown }).code === AGENT_DEFINITION_STALE_CODE
}

/**
 * The run's invoker does not hold every feature the agent declares in
 * `requiredFeatures`. The message never names the missing features so a
 * non-admin caller cannot enumerate the agent's ACL.
 */
export class AgentInvokeDeniedError extends Error {
  readonly code = 'agent_invoke_denied'
  readonly agentId: string
  constructor(agentId: string) {
    super(`[internal] invoker may not run agent "${agentId}"`)
    this.name = 'AgentInvokeDeniedError'
    this.agentId = agentId
  }
}

export const AGENT_INVOKE_DENIED_CODE = 'agent_invoke_denied' as const

/**
 * Structural match so a denial is recognised after crossing a boundary that
 * drops the prototype (admission queue, workflow job, duplicated module copy).
 */
export function isAgentInvokeDeniedError(err: unknown): err is { code: typeof AGENT_INVOKE_DENIED_CODE; agentId?: string } {
  if (err instanceof AgentInvokeDeniedError) return true
  if (!err || typeof err !== 'object') return false
  return (err as { code?: unknown }).code === AGENT_INVOKE_DENIED_CODE
}

/**
 * The agent declares `principal.required: true` but has no enabled principal in
 * the run's organization, so the run refuses instead of falling back to the
 * caller's attribution.
 */
export class AgentPrincipalMissingError extends Error {
  readonly code = 'agent_principal_missing'
  readonly agentId: string
  constructor(agentId: string) {
    super(`[internal] agent "${agentId}" requires a provisioned principal and has none in this organization`)
    this.name = 'AgentPrincipalMissingError'
    this.agentId = agentId
  }
}

export const AGENT_PRINCIPAL_MISSING_CODE = 'agent_principal_missing' as const

export const AGENT_CALL_SETTINGS_UNSUPPORTED_CODE = 'agent_call_settings_unsupported' as const

/**
 * Call-time model settings were sent for an agent whose runtime (such as an
 * external hosted runtime) cannot apply them. The run refuses before any row is
 * written instead of running with the settings silently dropped.
 */
export class AgentCallSettingsUnsupportedError extends Error {
  readonly code = AGENT_CALL_SETTINGS_UNSUPPORTED_CODE
  readonly agentId: string
  constructor(agentId: string) {
    super(`[internal] agent "${agentId}" runs on an external runtime that does not support call-time model settings`)
    this.name = 'AgentCallSettingsUnsupportedError'
    this.agentId = agentId
  }
}

/** Structural match, like {@link isAgentInvokeDeniedError}. */
export function isAgentCallSettingsUnsupportedError(
  err: unknown,
): err is { code: typeof AGENT_CALL_SETTINGS_UNSUPPORTED_CODE; agentId?: string } {
  if (err instanceof AgentCallSettingsUnsupportedError) return true
  if (!err || typeof err !== 'object') return false
  return (err as { code?: unknown }).code === AGENT_CALL_SETTINGS_UNSUPPORTED_CODE
}

export const AGENT_RUNTIME_UNSUPPORTED_CODE = 'agent_runtime_unsupported' as const

/**
 * The agent's declared contract (for example native `resultKind: 'artifact'` or
 * `files.enabled`) cannot run on its target runtime. Refused fail-closed before
 * any `AgentRun` row is created.
 */
export class AgentRuntimeUnsupportedError extends Error {
  readonly code = AGENT_RUNTIME_UNSUPPORTED_CODE
  readonly agentId: string
  readonly reason: string
  constructor(agentId: string, reason: string) {
    super(`[internal] ${AGENT_RUNTIME_UNSUPPORTED_CODE}: agent "${agentId}" cannot run on this runtime: ${reason}`)
    this.name = 'AgentRuntimeUnsupportedError'
    this.agentId = agentId
    this.reason = reason
  }
}

/** Structural match, like {@link isAgentInvokeDeniedError}. */
export function isAgentRuntimeUnsupportedError(
  err: unknown,
): err is { code: typeof AGENT_RUNTIME_UNSUPPORTED_CODE; agentId?: string; reason?: string } {
  if (err instanceof AgentRuntimeUnsupportedError) return true
  if (!err || typeof err !== 'object') return false
  return (err as { code?: unknown }).code === AGENT_RUNTIME_UNSUPPORTED_CODE
}

/** Structural match, like {@link isAgentInvokeDeniedError}. */
export function isAgentPrincipalMissingError(
  err: unknown,
): err is { code: typeof AGENT_PRINCIPAL_MISSING_CODE; agentId?: string } {
  if (err instanceof AgentPrincipalMissingError) return true
  if (!err || typeof err !== 'object') return false
  return (err as { code?: unknown }).code === AGENT_PRINCIPAL_MISSING_CODE
}

export const RUNTIME_OVERRIDE_DISABLED_CODE = 'runtime_override_disabled' as const

/**
 * The ai-assistant runtime refused per-call `callSettings` because the agent
 * declares `allowRuntimeOverride: false`. Matched by `name` and `code`, never by
 * `instanceof`: the run executes behind the admission queue and the error loses
 * its prototype on the way back, the same as the model-factory error.
 */
export function isRuntimeOverrideDisabledError(
  err: unknown,
): err is { name: 'AgentPolicyError'; code: typeof RUNTIME_OVERRIDE_DISABLED_CODE } {
  if (!err || typeof err !== 'object') return false
  const candidate = err as { name?: unknown; code?: unknown }
  return candidate.name === 'AgentPolicyError' && candidate.code === RUNTIME_OVERRIDE_DISABLED_CODE
}

/** True when at least one per-call model setting is set. */
export function hasCallSettings(settings: Record<string, unknown> | null | undefined): boolean {
  if (!settings) return false
  return Object.values(settings).some((value) => value !== undefined)
}

/**
 * The in-process wall-clock deadline (`OM_AGENT_RUN_TIMEOUT_MS`, default 5 min)
 * expired before the model finished. The run is already marked failed via
 * `failRun` when this is thrown. Deterministic for a given deadline — NOT retryable.
 */
export class AgentRunTimeoutError extends Error {
  readonly code = 'agent_run_timeout'
  constructor(agentId: string, timeoutMs: number) {
    super(`[internal] agent "${agentId}" run exceeded the ${timeoutMs}ms wall-clock deadline`)
    this.name = 'AgentRunTimeoutError'
  }
}

export const AGENT_RUN_CANCELLED_CODE = 'agent_run_cancelled' as const

/**
 * The caller's `AbortSignal` cancelled the agent run before it settled. When
 * thrown after `createRun`, the run row is already marked `'cancelled'` via
 * `cancelRun` with any tokens consumed so far. Deterministic — NOT retryable.
 */
export class AgentRunCancelledError extends Error {
  readonly code = AGENT_RUN_CANCELLED_CODE
  readonly agentId: string
  readonly reason?: unknown
  constructor(agentId: string, reason?: unknown) {
    const detail =
      reason instanceof Error && reason.message
        ? reason.message
        : typeof reason === 'string' && reason.trim().length > 0
          ? reason.trim()
          : null
    super(
      detail
        ? `[internal] agent "${agentId}" run cancelled: ${detail}`
        : `[internal] agent "${agentId}" run cancelled`,
    )
    this.name = 'AgentRunCancelledError'
    this.agentId = agentId
    if (reason !== undefined) this.reason = reason
  }
}

/** Structural match, like {@link isAgentInvokeDeniedError}. */
export function isAgentRunCancelledError(
  err: unknown,
): err is { code: typeof AGENT_RUN_CANCELLED_CODE; agentId?: string; reason?: unknown } {
  if (err instanceof AgentRunCancelledError) return true
  if (!err || typeof err !== 'object') return false
  return (err as { code?: unknown }).code === AGENT_RUN_CANCELLED_CODE
}

export class AgentOutputInvalidError extends Error {
  readonly code: string = 'agent_output_invalid'
  constructor(agentId: string, detail: string) {
    super(`[internal] agent "${agentId}" produced output failing its result schema: ${detail}`)
    this.name = 'AgentOutputInvalidError'
  }
}

/**
 * A runtime guardrail `block` verdict. Carries the typed reason
 * `{ phase, kind, guardrailSetVersion }` so the workflow can route to retry /
 * escalate / USER_TASK. The schema-kind block subclasses AgentOutputInvalidError
 * to preserve the existing fail semantics callers/tests rely on (a schema-invalid
 * output is still an AgentOutputInvalidError).
 */
export class AgentGuardrailBlockedError extends AgentOutputInvalidError {
  override readonly code: string = 'agent_guardrail_blocked'
  readonly phase: GuardrailPhaseInput
  readonly kind: GuardrailKindInput
  readonly guardrailSetVersion: string
  readonly ruleId: string | null
  constructor(
    agentId: string,
    detail: string,
    reason: {
      phase: GuardrailPhaseInput
      kind: GuardrailKindInput
      guardrailSetVersion: string
      ruleId?: string | null
    },
  ) {
    super(agentId, detail)
    this.name = 'AgentGuardrailBlockedError'
    this.phase = reason.phase
    this.kind = reason.kind
    this.guardrailSetVersion = reason.guardrailSetVersion
    this.ruleId = reason.ruleId ?? null
  }
}

export const EXTERNAL_RUNNER_UNAVAILABLE_CODE = 'external_runner_unavailable' as const

/** The agent runs on an external runtime whose runner no package registered. */
export class ExternalRunnerUnavailableError extends Error {
  readonly code = EXTERNAL_RUNNER_UNAVAILABLE_CODE
  readonly agentId: string
  readonly externalRunner: string | null
  constructor(agentId: string, externalRunner: string | null) {
    super(`[internal] ${EXTERNAL_RUNNER_UNAVAILABLE_CODE}: agent "${agentId}" needs external runner "${externalRunner ?? '(none)'}", which is not registered`)
    this.name = 'ExternalRunnerUnavailableError'
    this.agentId = agentId
    this.externalRunner = externalRunner
  }
}

export const EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE = 'external_runtime_not_deferrable' as const

/**
 * The caller cannot wait for a deferred outcome (inline workflow path, nested
 * delegation), so an external agent is refused before its runner starts.
 */
export class ExternalRuntimeNotDeferrableError extends Error {
  readonly code = EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE
  readonly agentId: string
  constructor(agentId: string) {
    super(`[internal] ${EXTERNAL_RUNTIME_NOT_DEFERRABLE_CODE}: agent "${agentId}" runs on an external runtime and this caller cannot wait for its outcome`)
    this.name = 'ExternalRuntimeNotDeferrableError'
    this.agentId = agentId
  }
}

export const AGENT_ATTACHMENT_ERROR_CODES = [
  'agent_attachment_envelope_invalid',
  'agent_attachment_not_accepted',
  'agent_attachment_limit_exceeded',
  'agent_attachment_access_denied',
  'agent_attachment_not_found',
  'agent_attachment_unsupported_type',
  'agent_attachment_empty_content',
  'agent_attachment_model_unsupported',
  'agent_attachment_unreadable',
  'agent_attachment_bounded_read_unsupported',
  'agent_attachment_service_unavailable',
  'agent_attachment_access_timeout',
] as const

export type AgentAttachmentErrorCode = (typeof AGENT_ATTACHMENT_ERROR_CODES)[number]

export type AgentAttachmentHttpStatus = 403 | 404 | 422 | 503 | 504

const AGENT_ATTACHMENT_ERROR_CODE_SET = new Set<string>(AGENT_ATTACHMENT_ERROR_CODES)

export const AGENT_ATTACHMENT_ERROR_STATUS: Record<AgentAttachmentErrorCode, AgentAttachmentHttpStatus> = {
  agent_attachment_envelope_invalid: 422,
  agent_attachment_not_accepted: 422,
  agent_attachment_limit_exceeded: 422,
  agent_attachment_access_denied: 403,
  agent_attachment_not_found: 404,
  agent_attachment_unsupported_type: 422,
  agent_attachment_empty_content: 422,
  agent_attachment_model_unsupported: 422,
  agent_attachment_unreadable: 422,
  agent_attachment_bounded_read_unsupported: 503,
  agent_attachment_service_unavailable: 503,
  agent_attachment_access_timeout: 504,
}

export type AgentAttachmentErrorOptions = {
  attachmentId?: string
  cause?: unknown
}

export class AgentAttachmentError extends Error {
  readonly code: AgentAttachmentErrorCode
  readonly httpStatus: AgentAttachmentHttpStatus
  readonly attachmentId?: string

  constructor(code: AgentAttachmentErrorCode, detail: string, options?: AgentAttachmentErrorOptions) {
    super(`[internal] ${code}: ${detail}`)
    this.name = 'AgentAttachmentError'
    this.code = code
    this.httpStatus = AGENT_ATTACHMENT_ERROR_STATUS[code]
    if (options?.attachmentId) this.attachmentId = options.attachmentId
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause
  }
}

export type AgentAttachmentErrorLike = {
  code: AgentAttachmentErrorCode
  httpStatus?: AgentAttachmentHttpStatus
  attachmentId?: string
  message?: string
}

/** Structural matcher surviving queue/module boundaries (like `isAgentInvokeDeniedError`). */
export function isAgentAttachmentError(err: unknown): err is AgentAttachmentErrorLike {
  if (err instanceof AgentAttachmentError) return true
  if (!err || typeof err !== 'object') return false
  const candidate = err as { code?: unknown; httpStatus?: unknown }
  if (typeof candidate.code !== 'string' || !AGENT_ATTACHMENT_ERROR_CODE_SET.has(candidate.code)) {
    return false
  }
  const expectedStatus = AGENT_ATTACHMENT_ERROR_STATUS[candidate.code as AgentAttachmentErrorCode]
  return candidate.httpStatus === undefined || candidate.httpStatus === expectedStatus
}

const PROVIDER_SCHEMA_REJECTION_RE =
  /invalid schema|response_format|output_format|response_?schema|json_schema/i

const PROVIDER_ATTACHMENT_UNSUPPORTED_RE =
  /(?:does not support|unsupported|cannot process|invalid).*(?:image|pdf|document|file|media|multimodal|vision)|(?:image|pdf|document|file|media)_?(?:input|part|url|content)?.*(?:not supported|unsupported|not allowed)/i

/**
 * Runtime backstop for unlisted/custom models that pass pre-flight capability
 * checks but reject image/PDF/file parts with an `AI_APICallError` 400.
 */
export function isProviderAttachmentUnsupportedError(err: unknown): boolean {
  let candidate: unknown = err
  if (candidate && typeof candidate === 'object') {
    const asRetry = candidate as { name?: unknown; lastError?: unknown }
    if (asRetry.name === 'AI_RetryError' && asRetry.lastError) {
      candidate = asRetry.lastError
    }
  }
  if (!candidate || typeof candidate !== 'object') return false
  const apiErr = candidate as { name?: unknown; statusCode?: unknown; message?: unknown; responseBody?: unknown }
  if (apiErr.name !== 'AI_APICallError' || apiErr.statusCode !== 400) return false
  const haystack = `${typeof apiErr.message === 'string' ? apiErr.message : ''} ${typeof apiErr.responseBody === 'string' ? apiErr.responseBody : ''}`
  if (PROVIDER_SCHEMA_REJECTION_RE.test(haystack)) return false
  return PROVIDER_ATTACHMENT_UNSUPPORTED_RE.test(haystack)
}
