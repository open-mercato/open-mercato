import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { AiModelFactoryError } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import { agentRunRequestSchema, baseAgentResultSchema, guardrailKind, guardrailPhase } from '../../data/validators'
import { AgentProposal } from '../../data/entities'
import {
  AGENT_ATTACHMENT_ERROR_CODES,
  AGENT_ATTACHMENT_ERROR_STATUS,
  AGENT_DEFINITION_STALE_CODE,
  AgentGuardrailBlockedError,
  isAgentNotFoundError,
  AgentOutputInvalidError,
  AgentRunTimeoutError,
  isAgentAttachmentError,
  isAgentCallSettingsUnsupportedError,
  isAgentDefinitionStaleError,
  isAgentInvokeDeniedError,
  isAgentPrincipalMissingError,
  isAgentRunCancelledError,
  isAgentRuntimeUnsupportedError,
  isRuntimeOverrideDisabledError,
  type AgentAttachmentErrorCode,
  type AgentAttachmentErrorLike,
} from './errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { attachmentStorageErrorResponse } from '@open-mercato/core/modules/attachments/lib/storageErrors'
import type { AiAgentHttpCallSettings } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import { isAgentCapacityError, resolveAdmissionMaxWaitMs } from './admission'
import { invokeDeniedBody, principalMissingBody } from '../access/invokeDenial'
import { integritySummarySchema, loadRunIntegritySummary, type IntegritySummary } from '../guardrails/integrity/summary'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'

/**
 * The request/response/error contract shared by every HTTP door that runs one
 * agent synchronously (`POST /agents/:id/run`, `POST /agent-api/agents/:id/run`).
 * Doors differ only in how they authenticate the caller and build the run ctx.
 */

const logger = createLogger('agent_orchestrator').child({ component: 'agent-run-api' })

export const agentRunErrorSchema = z.object({ error: z.string() })

/** 422 body for a guardrail `block` verdict — distinct from plain invalid output. */
export const guardrailBlockedErrorSchema = agentRunErrorSchema.extend({
  code: z.literal('guardrail_blocked'),
  kind: guardrailKind,
  phase: guardrailPhase,
  guardrailSetVersion: z.string().nullable(),
  ruleId: z.string().nullable().optional(),
})

/** 422 body when per-call model settings target an agent whose runtime cannot apply them. */
export const callSettingsUnsupportedErrorSchema = agentRunErrorSchema.extend({
  code: z.literal('agent_call_settings_unsupported'),
})

/** 422 body when an agent declares features (such as native artifact or file-plane) unsupported on its runtime. */
export const runtimeUnsupportedErrorSchema = agentRunErrorSchema.extend({
  code: z.literal('agent_runtime_unsupported'),
})

/** 400 body when per-call model settings target an agent declaring `allowRuntimeOverride: false`. */
export const runtimeOverrideDisabledErrorSchema = agentRunErrorSchema.extend({
  code: z.literal('runtime_override_disabled'),
})

export function runtimeOverrideDisabledResponse(): NextResponse {
  return NextResponse.json(
    { error: 'This agent does not allow per-call model settings', code: 'runtime_override_disabled' },
    { status: 400 },
  )
}

/** 500 body for a failure this route could not classify — it names itself. */
export const unclassifiedErrorSchema = agentRunErrorSchema.extend({
  code: z.literal('agent_run_failed'),
  reason: z.string().optional(),
})

/**
 * 500 body for a provider that rejected the structured-output schema the agent
 * sent (a 400 naming the schema). The run never reached the model: the agent's
 * OUTCOME schema, or its strict variant, is something this provider cannot take.
 */
export const outcomeSchemaRejectedErrorSchema = agentRunErrorSchema.extend({
  code: z.literal('outcome_schema_rejected'),
  reason: z.string().optional(),
})

/** 503 body for a deployment whose LLM provider is missing or unusable. */
export const modelUnavailableErrorSchema = agentRunErrorSchema.extend({
  code: z.enum(['no_provider_configured', 'api_key_missing', 'provider_rejected']),
})

/**
 * 503 body when the provider no longer serves the configured model (deprecated,
 * removed, or unknown to this account).
 */
export const providerModelUnavailableErrorSchema = agentRunErrorSchema.extend({
  code: z.literal('provider_model_unavailable'),
  reason: z.string().optional(),
})

/** 503 body when a UI-defined agent references a removed or forbidden tool/skill. */
export const agentDefinitionStaleErrorSchema = agentRunErrorSchema.extend({
  code: z.literal(AGENT_DEFINITION_STALE_CODE),
  reason: z.string().optional(),
})

/** Typed native attachment error schema across 403/404/422/503/504 responses. */
export const agentAttachmentErrorSchema = agentRunErrorSchema.extend({
  code: z.enum(AGENT_ATTACHMENT_ERROR_CODES),
  attachmentId: z.string().uuid().optional(),
})

const ATTACHMENT_ERROR_I18N: Record<AgentAttachmentErrorCode, { key: string; fallback: string }> = {
  agent_attachment_envelope_invalid: {
    key: 'agent_orchestrator.errors.attachments.envelope_invalid',
    fallback: 'The attachment input envelope is invalid.',
  },
  agent_attachment_not_accepted: {
    key: 'agent_orchestrator.errors.attachments.not_accepted',
    fallback: 'This agent does not accept the provided attachment type.',
  },
  agent_attachment_limit_exceeded: {
    key: 'agent_orchestrator.errors.attachments.limit_exceeded',
    fallback: 'One or more attachments exceed the allowed count or size limits.',
  },
  agent_attachment_access_denied: {
    key: 'agent_orchestrator.errors.attachments.access_denied',
    fallback: 'You do not have permission to access the requested attachment.',
  },
  agent_attachment_not_found: {
    key: 'agent_orchestrator.errors.attachments.not_found',
    fallback: 'The requested attachment could not be found.',
  },
  agent_attachment_unsupported_type: {
    key: 'agent_orchestrator.errors.attachments.unsupported_type',
    fallback: 'The attachment file type or encoding is not supported.',
  },
  agent_attachment_empty_content: {
    key: 'agent_orchestrator.errors.attachments.empty_content',
    fallback: 'The attachment contains no readable content.',
  },
  agent_attachment_model_unsupported: {
    key: 'agent_orchestrator.errors.attachments.model_unsupported',
    fallback: 'The target AI model does not support this attachment modality.',
  },
  agent_attachment_unreadable: {
    key: 'agent_orchestrator.errors.attachments.unreadable',
    fallback: 'The attachment content could not be read from storage.',
  },
  agent_attachment_bounded_read_unsupported: {
    key: 'agent_orchestrator.errors.attachments.bounded_read_unsupported',
    fallback: 'Attachment storage does not support bounded streaming reads.',
  },
  agent_attachment_service_unavailable: {
    key: 'agent_orchestrator.errors.attachments.service_unavailable',
    fallback: 'Attachment resolution service is temporarily unavailable.',
  },
  agent_attachment_access_timeout: {
    key: 'agent_orchestrator.errors.attachments.access_timeout',
    fallback: 'Attachment access verification timed out.',
  },
}

/**
 * Maps a typed `AgentAttachmentError` to a localized, non-disclosing HTTP
 * response. Never echoes `fileName`, `storagePath`, `partitionCode`, or
 * `requiredFeatures`; omits `attachmentId` on 403/404 and when `exposeReason: false`.
 */
export async function agentAttachmentErrorResponse(
  err: AgentAttachmentErrorLike,
  options: AgentRunErrorResponseOptions = {},
): Promise<NextResponse> {
  const spec = ATTACHMENT_ERROR_I18N[err.code]
  let message = spec.fallback
  try {
    const { t } = await resolveTranslations()
    message = t(spec.key, spec.fallback)
  } catch {
    message = spec.fallback
  }
  const status = err.httpStatus ?? AGENT_ATTACHMENT_ERROR_STATUS[err.code]
  const includeAttachmentId =
    options.exposeReason !== false &&
    status !== 403 &&
    status !== 404 &&
    typeof err.attachmentId === 'string' &&
    err.attachmentId.length > 0
  return NextResponse.json(
    {
      error: message,
      code: err.code,
      ...(includeAttachmentId ? { attachmentId: err.attachmentId } : {}),
    },
    { status },
  )
}
export const agentRunSuccessResponseSchema = baseAgentResultSchema.and(
  z.object({
    runId: z.string().uuid().nullable(),
    proposalId: z.string().uuid().nullable(),
    integrity: integritySummarySchema.nullable(),
  }),
)

/**
 * Did the configured provider REFUSE the call for a reason that is about this
 * deployment rather than about the request?
 *
 * Detected structurally, the way the runtime already recognises a guardrail
 * block and a capacity error, so this module keeps importing no AI SDK. The
 * status set is deliberately narrow: 401/402/403 are authentication and billing,
 * 429 is exhausted quota. A plain 400 is NOT included — that is where a genuinely
 * malformed request from our own schema would land, and labelling that an
 * environment problem would hide our bug — except for the one unmistakable case
 * where the provider spends a 400 on a billing state (Anthropic answers "credit
 * balance is too low" that way).
 */
const PROVIDER_REFUSAL_STATUSES = new Set([401, 402, 403, 429])
const BILLING_REFUSAL = /credit balance|billing|insufficient[_ ]quota|payment required/i

const MODEL_FACTORY_ERROR_CODES = new Set(['no_provider_configured', 'api_key_missing'])

/**
 * Is this the model factory saying the deployment cannot resolve a model?
 *
 * `instanceof` alone is not enough: the run executes behind the admission queue,
 * and by the time the error surfaces here it no longer carries the factory's
 * prototype — CI caught a pinned-provider failure ("the model is pinned to
 * openai, but that provider is not configured") falling past the 503 branch into
 * the unclassified 500. The name and the code survive that crossing, so they are
 * what we match on, the same way the provider-refusal check above works.
 */
function asModelFactoryError(err: unknown): { code: string } | null {
  if (err instanceof AiModelFactoryError) return { code: err.code }
  if (!err || typeof err !== 'object') return null
  const candidate = err as { name?: unknown; code?: unknown }
  if (candidate.name !== 'AiModelFactoryError') return null
  const code = typeof candidate.code === 'string' && MODEL_FACTORY_ERROR_CODES.has(candidate.code)
    ? candidate.code
    : 'no_provider_configured'
  return { code }
}

/**
 * The AI SDK retries a retryable provider error (429, 5xx) and, when every
 * attempt fails, throws `AI_RetryError` carrying the last attempt's error. The
 * checks below judge that last error, so an exhausted quota is still recognised
 * as a refusal after the retries.
 */
function unwrapRetryError(err: unknown): unknown {
  if (!err || typeof err !== 'object') return err
  const candidate = err as { name?: unknown; lastError?: unknown }
  return candidate.name === 'AI_RetryError' && candidate.lastError ? candidate.lastError : err
}

const SCHEMA_REJECTION = /invalid schema|response_format|output_format|response_?schema|json_schema/i

function isProviderSchemaRejection(err: unknown): boolean {
  const unwrapped = unwrapRetryError(err)
  if (!unwrapped || typeof unwrapped !== 'object') return false
  const candidate = unwrapped as { name?: unknown; statusCode?: unknown; message?: unknown }
  if (candidate.name !== 'AI_APICallError' || candidate.statusCode !== 400) return false
  return typeof candidate.message === 'string' && SCHEMA_REJECTION.test(candidate.message)
}

const MODEL_UNAVAILABLE_STATUSES = new Set([400, 404, 410])
const MODEL_UNAVAILABLE =
  /model_not_found|\bmodels?\b[^\n]{0,120}?\b(deprecated|decommissioned|retired|does not exist|not found|no longer (available|supported))/i
const ANTHROPIC_UNKNOWN_MODEL = /"not_found_error"[^}]*"message"\s*:\s*"model:/

function isProviderModelUnavailable(err: unknown): boolean {
  const unwrapped = unwrapRetryError(err)
  if (!unwrapped || typeof unwrapped !== 'object') return false
  const candidate = unwrapped as { name?: unknown; statusCode?: unknown; message?: unknown; responseBody?: unknown }
  if (candidate.name !== 'AI_APICallError') return false
  if (typeof candidate.statusCode !== 'number' || !MODEL_UNAVAILABLE_STATUSES.has(candidate.statusCode)) return false
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  const body = typeof candidate.responseBody === 'string' ? candidate.responseBody : ''
  return MODEL_UNAVAILABLE.test(message) || body.includes('"model_not_found"') || ANTHROPIC_UNKNOWN_MODEL.test(body)
}

/**
 * The `reason` of an unclassified failure is disclosed only when the LLM provider
 * wrote it: any other error (ORM, filesystem, our own bug) can carry SQL,
 * values or paths, and stays in the server log.
 */
function providerErrorReason(err: unknown): string | null {
  const unwrapped = unwrapRetryError(err)
  if (!unwrapped || typeof unwrapped !== 'object') return null
  const candidate = unwrapped as { name?: unknown; message?: unknown }
  if (candidate.name !== 'AI_APICallError' || typeof candidate.message !== 'string') return null
  return `${candidate.name}: ${candidate.message}`.slice(0, 300)
}

function isProviderRefusal(err: unknown): boolean {
  const unwrapped = unwrapRetryError(err)
  if (!unwrapped || typeof unwrapped !== 'object') return false
  const candidate = unwrapped as { name?: unknown; statusCode?: unknown; responseBody?: unknown }
  if (candidate.name !== 'AI_APICallError') return false
  const status = typeof candidate.statusCode === 'number' ? candidate.statusCode : null
  if (status !== null && PROVIDER_REFUSAL_STATUSES.has(status)) return true
  const body = typeof candidate.responseBody === 'string' ? candidate.responseBody : ''
  return status === 400 && BILLING_REFUSAL.test(body)
}

export type ParsedAgentRunRequest =
  | {
      ok: true
      input: unknown
      callSettings?: AiAgentHttpCallSettings
      lifecycle?: 'published' | 'draft'
      clientRunId?: string
    }
  | { ok: false; response: NextResponse }

export function parseAgentRunRequest(body: unknown): ParsedAgentRunRequest {
  const parsed = agentRunRequestSchema.safeParse(body)
  if (parsed.success) {
    const { input, callSettings, lifecycle, clientRunId } = parsed.data
    return {
      ok: true,
      input,
      ...(callSettings ? { callSettings } : {}),
      ...(lifecycle ? { lifecycle } : {}),
      ...(clientRunId ? { clientRunId } : {}),
    }
  }
  return {
    ok: false,
    response: NextResponse.json(
      { error: 'Validation failed', fieldErrors: parsed.error.flatten().fieldErrors },
      { status: 422 },
    ),
  }
}

/**
 * Captures the persisted run id (navigation spec §1): the runners fire
 * `onRunPersisted` for every run they create — nested sub-agent delegations
 * included — so only the FIRST invocation, the top-level run, is kept.
 */
export function createRunIdObserver(): { onRunPersisted: (runId: string) => void; runId: () => string | null } {
  let observedRunId: string | null = null
  return {
    onRunPersisted: (persistedRunId) => {
      if (!observedRunId) observedRunId = persistedRunId
    },
    runId: () => observedRunId,
  }
}

export type AgentRunErrorResponseOptions = {
  /**
   * Include `reason` on the error bodies that carry one. An unclassified
   * failure has one only when the LLM provider wrote the message. Staff doors
   * keep it (default `true`); the agent-token door, whose callers are external
   * principals, passes `false` — the server log keeps the detail.
   */
  exposeReason?: boolean
}

/** Maps a failed `agentRuntime.run` to the shared HTTP error contract. */
export async function agentRunErrorResponse(
  err: unknown,
  agentId: string,
  runId: string | null,
  options: AgentRunErrorResponseOptions = {},
): Promise<NextResponse> {
  const storageResponse = await attachmentStorageErrorResponse(err)
  if (storageResponse) {
    return NextResponse.json(await storageResponse.json(), {
      status: storageResponse.status,
      headers: storageResponse.headers,
    })
  }
  if (isAgentAttachmentError(err)) return agentAttachmentErrorResponse(err, options)
  if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
  if (isAgentNotFoundError(err)) {
    return NextResponse.json({ error: 'Agent not found', code: 'agent_not_found' }, { status: 404 })
  }
  if (isAgentInvokeDeniedError(err)) {
    return NextResponse.json(invokeDeniedBody(err, agentId), { status: 403 })
  }
  if (isAgentPrincipalMissingError(err)) {
    return NextResponse.json(principalMissingBody(err, agentId), { status: 409 })
  }
  if (isAgentCallSettingsUnsupportedError(err)) {
    return NextResponse.json(
      { error: 'This agent does not accept per-call model settings', code: 'agent_call_settings_unsupported' },
      { status: 422 },
    )
  }
  if (isAgentRuntimeUnsupportedError(err)) {
    return NextResponse.json(
      { error: 'This agent cannot run on the native runtime', code: 'agent_runtime_unsupported' },
      { status: 422 },
    )
  }
  if (isRuntimeOverrideDisabledError(err)) return runtimeOverrideDisabledResponse()
  // Subclass FIRST: a guardrail block is a policy verdict, not a model bug —
  // the typed reason (kind/phase/set version) must reach the client instead
  // of the generic invalid-output message (data-honesty spec §3.6).
  if (err instanceof AgentGuardrailBlockedError) {
    return NextResponse.json(
      {
        error: 'Blocked by a runtime guardrail',
        code: 'guardrail_blocked',
        kind: err.kind,
        phase: err.phase,
        guardrailSetVersion: err.guardrailSetVersion ?? null,
        ruleId: err.ruleId ?? null,
      },
      { status: 422 },
    )
  }
  if (err instanceof AgentOutputInvalidError) {
    return NextResponse.json(
      { error: 'Agent produced invalid output', code: 'agent_output_invalid' },
      { status: 422 },
    )
  }
  if (err instanceof AgentRunTimeoutError) {
    return NextResponse.json(
      { error: 'The agent run timed out before producing a result', code: 'agent_run_timeout' },
      { status: 422 },
    )
  }
  if (isAgentRunCancelledError(err)) {
    return NextResponse.json(
      { error: 'The agent run was cancelled before producing a result', code: 'agent_run_cancelled' },
      { status: 499 },
    )
  }
  if (isAgentCapacityError(err)) {
    const retryAfterSeconds = Math.max(1, Math.ceil(resolveAdmissionMaxWaitMs() / 1000))
    return NextResponse.json(
      { error: 'Agent run capacity is exhausted — retry shortly', code: 'agent_capacity_exhausted' },
      { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
    )
  }
  if (isAgentDefinitionStaleError(err)) {
    return NextResponse.json(
      {
        error: 'Agent definition references a removed or incompatible tool or skill',
        code: AGENT_DEFINITION_STALE_CODE,
        ...(options.exposeReason === false || !err.reason ? {} : { reason: err.reason.slice(0, 300) }),
      },
      { status: 503 },
    )
  }
  // A deployment with no LLM provider (or a provider whose key never
  // resolved) is a MIS-PROVISIONED ENVIRONMENT, not a bad request and not a
  // bad model answer — so it is 503, not one of this route's 422s, which all
  // mean "the run happened and its outcome is unusable". Mirrors the mapping
  // the ai_assistant routing endpoint already uses for the same error.
  const modelFactoryError = asModelFactoryError(err)
  if (modelFactoryError) {
    return NextResponse.json(
      { error: 'No LLM provider is configured for this deployment', code: modelFactoryError.code },
      { status: 503 },
    )
  }
  // A provider that refuses the call — no credit, revoked key, exhausted quota —
  // leaves this deployment unable to run a model, exactly like a provider that
  // was never configured. Same 503, own code, so a caller can tell "nothing is
  // wired" from "what is wired will not serve us".
  if (isProviderRefusal(err)) {
    logger.error('Agent run refused by the LLM provider', { agentId, runId, err })
    return NextResponse.json(
      { error: 'The configured LLM provider refused the request for this deployment', code: 'provider_rejected' },
      { status: 503 },
    )
  }
  if (isProviderModelUnavailable(err)) {
    logger.error('LLM provider does not serve the configured model', { agentId, runId, err })
    const reason = providerErrorReason(err)
    return NextResponse.json(
      {
        error: 'The configured model is not available from the LLM provider',
        code: 'provider_model_unavailable',
        ...(options.exposeReason === false || !reason ? {} : { reason }),
      },
      { status: 503 },
    )
  }
  // The provider refused the agent's structured-output schema: an authoring or
  // platform defect, not a bad model answer and not a missing provider. Named so
  // the author can find it; the reason is the provider's message (which names the
  // offending schema path), never its response body.
  if (isProviderSchemaRejection(err)) {
    logger.error('LLM provider rejected the agent structured-output schema', { agentId, runId, err })
    const rejected = unwrapRetryError(err) as { message: string }
    return NextResponse.json(
      {
        error: 'The LLM provider rejected the agent output schema',
        code: 'outcome_schema_rejected',
        ...(options.exposeReason === false ? {} : { reason: rejected.message.slice(0, 300) }),
      },
      { status: 500 },
    )
  }
  // Anything past the typed mappings above used to rethrow into an
  // empty-bodied 500: unreadable from the client, and — because the app runs
  // as its own process whose output the harness captures rather than prints —
  // invisible in CI too. A failing run then reported only "expected 200,
  // received 500", which names nothing.
  //
  // It answers with its own body now. The full error goes to the server log;
  // `reason` reaches the client only when the provider wrote it, and never the
  // provider's response body, which echoes the request.
  logger.error('Agent run failed with an unclassified error', { agentId, runId, err })
  const reason = options.exposeReason === false ? null : providerErrorReason(err)
  return NextResponse.json(
    {
      error: 'The agent run failed unexpectedly',
      code: 'agent_run_failed',
      ...(reason ? { reason } : {}),
    },
    { status: 500 },
  )
}

/**
 * The success body: the typed result plus additive sibling fields (navigation
 * spec §1) and the run's integrity summary (null for agents without integrity
 * rules), derived from its persisted check rows. The `AgentResult` union never defines `runId`/`proposalId`, so
 * spreading is collision-free. Id-only projection — no encrypted proposal
 * columns are fetched.
 */
export async function agentRunSuccessResponse(
  container: AwilixContainer,
  result: unknown,
  runId: string | null,
  scope: { tenantId: string; organizationId: string },
): Promise<NextResponse> {
  let proposalId: string | null = null
  let integrity: IntegritySummary | null = null
  if (runId) {
    const em = (container.resolve('em') as EntityManager).fork()
    const [proposals, summary] = await Promise.all([
      em.find(
        AgentProposal,
        { runId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
        { orderBy: { createdAt: 'desc' }, limit: 1, fields: ['id'] },
      ),
      loadRunIntegritySummary(em, runId, scope),
    ])
    proposalId = proposals[0]?.id ?? null
    integrity = summary
  }
  const resultRecord = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>
  return NextResponse.json({ ...resultRecord, runId, proposalId, integrity })
}
