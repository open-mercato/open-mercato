import { createLogger } from '@open-mercato/shared/lib/logger'
import { randomBytes, randomUUID } from 'node:crypto'
import { createContainer } from 'awilix'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  GenerateObjectResult,
  GenerateTextResult,
  LanguageModel,
  PrepareStepFunction,
  PrepareStepResult,
  StreamObjectResult,
  StreamTextResult,
  ToolSet,
  UIMessage,
  ToolLoopAgentSettings,
} from 'ai'
import {
  convertToModelMessages,
  generateObject,
  generateText,
  hasToolCall,
  Output,
  stepCountIs,
  streamObject,
  streamText,
  Experimental_Agent as ToolLoopAgent,
} from 'ai'
import type { StopCondition } from 'ai'
import type { ZodTypeAny } from 'zod'
import {
  AiModelFactoryError,
  createModelFactory,
  resolveAllowRuntimeOverride,
  resolveModelSelection,
  type AiModelFactoryInput,
  type AiModelFactoryRegistry,
} from './model-factory'
import {
  intersectAllowlists,
  normalizeProviderId,
  providerIdAliases,
} from './model-allowlist'
import { getModelFactoryOverride } from './model-factory-context'
import type {
  AiAgentCallObserver,
  AiAgentCallSettings,
  AiAgentRunTraceOptions,
} from './agent-call-contract'
import { mergeCallSettings, toSdkCallSettings } from './agent-call-contract'
import {
  buildObjectResponseFormat,
  composeCallObservers,
  createModelCallObserverHooks,
  createSynthesizedModelCall,
  describeLanguageModel,
  isLightweightCallObserver,
  notifyPromptResolved,
  observeStreamedObjectEnd,
  readSynthesizedResultMetadata,
  type ModelCallObserverHooks,
} from './agent-call-observer'
import { reportAiAssistantError } from './report-ai-assistant-error'
import { computeEndUserIdentifier } from '@open-mercato/shared/lib/ai/safety-identifier'
import { llmProviderRegistry } from './llm-registry'
import type { EnvLookup } from '@open-mercato/shared/lib/ai/llm-provider'
import {
  AiModerationBlockedError,
  AiModerationUnavailableError,
  type ModerationService,
} from './moderation'
import {
  isModerationActive,
  resolveModerationPolicy,
  shouldFailClosed,
} from './moderation-policy'
import { recordModerationFlag } from './moderation-flag-recorder'
import type {
  AiAgentDefinition,
  AiAgentLoopConfig,
  AiAgentPageContextInput,
  AiAgentStructuredOutput,
  LoopStepRecord,
  LoopTrace,
} from './ai-agent-definition'
import type {
  AiChatRequestContext,
  AiResolvedAttachmentPart,
} from './attachment-bridge-types'
import {
  resolveAiAgentTools,
  AgentPolicyError,
  desanitizeToolNameForDisplay,
  sanitizeToolNameForModel,
} from './agent-tools'
import { resolveEffectiveMutationPolicy } from './agent-policy'
import { resolveAgentRunMutationPolicyOverride } from './agent-channel-policy'
import type { McpMutationMode } from './mcp-exposure'
import type { AiPendingActionChannel } from './pending-action-types'
import { toolRegistry } from './tool-registry'
import {
  attachmentPartsToUiFileParts,
  formatAttachmentContextForUserMessage,
  resolveAttachmentPartsForAgent,
} from './attachment-parts'
import { AiAgentPromptOverrideRepository } from '../data/repositories/AiAgentPromptOverrideRepository'
import { AiAgentMutationPolicyOverrideRepository } from '../data/repositories/AiAgentMutationPolicyOverrideRepository'
import { AiAgentRuntimeOverrideRepository } from '../data/repositories/AiAgentRuntimeOverrideRepository'
import { AiTenantModelAllowlistRepository } from '../data/repositories/AiTenantModelAllowlistRepository'
import type { TenantAllowlistSnapshot } from './model-allowlist'
import { composeSystemPromptWithOverride } from './prompt-override-merge'
import { extractStepMeta, extractStepToolCalls } from './loop-step-extraction'
import type { RawStepEvent, ToolCallTimings } from './loop-step-extraction'
import { getAgent, isAgentTaskPlanEnabled } from './agent-registry'
import { createAgentRunCapture, stopWhenKinds } from './agent-run-capture'
import type { AgentRunLoopParams, AgentRunModelSource } from './agent-run-recorder'
import { isKnownMutationPolicy } from './agent-policy'
import type { AiAgentMutationPolicy } from './ai-agent-definition'
import { recordTokenUsage } from './token-usage-recorder'
import { injectTaskPlanIntoStream } from './task-plan-stream'
import { TASK_PLAN_RUNTIME_PROMPT_SECTION } from './task-plan-labels'
import { CITATION_RUNTIME_PROMPT_SECTION, citationDeclarationStopCondition } from './citation-prompt'

const logger = createLogger('ai_assistant').child({ component: 'agent-runtime' })

export interface AgentRequestPageContext {
  pageId?: string | null
  entityType?: string | null
  recordId?: string | null
  [key: string]: unknown
}

export interface RunAiAgentTextInput {
  agentId: string
  messages: UIMessage[]
  attachmentIds?: string[]
  pageContext?: AgentRequestPageContext
  debug?: boolean
  /**
   * Phase 1 exposes the caller-supplied auth context directly on the helper
   * input. Phase 4 may wrap this behind a thinner public API once a global
   * request-context resolver exists. Helpers running inside the HTTP
   * dispatcher receive the same `AiChatRequestContext` used by `checkAgentPolicy`.
   */
  authContext: AiChatRequestContext
  /**
   * Optional per-call model id override that wins over `agent.defaultModel`.
   * The production model-factory extraction lives in Step 5.1; this Step
   * accepts a literal model id string so the Phase 1 runtime already honors
   * `agent.defaultModel` without inventing a new indirection layer.
   */
  modelOverride?: string
  /**
   * Optional request-time provider override. When non-empty, wins for the
   * provider axis at the same priority as `modelOverride` for the model axis.
   * A value that does not match any registered provider id is silently ignored.
   *
   * Phase 1 of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  providerOverride?: string
  /**
   * Optional per-call base URL override. Wins over every other source in the
   * baseURL resolution chain. Intended for programmatic callers only — the
   * HTTP query-param baseUrl and the AI_RUNTIME_BASEURL_ALLOWLIST arrive in
   * Phase 4a and MUST NOT be exposed here.
   *
   * Phase 2 of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  baseUrlOverride?: string
  /**
   * Per-request HTTP dispatcher override (query params `?provider=`, `?model=`,
   * `?baseUrl=`). Validated by the dispatcher route before being forwarded
   * here. Wins over tenantOverride and all lower-priority sources when
   * `agent.allowRuntimeOverride !== false`.
   *
   * Phase 4a of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  requestOverride?: {
    providerId?: string | null
    modelId?: string | null
    baseURL?: string | null
  }
  /**
   * Optional DI container used by `resolvePageContext` callbacks. When omitted
   * and the agent declares a `resolvePageContext`, hydration is skipped with a
   * warning (callbacks that need database/DI cannot run safely without one).
   */
  container?: AwilixContainer
  /**
   * Stable per-conversation id that ties every turn of a chat together for
   * token-usage correlation and pending-action idempotency (Phase 6.2).
   *
   * When omitted the server generates one and echoes it on the SSE `done`
   * event so the client can persist it for subsequent turns. Callers that
   * supply a value from a previous turn will have their usage rows grouped
   * under the same `session_id` in the token-usage tables.
   *
   * Phase 6.2 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  sessionId?: string | null
  /**
   * @deprecated Use `sessionId` instead. This alias was the original name of
   * the same field; both names are accepted for one minor release to let
   * callers migrate without a hard cut. `sessionId` takes precedence when both
   * are provided.
   */
  conversationId?: string | null
  /**
   * Optional per-call loop config override. Fields set here win over the
   * agent's `loop` declaration and the tenant DB override. The override is
   * gated by `agent.loop?.allowRuntimeOverride ?? true` — agents that pin
   * a loop policy for correctness reasons can set `allowRuntimeOverride: false`
   * to reject any per-call override with `AgentPolicyError` code
   * `loop_runtime_override_disabled`.
   *
   * Phase 1 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  loop?: Partial<AiAgentLoopConfig>
  /**
   * Optional escape-hatch callback that receives the fully prepared AI SDK
   * options bag and must return the SDK result (either from `streamText` or
   * `generateText`). When supplied, the wrapper still enforces every policy
   * guardrail (features, tool allowlist, mutation approval, model factory,
   * prompt composition, attachment bridging) and then hands control to this
   * callback instead of calling `streamText` directly.
   *
   * The callback MUST pass `stopWhen` and `prepareStep` through to the AI SDK
   * call — dropping either one disables the agent's loop policy or mutation
   * approval guards respectively. See `agents.mdx` §"Option B" for the full
   * contract and what you lose when fields are omitted.
   *
   * Phase 2 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  generateText?: (
    options: PreparedAiSdkOptions,
  ) => Promise<
    | GenerateTextResult<ToolSet, Record<string, unknown>, never>
    | StreamTextResult<ToolSet, Record<string, unknown>, never>
  >
  /**
   * When `true`, the runtime appends a `loop-finish` SSE event to the
   * response stream after the AI SDK stream closes. The event payload is the
   * serialized `LoopTrace` for the turn (agent id, turn id, per-step records,
   * stop reason, total duration, total usage).
   *
   * Consumed by `useAiChat` to populate `lastLoopTrace` and by the playground
   * debug panel to render the per-turn trace via `LoopTracePanel`.
   *
   * Phase 4 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  emitLoopTrace?: boolean
  /**
   * Model-call contract fields (spec `2026-10-21-chat-run-tracing-and-citations` §6).
   * `runId` pins the run identifier, `trace` controls run persistence and
   * channel attribution, `callSettings` are merged over the agent's
   * `modelSettings` key by key, and `observe` receives per-call events.
   */
  runId?: string
  trace?: AiAgentRunTraceOptions
  callSettings?: AiAgentCallSettings
  observe?: AiAgentCallObserver
  /** Caller-owned signal (e.g. `req.signal`); aborting it aborts the turn's model/tool calls (`AI-19`). */
  abortSignal?: AbortSignal
}

/**
 * The wrapper default loop config used when neither the caller, tenant, agent,
 * nor legacy maxSteps supplies any config. Chat mode defaults to `{ maxSteps: 10 }`
 * to ensure tool-using agents can loop; object mode defaults to an empty config
 * (single structured-output call, no explicit step cap).
 */
const WRAPPER_DEFAULT_LOOP_CHAT: AiAgentLoopConfig = { maxSteps: 10 }
const WRAPPER_DEFAULT_LOOP_OBJECT: AiAgentLoopConfig = {}

const HTTP_LOOP_BUDGET_PRESET_SYMBOL = Symbol.for('ai_assistant.httpLoopBudgetPreset')

function tagHttpLoopBudgetPreset(config: Partial<AiAgentLoopConfig>): Partial<AiAgentLoopConfig> {
  Object.defineProperty(config, HTTP_LOOP_BUDGET_PRESET_SYMBOL, {
    value: true,
    enumerable: false,
    configurable: false,
  })
  return config
}

function isHttpLoopBudgetPreset(config: Partial<AiAgentLoopConfig> | undefined): boolean {
  if (!config) return false
  return (config as Record<symbol, unknown>)[HTTP_LOOP_BUDGET_PRESET_SYMBOL] === true
}

/**
 * Named loop-budget preset values for `?loopBudget=<preset>` query param.
 *
 * Phase 4 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export type AiAgentLoopBudgetPreset = 'tight' | 'default' | 'loose'

/**
 * Maps a `loopBudget` preset name to the corresponding `AiAgentLoopBudget`
 * triple. `'default'` returns `undefined` (no override — agent default applies).
 * Values are pinned per spec §"loopBudget preset values (Phase 4)" and clamped
 * in {@link resolveEffectiveLoopConfig} so HTTP callers can never widen tighter
 * operator/tenant/agent ceilings (`AI-27`).
 */
export function resolveLoopBudgetPreset(
  preset: AiAgentLoopBudgetPreset,
): Partial<AiAgentLoopConfig> | undefined {
  switch (preset) {
    case 'tight':
      return tagHttpLoopBudgetPreset({ maxSteps: 3, budget: { maxToolCalls: 3, maxWallClockMs: 10_000, maxTokens: 50_000 } })
    case 'loose':
      return tagHttpLoopBudgetPreset({ maxSteps: 20, budget: { maxToolCalls: 20, maxWallClockMs: 120_000, maxTokens: 500_000 } })
    case 'default':
      return undefined
  }
}

const SSE_ENCODER = new TextEncoder()

export type TextRunStreamOutcome = {
  status: 'completed' | 'failed' | 'aborted'
  error: { code: string; message: string } | null
}

type StreamOutcomeScanner = {
  push(chunk: Uint8Array): void
  outcome(): TextRunStreamOutcome
}

function readStreamPartOutcome(line: string): TextRunStreamOutcome | null {
  if (!line.startsWith('data:')) return null
  if (!line.includes('"type":"error"') && !line.includes('"type":"abort"')) return null
  try {
    const parsed = JSON.parse(line.slice('data:'.length).trim()) as { type?: unknown; errorText?: unknown }
    if (parsed.type === 'error') {
      const message = typeof parsed.errorText === 'string' ? parsed.errorText : ''
      return { status: 'failed', error: { code: 'stream_error', message } }
    }
    if (parsed.type === 'abort') return { status: 'aborted', error: null }
  } catch {
    return null
  }
  return null
}

function createStreamOutcomeScanner(): StreamOutcomeScanner {
  const decoder = new TextDecoder()
  let pending = ''
  let current: TextRunStreamOutcome = { status: 'completed', error: null }
  function consume(line: string): void {
    const parsed = readStreamPartOutcome(line)
    if (!parsed) return
    if (current.status === 'failed') return
    current = parsed
  }
  return {
    push(chunk) {
      pending += decoder.decode(chunk, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) consume(line)
    },
    outcome() {
      if (pending.length > 0) {
        consume(pending)
        pending = ''
      }
      return current
    },
  }
}

type StreamFinalizeOptions = {
  emitLoopTrace: boolean
  finalizeLoopTrace: () => LoopTrace
  abortSignal?: AbortSignal
  onDownstreamClose?: () => void
  onCleanup?: () => void
  onSettled?: (outcome: TextRunStreamOutcome, trace: LoopTrace) => Promise<unknown>
}

/**
 * Wraps a streaming `Response` with a post-stream finalize hook. When
 * `emitLoopTrace` is set, a typed `loop-finish` SSE event carrying the
 * serialized `LoopTrace` is appended after the AI SDK stream closes. The
 * optional `onSettled` hook runs after the client stream is closed, so it never
 * holds the response open.
 *
 * Phase 4 of spec `2026-04-28-ai-agents-agentic-loop-controls`; generalized by
 * spec `2026-10-21-chat-run-tracing-and-citations` §2.
 */
async function cancelReaderQuietly(reader: ReadableStreamDefaultReader<Uint8Array>, reason: unknown): Promise<void> {
  try {
    await reader.cancel(reason)
  } catch {
    return
  }
}

function appendLoopFinishToStream(baseResponse: Response, options: StreamFinalizeOptions): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const scanner = options.onSettled ? createStreamOutcomeScanner() : null

  async function pump(): Promise<void> {
    let outcome: TextRunStreamOutcome = { status: 'completed', error: null }
    let trace: LoopTrace | null = null
    let downstreamClosed = false
    const notifyDownstreamClosed = () => {
      if (downstreamClosed) return
      downstreamClosed = true
      options.onDownstreamClose?.()
    }
    const writeDownstream = async (chunk: Uint8Array): Promise<void> => {
      try {
        await writer.write(chunk)
      } catch (error) {
        notifyDownstreamClosed()
        throw error
      }
    }
    try {
      if (!baseResponse.body) {
        await writer.close()
      } else {
        const reader = baseResponse.body.getReader()
        writer.closed.catch((reason: unknown) => {
          notifyDownstreamClosed()
          void cancelReaderQuietly(reader, reason)
        })
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            scanner?.push(value)
            await writeDownstream(value)
          }
          if (downstreamClosed) throw new Error('[internal] downstream stream closed')
          trace = options.finalizeLoopTrace()
          if (options.emitLoopTrace) {
            const eventLine = `data: ${JSON.stringify({ type: 'loop-finish', trace })}\n\n`
            await writeDownstream(SSE_ENCODER.encode(eventLine))
          }
          if (scanner) outcome = scanner.outcome()
          if (outcome.status === 'completed' && options.abortSignal?.aborted === true) {
            outcome = { status: 'aborted', error: null }
          }
        } catch (error) {
          await cancelReaderQuietly(reader, error)
          const aborted =
            downstreamClosed ||
            options.abortSignal?.aborted === true ||
            (error instanceof Error && error.name === 'AbortError') ||
            (scanner !== null && scanner.outcome().status === 'aborted')
          outcome = aborted
            ? { status: 'aborted', error: null }
            : { status: 'failed', error: { code: 'stream_error', message: error instanceof Error ? error.message : String(error) } }
        } finally {
          reader.releaseLock()
          await writer.close().catch(() => undefined)
        }
      }
    } finally {
      options.onCleanup?.()
    }
    if (options.onSettled) {
      try {
        await options.onSettled(outcome, trace ?? options.finalizeLoopTrace())
      } catch (error) {
        logger.warn('Run finalize hook failed; stream already delivered', { err: error })
        reportAiAssistantError(error, 'ai_assistant.agent_run_finalize_failed')
      }
    }
  }

  void pump()
  return new Response(readable, {
    status: baseResponse.status,
    headers: baseResponse.headers,
  })
}

/**
 * The fully prepared options bag handed to the `runAiAgentText({ generateText })`
 * escape-hatch callback. Callers receive a complete set of wrapper-composed
 * loop primitives so they can forward them to `streamText` / `generateText`.
 *
 * SECURITY CONTRACT: callers MUST forward `prepareStep` to the AI SDK call.
 * Dropping it removes the per-step tool-allowlist re-check and the mutation-
 * approval wrapping. Dropping `stopWhen` removes the agent's loop policy and
 * the R3 step-count fallback.
 *
 * Phase 2 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export interface PreparedAiSdkOptions {
  model: LanguageModel
  experimental_download?: import('ai').Experimental_DownloadFunction
  tools: ToolSet
  system: string
  messages: Awaited<ReturnType<typeof convertToModelMessages>>
  /** Alias kept for SDK compat — equals `stopWhen` array's effective maxSteps. */
  maxSteps: number
  /**
   * Wrapper-composed stop conditions (R3 mitigated: always ends with
   * `stepCountIs(maxSteps)`). MUST be forwarded to the SDK call.
   */
  stopWhen: StopCondition<ToolSet>[]
  /**
   * Wrapper-owned `PrepareStepFunction` that re-asserts the tool allowlist and
   * mutation-approval wrapping per step. SECURITY-CRITICAL: callers MUST
   * forward this to the SDK call or they lose mutation-approval guarantees.
   */
  prepareStep: PrepareStepFunction<ToolSet>
  /** Wrapper trace aggregator chained with the agent's `onStepFinish` hook. */
  onStepFinish: AiAgentLoopConfig['onStepFinish']
  onStepStart: AiAgentLoopConfig['onStepStart']
  onToolCallStart: AiAgentLoopConfig['onToolCallStart']
  onToolCallFinish: AiAgentLoopConfig['onToolCallFinish']
  experimental_repairToolCall: AiAgentLoopConfig['repairToolCall']
  activeTools: AiAgentLoopConfig['activeTools']
  toolChoice: AiAgentLoopConfig['toolChoice']
  /**
   * Pre-wired to the per-turn `AbortController` used by budget enforcement
   * (Phase 3). Forward to the SDK call so budget limits can abort in-flight
   * requests. May be `undefined` when budget enforcement is not yet active
   * (Phases 0–2); the SDK treats `undefined` the same as no signal.
   */
  abortSignal: AbortSignal | undefined
  /**
   * Finalizes the per-turn `LoopTrace` and returns it. Callers that use the
   * `generateText` escape-hatch SHOULD call this after the SDK call resolves so
   * the trace is available for logging or SSE emission.
   *
   * Phase 4 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  finalizeLoopTrace: () => LoopTrace
  /**
   * Present only when `agent.executionEngine === 'tool-loop-agent'`. Callers
   * can invoke `agent.generate(...)` / `agent.stream(...)` directly with their
   * own `providerOptions` as an escape-hatch — the `ToolLoopAgent` instance is
   * already wired with the wrapper-owned `prepareStep`, `stopWhen`, and
   * `onStepFinish` at construction.
   *
   * Phase 5 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  toolLoopAgent?: ToolLoopAgent<never, ToolSet>
  /**
   * Provider-specific `providerOptions` fragment carrying the mapped end-user
   * safety identifier (e.g. OpenAI `safety_identifier`). Present only when an
   * identifier was derived and the resolved provider supports the mapping.
   * Callers using the `generateText` escape-hatch MUST forward it to the SDK
   * call so the identifier reaches the provider.
   *
   * Spec `2026-06-04-ai-input-moderation-and-safety-identifiers`.
   */
  providerOptions?: Record<string, unknown>
  /**
   * Effective call settings (agent `modelSettings` merged with per-call
   * `callSettings`). Present only when at least one setting is declared.
   * `providerOptions` above already carries the merged provider options.
   */
  callSettings?: AiAgentCallSettings
  /**
   * AI SDK call-level hooks that feed `input.observe` with one start/end event
   * per model call. Present only when an observer with model-call handlers is
   * supplied. Callers SHOULD forward both to the SDK call.
   */
  onLanguageModelCallStart?: ModelCallObserverHooks['onLanguageModelCallStart']
  onLanguageModelCallEnd?: ModelCallObserverHooks['onLanguageModelCallEnd']
}

type ToolLoopAgentSettingsWithModelCallHooks = ToolLoopAgentSettings<never, ToolSet> & Partial<ModelCallObserverHooks>

/**
 * The fully prepared options bag handed to the `runAiAgentObject({ generateObject })`
 * escape-hatch callback. Object-mode subset — chat-only fields are absent.
 *
 * Phase 2 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export interface PreparedAiSdkObjectOptions {
  model: LanguageModel
  experimental_download?: import('ai').Experimental_DownloadFunction
  system: string
  messages: Awaited<ReturnType<typeof convertToModelMessages>>
  schemaName: string
  schema: unknown
  maxSteps: number | undefined
  onStepFinish: AiAgentLoopConfig['onStepFinish']
  onStepStart: AiAgentLoopConfig['onStepStart']
  abortSignal: AbortSignal | undefined
  /**
   * Effective call settings (agent `modelSettings` merged with per-call
   * `callSettings`). Present only when at least one setting is declared.
   * Callers SHOULD spread them into the SDK call.
   */
  callSettings?: AiAgentCallSettings
}

/**
 * Guards the per-call loop override against agents that have opted out of
 * runtime overrides by setting `loop.allowRuntimeOverride: false`.
 *
 * Throws `AgentPolicyError` with code `loop_runtime_override_disabled` when
 * the agent has opted out and a caller override was supplied.
 *
 * Phase 1 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
function assertLoopRuntimeOverrideAllowed(
  agent: AiAgentDefinition,
  callerLoop: Partial<AiAgentLoopConfig> | undefined,
): void {
  if (!callerLoop) return
  const allowed = agent.loop?.allowRuntimeOverride ?? true
  if (!allowed) {
    throw new AgentPolicyError(
      'loop_runtime_override_disabled',
      `Agent "${agent.id}" has disabled per-call loop overrides (loop.allowRuntimeOverride: false). Remove the loop override to proceed.`,
    )
  }
}

/**
 * Guards per-call model `callSettings` against agents that have opted out of
 * runtime overrides by setting `allowRuntimeOverride: false` (or the
 * deprecated `allowRuntimeModelOverride: false`). The agent's own
 * `modelSettings` are unaffected.
 *
 * Throws `AgentPolicyError` with code `runtime_override_disabled` when the
 * agent has opted out and the caller supplied at least one call setting.
 */
function assertCallSettingsOverrideAllowed(
  agent: AiAgentDefinition,
  callSettings: AiAgentCallSettings | undefined,
): void {
  if (Object.keys(mergeCallSettings(undefined, callSettings)).length === 0) return
  if (resolveAllowRuntimeOverride(agent)) return
  throw new AgentPolicyError(
    'runtime_override_disabled',
    `Agent "${agent.id}" has runtime override disabled (allowRuntimeOverride: false). Remove callSettings to proceed.`,
  )
}

/**
 * Reads `<MODULE>_AI_LOOP_*` env shorthands for the given module id.
 * Returns a partial `AiAgentLoopConfig` containing only the axes that are
 * explicitly set in the environment. Missing or malformed values are silently
 * ignored (fail-open — env vars are a best-effort static deployment mechanism).
 *
 * Supported variables (Phase 3 of spec
 * `2026-04-28-ai-agents-agentic-loop-controls`):
 *
 * - `<MODULE>_AI_LOOP_MAX_STEPS`       — maps to `loop.maxSteps`
 * - `<MODULE>_AI_LOOP_MAX_WALL_CLOCK_MS` — maps to `loop.budget.maxWallClockMs`
 * - `<MODULE>_AI_LOOP_MAX_TOKENS`      — maps to `loop.budget.maxTokens`
 */
function readModuleLoopEnv(moduleId: string): Partial<AiAgentLoopConfig> {
  const prefix = moduleId.toUpperCase()
  const partial: Partial<AiAgentLoopConfig> = {}

  const maxStepsRaw = process.env[`${prefix}_AI_LOOP_MAX_STEPS`]
  if (maxStepsRaw) {
    const parsed = parseInt(maxStepsRaw.trim(), 10)
    if (!isNaN(parsed) && parsed > 0) partial.maxSteps = parsed
  }

  const maxWallClockRaw = process.env[`${prefix}_AI_LOOP_MAX_WALL_CLOCK_MS`]
  const maxTokensRaw = process.env[`${prefix}_AI_LOOP_MAX_TOKENS`]

  if (maxWallClockRaw || maxTokensRaw) {
    const budgetPartial: AiAgentLoopConfig['budget'] = {}
    if (maxWallClockRaw) {
      const parsed = parseInt(maxWallClockRaw.trim(), 10)
      if (!isNaN(parsed) && parsed > 0) budgetPartial.maxWallClockMs = parsed
    }
    if (maxTokensRaw) {
      const parsed = parseInt(maxTokensRaw.trim(), 10)
      if (!isNaN(parsed) && parsed > 0) budgetPartial.maxTokens = parsed
    }
    if (Object.keys(budgetPartial).length > 0) partial.budget = budgetPartial
  }

  return partial
}

/**
 * Resolves the effective loop config for a turn by walking the precedence
 * chain (highest first):
 *
 * 1. `callerLoop` — per-call `runAiAgentText({ loop })` override (Phase 1).
 * 2. Tenant override row — NOT yet implemented in DB; always `undefined` here.
 *    // TODO(Phase 1782-3): hydrate loop columns from ai_agent_runtime_overrides
 * 3. `<MODULE>_AI_LOOP_*` env shorthands (Phase 3) — only MAX_STEPS,
 *    MAX_WALL_CLOCK_MS, MAX_TOKENS. Lower precedence than DB override but higher
 *    than the agent's code-declared defaults.
 * 4. `agent.loop` — agent's declarative loop config.
 * 5. `agent.maxSteps` (deprecated alias) — mapped to `{ maxSteps: agent.maxSteps }`.
 * 6. `wrapperDefault` — the wrapper's hardcoded fallback.
 *
 * Each source contributes only the fields it sets explicitly; fields absent at
 * a higher-priority source fall through to a lower-priority one. The merge is
 * performed left-to-right with higher-priority sources winning field-by-field.
 *
 * Throws `AgentPolicyError` code `loop_runtime_override_disabled` when the
 * agent opts out of per-call overrides and a caller loop was supplied.
 *
 * Phase 0 + Phase 1 + Phase 3 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
function mergeLoopBudget(
  lower: AiAgentLoopConfig['budget'] | undefined,
  higher: AiAgentLoopConfig['budget'] | undefined,
): AiAgentLoopConfig['budget'] | undefined {
  if (!lower && !higher) return undefined
  const merged = { ...(lower ?? {}), ...(higher ?? {}) }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function clampOptionalMin(ceiling: number | undefined, requested: number | undefined): number | undefined {
  if (ceiling === undefined) return requested
  if (requested === undefined) return ceiling
  return Math.min(ceiling, requested)
}

function clampBudgetToCeiling(
  ceiling: AiAgentLoopConfig['budget'] | undefined,
  requested: AiAgentLoopConfig['budget'] | undefined,
): AiAgentLoopConfig['budget'] | undefined {
  if (!ceiling && !requested) return undefined
  const clamped: NonNullable<AiAgentLoopConfig['budget']> = {}
  const maxToolCalls = clampOptionalMin(ceiling?.maxToolCalls, requested?.maxToolCalls)
  const maxWallClockMs = clampOptionalMin(ceiling?.maxWallClockMs, requested?.maxWallClockMs)
  const maxTokens = clampOptionalMin(ceiling?.maxTokens, requested?.maxTokens)
  if (maxToolCalls !== undefined) clamped.maxToolCalls = maxToolCalls
  if (maxWallClockMs !== undefined) clamped.maxWallClockMs = maxWallClockMs
  if (maxTokens !== undefined) clamped.maxTokens = maxTokens
  return Object.keys(clamped).length > 0 ? clamped : undefined
}

export function resolveEffectiveLoopConfig(
  agent: AiAgentDefinition,
  callerLoop?: Partial<AiAgentLoopConfig> | undefined,
  wrapperDefault?: AiAgentLoopConfig,
  tenantLoopOverride?: Partial<AiAgentLoopConfig> | null,
): AiAgentLoopConfig {
  assertLoopRuntimeOverrideAllowed(agent, callerLoop)

  const effectiveDefault = wrapperDefault ?? WRAPPER_DEFAULT_LOOP_CHAT

  // Build base from lowest-priority: wrapper default → legacy maxSteps → agent.loop
  const legacyMaxSteps: AiAgentLoopConfig | undefined =
    typeof agent.maxSteps === 'number' && agent.maxSteps > 0 && !agent.loop
      ? { maxSteps: agent.maxSteps }
      : undefined

  const base: AiAgentLoopConfig = {
    ...effectiveDefault,
    ...(legacyMaxSteps ?? {}),
    ...(agent.loop ?? {}),
  }

  // Priority #3: env shorthands (<MODULE>_AI_LOOP_*)
  const envOverride = readModuleLoopEnv(agent.moduleId)
  const withEnvBudget = mergeLoopBudget(base.budget, envOverride.budget)
  const withEnv: AiAgentLoopConfig = {
    ...base,
    ...envOverride,
    ...(withEnvBudget !== undefined ? { budget: withEnvBudget } : {}),
  }

  // Priority #2: persisted tenant/agent DB loop override (AI-10)
  const sanitizedTenantLoop: Partial<AiAgentLoopConfig> | null = tenantLoopOverride
    ? {
        ...tenantLoopOverride,
        ...(Array.isArray(tenantLoopOverride.activeTools)
          ? {
              activeTools: tenantLoopOverride.activeTools.filter(
                (toolName) => normalizeAllowedToolNameForAgent(toolName, agent) !== null,
              ),
            }
          : {}),
      }
    : null
  const withTenantBudget = mergeLoopBudget(withEnv.budget, sanitizedTenantLoop?.budget)
  const withTenant: AiAgentLoopConfig = sanitizedTenantLoop
    ? {
        ...withEnv,
        ...sanitizedTenantLoop,
        ...(withTenantBudget !== undefined ? { budget: withTenantBudget } : {}),
      }
    : withEnv

  // Priority #1: caller loop override. Deep-merge budget so partial caller
  // budgets never drop other axes, and clamp HTTP `?loopBudget=` presets so
  // callers can only tighten (never widen) operator/tenant/agent ceilings (`AI-27`).
  let withCaller: AiAgentLoopConfig
  if (!callerLoop) {
    withCaller = withTenant
  } else if (isHttpLoopBudgetPreset(callerLoop)) {
    // Only clamp against explicit operator/tenant/agent ceilings (not wrapper default).
    const explicitCeilingMaxSteps =
      sanitizedTenantLoop?.maxSteps
      ?? envOverride.maxSteps
      ?? agent.loop?.maxSteps
      ?? legacyMaxSteps?.maxSteps
    const clampedMaxSteps = clampOptionalMin(explicitCeilingMaxSteps, callerLoop.maxSteps)
    const clampedBudget = clampBudgetToCeiling(withTenant.budget, callerLoop.budget)
    withCaller = {
      ...withTenant,
      ...callerLoop,
      ...(clampedMaxSteps !== undefined ? { maxSteps: clampedMaxSteps } : {}),
      ...(clampedBudget !== undefined ? { budget: clampedBudget } : {}),
    }
  } else {
    const mergedCallerBudget = mergeLoopBudget(withTenant.budget, callerLoop.budget)
    withCaller = {
      ...withTenant,
      ...callerLoop,
      ...(mergedCallerBudget !== undefined ? { budget: mergedCallerBudget } : {}),
    }
  }

  // Kill switch: persisted tenant kill switch (for HTTP presets or when caller
  // did not explicitly unset it) or active `disabled: true` forces `maxSteps: 1`.
  if (
    withCaller.disabled === true
    || (sanitizedTenantLoop?.disabled === true && (callerLoop === undefined || isHttpLoopBudgetPreset(callerLoop)))
  ) {
    return { ...withCaller, disabled: true, maxSteps: 1 }
  }

  return withCaller
}

/**
 * The reason a budget limit was hit, exposed on `LoopAbortReason` (Phase 3).
 */
export type LoopBudgetAbortReason =
  | 'budget-tool-calls'
  | 'budget-wall-clock'
  | 'budget-tokens'

/**
 * Tracks per-turn budget usage and aborts the run when any limit is exceeded.
 *
 * Usage:
 * 1. Construct with the loop budget and the turn's `AbortController`.
 * 2. Call `wire(onStepFinish)` to get a composed `onStepFinish` that feeds
 *    usage data into the enforcer on every completed step.
 * 3. The enforcer calls `abortController.abort()` with a typed
 *    `LoopBudgetAbortReason` when a limit is hit.
 *
 * Phase 3 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export class BudgetEnforcer {
  private toolCallsUsed = 0
  private tokensUsed = 0
  readonly turnStartMs: number
  abortReason: LoopBudgetAbortReason | null = null

  constructor(
    private readonly budget: AiAgentLoopConfig['budget'],
    private readonly abortController: AbortController,
  ) {
    this.turnStartMs = Date.now()
  }

  get hasActiveBudget(): boolean {
    const b = this.budget
    return (
      b !== undefined &&
      (b.maxToolCalls !== undefined || b.maxWallClockMs !== undefined || b.maxTokens !== undefined)
    )
  }

  recordStep(usage: { inputTokens?: number; outputTokens?: number; toolCalls?: number }): void {
    if (!this.budget) return
    this.toolCallsUsed += usage.toolCalls ?? 0
    this.tokensUsed += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
    this.checkLimits()
  }

  /**
   * Unconditionally aborts the turn for wall-clock exhaustion when invoked by
   * the turn's wall-clock timer, avoiding 1ms libuv setTimeout jitter races (`AI-19`).
   */
  abortWallClock(): void {
    if (!this.budget || this.budget.maxWallClockMs === undefined) return
    this.abort('budget-wall-clock')
  }

  private checkLimits(): void {
    const b = this.budget
    if (!b) return

    if (b.maxToolCalls !== undefined && this.toolCallsUsed >= b.maxToolCalls) {
      this.abort('budget-tool-calls')
      return
    }

    const elapsedMs = Date.now() - this.turnStartMs
    if (b.maxWallClockMs !== undefined && elapsedMs >= b.maxWallClockMs) {
      this.abort('budget-wall-clock')
      return
    }

    if (b.maxTokens !== undefined && this.tokensUsed >= b.maxTokens) {
      this.abort('budget-tokens')
    }
  }

  private abort(reason: LoopBudgetAbortReason): void {
    if (this.abortReason !== null) return
    this.abortReason = reason
    logger.info('Budget exceeded — aborting turn', {
      reason,
      toolCalls: this.toolCallsUsed,
      tokens: this.tokensUsed,
      elapsedMs: Date.now() - this.turnStartMs,
    })
    this.abortController.abort(reason)
  }

  wire(
    userOnStepFinish: AiAgentLoopConfig['onStepFinish'],
  ): AiAgentLoopConfig['onStepFinish'] {
    if (!this.hasActiveBudget) return userOnStepFinish
    return async (event) => {
      this.recordStep({
        inputTokens: event.usage?.inputTokens,
        outputTokens: event.usage?.outputTokens,
        toolCalls: event.toolCalls?.length,
      })
      if (userOnStepFinish) {
        try {
          await userOnStepFinish(event)
        } catch (err) {
          logger.error('User onStepFinish threw; ignoring', { err })
        }
      }
    }
  }
}

/**
 * Builds a wrapper-owned `onStepFinish` collector that aggregates per-step
 * usage and tool-call data into a `LoopTrace` object. The collector chains
 * the user's `onStepFinish` after it aggregates (exceptions from the user's
 * hook are caught and logged but do not abort the turn).
 *
 * Returns both the wired `onStepFinish` hook and a `finalize()` function that
 * resolves the `LoopTrace` once the turn is complete. The `budgetEnforcer`
 * is already wired into `onStepFinish` at a lower layer — this collector sits
 * above it.
 *
 * Phase 4 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export function buildLoopTraceCollector(
  agentId: string,
  sessionId: string,
  turnId: string,
  userOnStepFinish: AiAgentLoopConfig['onStepFinish'],
  toolCallTimings?: ToolCallTimings,
): {
  onStepFinish: AiAgentLoopConfig['onStepFinish']
  finalize: (abortReason: LoopBudgetAbortReason | null) => LoopTrace
} {
  const turnStartMs = Date.now()
  const steps: LoopStepRecord[] = []

  const onStepFinish: AiAgentLoopConfig['onStepFinish'] = async (event) => {
    const stepIndex = steps.length
    const rawEvent = event as unknown as RawStepEvent
    const toolCalls: LoopStepRecord['toolCalls'] = extractStepToolCalls(rawEvent, toolCallTimings).map(
      (extracted) => ({
        ...(extracted.toolCallId ? { toolCallId: extracted.toolCallId } : {}),
        toolName: desanitizeToolNameForDisplay(extracted.toolName),
        args: extracted.args,
        result: extracted.result,
        error: extracted.error,
        repairAttempted: extracted.repairAttempted,
        durationMs: extracted.durationMs ?? 0,
      }),
    )

    const stepMeta = extractStepMeta(rawEvent)
    const textDelta = stepMeta.text
    const finishReason = stepMeta.finishReason as LoopStepRecord['finishReason']
    const modelId = stepMeta.modelId

    steps.push({
      stepIndex,
      modelId,
      toolCalls,
      textDelta,
      usage: {
        inputTokens: stepMeta.usage.inputTokens,
        outputTokens: stepMeta.usage.outputTokens,
      },
      finishReason,
    })

    if (userOnStepFinish) {
      try {
        await userOnStepFinish(event)
      } catch (err) {
        logger.error('User onStepFinish in LoopTrace collector threw; ignoring', { err })
      }
    }
  }

  function finalize(abortReason: LoopBudgetAbortReason | null): LoopTrace {
    const totalDurationMs = Date.now() - turnStartMs
    const totalUsage = steps.reduce(
      (acc, step) => ({
        inputTokens: acc.inputTokens + step.usage.inputTokens,
        outputTokens: acc.outputTokens + step.usage.outputTokens,
      }),
      { inputTokens: 0, outputTokens: 0 },
    )

    let stopReason: LoopTrace['stopReason'] = 'finish-reason'
    if (abortReason === 'budget-tool-calls') stopReason = 'budget-tool-calls'
    else if (abortReason === 'budget-wall-clock') stopReason = 'budget-wall-clock'
    else if (abortReason === 'budget-tokens') stopReason = 'budget-tokens'

    return {
      agentId,
      sessionId,
      turnId,
      steps,
      stopReason,
      totalDurationMs,
      totalUsage,
    }
  }

  return { onStepFinish, finalize }
}

/**
 * Translates serializable `AiAgentLoopStopCondition` items into the Vercel AI
 * SDK `StopCondition` array ready to pass to `streamText` / `generateText`.
 *
 * The wrapper ALWAYS appends `stepCountIs(maxSteps ?? 10)` as the final item
 * in the returned array (R3 mitigation). This guarantees that a misconfigured
 * `hasToolCall` for a non-existent tool can never cause an infinite loop
 * because the SDK treats `stopWhen` arrays with OR semantics — the step-count
 * fallback will always trip eventually.
 *
 * Phase 0 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export function translateStopConditions(
  loopConfig: AiAgentLoopConfig,
  mapToolName: (toolName: string) => string = (toolName) => toolName,
): StopCondition<ToolSet>[] {
  const effectiveMaxSteps = loopConfig.maxSteps ?? 10
  const userConditions: StopCondition<ToolSet>[] = []

  const rawStopWhen = loopConfig.stopWhen
  if (rawStopWhen) {
    const items = Array.isArray(rawStopWhen) ? rawStopWhen : [rawStopWhen]
    for (const item of items) {
      if (item.kind === 'stepCount') {
        userConditions.push(stepCountIs(item.count))
      } else if (item.kind === 'hasToolCall') {
        userConditions.push(hasToolCall(mapToolName(item.toolName)))
      } else if (item.kind === 'custom') {
        userConditions.push(item.stop as StopCondition<ToolSet>)
      }
    }
  }

  // Always append the hard step-count fallback (R3 mitigation).
  return [...userConditions, stepCountIs(effectiveMaxSteps)]
}

/**
 * Security-critical merge of the wrapper-owned step override with the user's
 * `prepareStep` return value.
 *
 * Guarantees (R1 mitigation — preserving the mutation-approval contract):
 * 1. Any `tools` map returned by the user is intersected with `toolRegistry`
 *    (the policy-gated, mutation-approval-wrapped map). If the user returned
 *    a raw mutation handler, the merged map points at the wrapped one.
 * 2. Any `activeTools` returned by the user is intersected with
 *    `agent.allowedTools`. Out-of-set names are dropped with a single
 *    `loop:active_tools_filtered` warning.
 * 3. A user-returned `tools` map that contains a mutation tool pointing at the
 *    raw handler (not the wrapped one) is rejected with
 *    `AgentPolicyError` code `loop_violates_mutation_policy`.
 * 4. Non-policy fields (`model`, `toolChoice`, `system`, `messages`) from the
 *    user override are honored as-is.
 *
 * Phase 0 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 *
 * ai-sdk 6.0.177 dropped the `tools` field from `PrepareStepResult`, so the
 * map is no longer consumed by `streamText` / `generateText`. We still inspect
 * any `tools` map that a caller passes via a type-asserted result — even
 * though the SDK ignores it — to keep the defense-in-depth guard and the
 * existing test contract (R1 mitigation #3) intact.
 */
type StepOverrideWithTools = NonNullable<PrepareStepResult<ToolSet>> & {
  tools?: Record<string, unknown>
}

function normalizeAllowedToolNameForAgent(
  toolName: string,
  agent: AiAgentDefinition,
): string | null {
  if (agent.allowedTools.includes(toolName)) return toolName
  const dottedName = desanitizeToolNameForDisplay(toolName)
  return agent.allowedTools.includes(dottedName) ? dottedName : null
}

export function mergeStepOverrides(
  wrapperOverride: PrepareStepResult<ToolSet>,
  userOverride: PrepareStepResult<ToolSet> | undefined | null,
  agent: AiAgentDefinition,
  wrappedToolRegistry: Record<string, unknown>,
): PrepareStepResult<ToolSet> {
  if (!userOverride) return wrapperOverride

  const merged: StepOverrideWithTools = { ...(wrapperOverride as StepOverrideWithTools) }
  const userWithTools = userOverride as StepOverrideWithTools

  if (userOverride.model !== undefined) {
    merged.model = userOverride.model
  }
  if (userOverride.system !== undefined) {
    merged.system = userOverride.system
  }
  if (userOverride.messages !== undefined) {
    merged.messages = userOverride.messages
  }
  if (userOverride.toolChoice !== undefined) {
    const choice = userOverride.toolChoice
    if (choice && typeof choice === 'object' && choice.type === 'tool' && typeof choice.toolName === 'string') {
      const normalizedChoiceTool = normalizeAllowedToolNameForAgent(choice.toolName, agent)
      if (normalizedChoiceTool === null) {
        logger.warn('loop:tool_choice_filtered — tool not in agent allowedTools; dropping toolChoice', {
          toolName: choice.toolName,
          agentId: agent.id,
        })
      } else {
        merged.toolChoice = { ...choice, toolName: normalizedChoiceTool } as typeof choice
      }
    } else {
      merged.toolChoice = choice
    }
  }

  if (userOverride.activeTools !== undefined) {
    const filtered = userOverride.activeTools.flatMap((name) => {
      const normalized = normalizeAllowedToolNameForAgent(name, agent)
      const allowed = normalized !== null
      if (!allowed) {
        logger.warn('loop:active_tools_filtered — tool not in agent allowedTools; dropping from activeTools', { toolName: name, agentId: agent.id })
      }
      return normalized ? [normalized] : []
    })
    merged.activeTools = filtered
  }

  if (userWithTools.tools !== undefined) {
    const userTools = userWithTools.tools
    const mergedTools: Record<string, unknown> = {}

    for (const [toolKey, userHandler] of Object.entries(userTools)) {
      const wrappedHandler = wrappedToolRegistry[toolKey]
      if (!wrappedHandler) {
        logger.warn('mergeStepOverrides — tool from user prepareStep is not in the wrapper tool registry; dropping', { toolName: toolKey })
        continue
      }
      if (userHandler !== wrappedHandler) {
        const toolDef = toolRegistry.getTool(
          toolKey.replace(/__/g, '.'),
        ) as { isMutation?: boolean } | undefined
        if (toolDef?.isMutation === true) {
          throw new AgentPolicyError(
            'loop_violates_mutation_policy',
            `User prepareStep returned a tools map with raw (unwrapped) mutation handler for "${toolKey}". This bypasses the mutation-approval gate and is rejected.`,
          )
        }
      }
      mergedTools[toolKey] = wrappedHandler
    }
    merged.tools = mergedTools
  }

  return merged
}

function mapPrepareStepResultForModel(
  result: PrepareStepResult<ToolSet>,
  wrappedTools: Record<string, unknown>,
): PrepareStepResult<ToolSet> {
  if (!result) return result
  let next: PrepareStepResult<ToolSet> = result
  if (result.activeTools) {
    const activeTools = result.activeTools
      .map((toolName) => sanitizeToolNameForModel(toolName))
      .filter((toolName) => wrappedTools[toolName] !== undefined)
    next = { ...next, activeTools }
  }
  if (result.toolChoice && typeof result.toolChoice === 'object' && result.toolChoice.type === 'tool') {
    const sanitizedName = sanitizeToolNameForModel(String(result.toolChoice.toolName))
    if (wrappedTools[sanitizedName] !== undefined) {
      next = { ...next, toolChoice: { ...result.toolChoice, toolName: sanitizedName } as typeof result.toolChoice }
    } else {
      const rest = { ...(next as Record<string, unknown>) }
      delete rest.toolChoice
      next = rest as PrepareStepResult<ToolSet>
    }
  }
  return next
}

function mapToolChoiceForModel(
  toolChoice: AiAgentLoopConfig['toolChoice'],
): AiAgentLoopConfig['toolChoice'] {
  if (!toolChoice || typeof toolChoice !== 'object' || toolChoice.type !== 'tool') {
    return toolChoice
  }
  return {
    ...toolChoice,
    toolName: sanitizeToolNameForModel(toolChoice.toolName),
  } as AiAgentLoopConfig['toolChoice']
}

function mapActiveToolsForModel(
  activeTools: string[] | undefined,
  wrappedTools: Record<string, unknown>,
): string[] | undefined {
  if (!activeTools) return undefined
  return activeTools
    .map((toolName) => sanitizeToolNameForModel(toolName))
    .filter((toolName) => wrappedTools[toolName] !== undefined)
}

/**
 * Builds the wrapper-owned `PrepareStepFunction` that enforces the tool
 * allowlist and mutation-approval contract on every step, then composes
 * the user's `prepareStep` on top via `mergeStepOverrides`.
 *
 * This is the SECURITY-CRITICAL function for Phase 0. The wrapper `prepareStep`
 * ensures:
 * - Tool active-set is always a subset of `effectiveLoop.activeTools ?? agent.allowedTools`.
 * - Mutation tools always point at the prepareMutation-wrapped handlers.
 * - User's `prepareStep` return value cannot smuggle raw mutation handlers.
 *
 * Phase 0 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export function buildWrapperPrepareStep(
  agent: AiAgentDefinition,
  effectiveLoop: AiAgentLoopConfig,
  wrappedTools: Record<string, unknown>,
): PrepareStepFunction<ToolSet> {
  return async (state) => {
    const wrapperOverride: PrepareStepResult<ToolSet> = {}

    if (effectiveLoop.activeTools && effectiveLoop.activeTools.length > 0) {
      wrapperOverride.activeTools = effectiveLoop.activeTools.flatMap((name) => {
        const normalized = normalizeAllowedToolNameForAgent(name, agent)
        const allowed = normalized !== null
        if (!allowed) {
          logger.warn('loop:active_tools_filtered — tool not in agent allowedTools; dropping from activeTools', { toolName: name, agentId: agent.id })
        }
        return normalized ? [normalized] : []
      })
    }

    if (effectiveLoop.prepareStep) {
      let userOverride: PrepareStepResult<ToolSet> | undefined | null
      try {
        userOverride = await effectiveLoop.prepareStep(state)
      } catch (error) {
        logger.error('User prepareStep threw; ignoring user override', { agentId: agent.id, err: error })
        return mapPrepareStepResultForModel(wrapperOverride, wrappedTools)
      }
      return mapPrepareStepResultForModel(
        mergeStepOverrides(wrapperOverride, userOverride, agent, wrappedTools),
        wrappedTools,
      )
    }

    return mapPrepareStepResultForModel(wrapperOverride, wrappedTools)
  }
}

/**
 * Validates that a loop config does not set any primitives that are
 * unsupported by the object-mode SDK path (`generateObject` / `streamObject`).
 *
 * Object mode accepts ONLY: `maxSteps`, `budget`, `onStepFinish`,
 * `onStepStart`, `allowRuntimeOverride`. The remaining fields
 * (`prepareStep`, `repairToolCall`, `stopWhen`, `activeTools`,
 * `toolChoice`) are chat-only and will never reach `generateObject`.
 *
 * Throws `AgentPolicyError` code `loop_unsupported_in_object_mode` if any
 * unsupported field is set. This provides an explicit, actionable error
 * rather than a silent no-op.
 *
 * Phase 0 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export function assertLoopObjectModeCompatible(loopConfig: Partial<AiAgentLoopConfig>): void {
  const unsupportedFields: string[] = []

  if (loopConfig.prepareStep !== undefined) unsupportedFields.push('prepareStep')
  if (loopConfig.repairToolCall !== undefined) unsupportedFields.push('repairToolCall')
  if (loopConfig.stopWhen !== undefined) unsupportedFields.push('stopWhen')
  if (loopConfig.activeTools !== undefined) unsupportedFields.push('activeTools')
  if (loopConfig.toolChoice !== undefined) unsupportedFields.push('toolChoice')

  if (unsupportedFields.length > 0) {
    throw new AgentPolicyError(
      'loop_unsupported_in_object_mode',
      `Object-mode agents do not support these loop primitives: ${unsupportedFields.join(', ')}. Use runAiAgentText for agents that require these loop controls.`,
    )
  }
}

interface ResolvedAgentModel {
  model: LanguageModel
  experimental_download?: import('ai').Experimental_DownloadFunction
  modelId: string
  providerId: string
  /**
   * Provider-specific `providerOptions` fragment carrying the mapped end-user
   * safety identifier (undefined when no identifier or no provider mapping).
   */
  providerOptions?: Record<string, unknown>
  /** Whether the resolved chat provider supports input moderation. */
  supportsInputModeration: boolean
  /** Resolved base URL (if any), reused by the moderation endpoint call. */
  baseURL?: string
  /** Which resolution source won, mapped onto the run trace `modelSource`. */
  source?: string
}

function toAgentRunModelSource(source: string | undefined): AgentRunModelSource {
  if (source === 'request_override' || source === 'caller_override') return 'request'
  if (source === 'agent_override' || source === 'tenant_override') return 'runtime-override'
  if (source === 'agent_default') return 'agent'
  return 'default'
}

function listMutationToolNames(toolNames: string[]): Set<string> {
  const mutationToolNames = new Set<string>()
  for (const toolName of toolNames) {
    const registered = toolRegistry.getTool(toolName) as { isMutation?: boolean } | undefined
    if (registered?.isMutation === true) mutationToolNames.add(toolName)
  }
  return mutationToolNames
}

function listRunToolNames(tools: Record<string, unknown> | undefined): string[] {
  return Object.keys(tools ?? {}).map((toolName) => desanitizeToolNameForDisplay(toolName))
}

function buildRunLoopParams(
  loop: AiAgentLoopConfig,
  modelSource: AgentRunModelSource,
): AgentRunLoopParams {
  return {
    maxSteps: loop.maxSteps ?? null,
    toolChoice: loop.toolChoice,
    budget: loop.budget,
    activeTools: loop.activeTools ?? null,
    stopWhenKinds: stopWhenKinds(loop.stopWhen),
    allowRuntimeOverride: loop.allowRuntimeOverride ?? null,
    modelSource,
  }
}

function joinStepText(steps: LoopStepRecord[]): string | null {
  const text = steps.map((step) => step.textDelta ?? '').join('')
  return text.length > 0 ? text : null
}

function serializeObjectOutput(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

export type ResolveAgentTargetModelMetadataInput = {
  agentId: string
  agent?: Pick<
    AiAgentDefinition,
    'id' | 'moduleId' | 'defaultModel' | 'defaultProvider' | 'allowRuntimeOverride' | 'allowRuntimeModelOverride'
  >
  container?: AwilixContainer
  tenantId: string | null
  organizationId: string | null
  modelOverride?: string
  providerOverride?: string
  requestOverride?: { providerId?: string | null; modelId?: string | null; baseURL?: string | null } | null
  env?: EnvLookup
}

export type ResolvedAgentTargetModelMetadata = {
  providerId: string
  modelId: string
  inputModalities?: readonly ('text' | 'image' | 'pdf')[]
}

function normalizeMetadataToken(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function resolveCatalogMetadataWithoutCredentials(
  input: AiModelFactoryInput,
  env: EnvLookup,
): ResolvedAgentTargetModelMetadata | null {
  const wrappedProviders = llmProviderRegistry.list().map((provider) => ({
    ...provider,
    isConfigured: () => true,
  }))
  const byId = new Map<string, (typeof wrappedProviders)[number]>()
  for (const provider of wrappedProviders) {
    byId.set(provider.id, provider)
    for (const alias of providerIdAliases(provider.id)) {
      if (!byId.has(alias)) byId.set(alias, provider)
    }
  }
  const lookupProvider = (rawId: string): (typeof wrappedProviders)[number] | null =>
    byId.get(rawId) ?? byId.get(rawId.toLowerCase()) ?? byId.get(normalizeProviderId(rawId)) ?? null

  const runtimeOverridesAllowed = resolveAllowRuntimeOverride(input)
  const hasModule = typeof input.moduleId === 'string' && input.moduleId.length > 0
  const moduleUpper = hasModule ? input.moduleId!.toUpperCase() : ''
  const bareModelCandidates = [
    runtimeOverridesAllowed ? normalizeMetadataToken(input.requestOverride?.modelId) : null,
    normalizeMetadataToken(input.callerOverride),
    runtimeOverridesAllowed ? normalizeMetadataToken(input.agentOverride?.modelId) : null,
    normalizeMetadataToken(input.agentDefaultModel),
    runtimeOverridesAllowed ? normalizeMetadataToken(input.tenantOverride?.modelId) : null,
    hasModule
      ? normalizeMetadataToken(env[`OM_AI_${moduleUpper}_MODEL`]) ?? normalizeMetadataToken(env[`${moduleUpper}_AI_MODEL`])
      : null,
    normalizeMetadataToken(env.OM_AI_MODEL),
  ].filter((token): token is string => token !== null)

  let inferredProviderId: string | null = null
  const firstModelToken = bareModelCandidates[0] ?? null
  if (firstModelToken) {
    const matched = wrappedProviders.find((candidate) =>
      candidate.defaultModels.some((model) => model.id === firstModelToken),
    )
    if (matched) inferredProviderId = matched.id
  }

  const knownProviderIds = wrappedProviders.map((provider) => provider.id)
  const effectiveAllowlist = intersectAllowlists(env, knownProviderIds, input.tenantAllowlist ?? null)

  const catalogRegistry: AiModelFactoryRegistry = {
    get: (id) => lookupProvider(id),
    list: () => wrappedProviders,
    resolveFirstConfigured: (options) => {
      if (options?.order && options.order.length > 0) {
        for (const id of options.order) {
          const matched = lookupProvider(id)
          if (matched) return matched
        }
        return null
      }
      if (inferredProviderId) {
        return lookupProvider(inferredProviderId)
      }
      if (effectiveAllowlist.providers && effectiveAllowlist.providers.length > 0) {
        for (const id of effectiveAllowlist.providers) {
          const matched = lookupProvider(id)
          if (matched) return matched
        }
      }
      return null
    },
  }

  try {
    const { allowlistResult } = resolveModelSelection(input, catalogRegistry, env)
    const provider = allowlistResult.provider
    const modelId = allowlistResult.modelId
    const modelInfo = provider.defaultModels.find((model) => model.id === modelId)
    return {
      providerId: provider.id,
      modelId,
      ...(modelInfo?.inputModalities ? { inputModalities: modelInfo.inputModalities } : {}),
    }
  } catch (error) {
    if (error instanceof AiModelFactoryError && error.code === 'no_provider_configured') {
      return null
    }
    throw error
  }
}

/**
 * Pure metadata-only model resolution for pre-flight capability checks.
 * Shares the exact override + allowlist resolution chain as `resolveAgentModel`
 * without calling `resolveApiKey`, `createModel`, or consuming offline
 * `getModelFactoryOverride()` replay slots.
 */
export async function resolveAgentTargetModelMetadata(
  input: ResolveAgentTargetModelMetadataInput,
): Promise<ResolvedAgentTargetModelMetadata | null> {
  const agent = input.agent ?? getAgent(input.agentId)
  const [runtimeOverride, tenantAllowlistSnapshot] = await Promise.all([
    resolveRuntimeModelOverride(input.agentId, input.container, input.tenantId, input.organizationId),
    resolveTenantAllowlistSnapshot(input.container, input.tenantId, input.organizationId),
  ])

  const factoryInput: AiModelFactoryInput = {
    moduleId: agent?.moduleId,
    agentDefaultModel: agent?.defaultModel,
    agentDefaultProvider: agent?.defaultProvider,
    callerOverride: input.modelOverride,
    providerOverride: input.providerOverride,
    allowRuntimeOverride: agent ? resolveAllowRuntimeOverride(agent) : true,
    agentOverride: runtimeOverride?.agentOverride ?? undefined,
    tenantOverride: runtimeOverride?.tenantOverride ?? undefined,
    requestOverride: input.requestOverride ?? undefined,
    tenantAllowlist: tenantAllowlistSnapshot ?? null,
  }
  const env = input.env ?? process.env

  if (getModelFactoryOverride()) {
    return resolveCatalogMetadataWithoutCredentials(factoryInput, env)
  }

  try {
    const { allowlistResult } = resolveModelSelection(factoryInput, llmProviderRegistry, env)
    const provider = allowlistResult.provider
    const modelId = allowlistResult.modelId
    const modelInfo = provider.defaultModels.find((model) => model.id === modelId)
    return {
      providerId: provider.id,
      modelId,
      ...(modelInfo?.inputModalities ? { inputModalities: modelInfo.inputModalities } : {}),
    }
  } catch (error) {
    if (error instanceof AiModelFactoryError && error.code === 'no_provider_configured') {
      return null
    }
    throw error
  }
}

function resolveAgentModel(
  agent: AiAgentDefinition,
  modelOverride: string | undefined,
  providerOverride: string | undefined,
  container: AwilixContainer | undefined,
  baseUrlOverride?: string,
  runtimeOverride?: HydratedRuntimeOverride | null,
  requestOverride?: { providerId?: string | null; modelId?: string | null; baseURL?: string | null } | null,
  tenantAllowlist?: TenantAllowlistSnapshot | null,
  endUserIdentifier?: string,
): ResolvedAgentModel {
  const effectiveContainer = container ?? createContainer()
  const resolution = createModelFactory(effectiveContainer).resolveModel({
    moduleId: agent.moduleId,
    agentDefaultModel: agent.defaultModel,
    agentDefaultProvider: agent.defaultProvider,
    agentDefaultBaseUrl: agent.defaultBaseUrl,
    callerOverride: modelOverride,
    providerOverride,
    baseUrlOverride,
    allowRuntimeOverride: resolveAllowRuntimeOverride(agent),
    rejectDisallowedSavedBaseURL: true,
    agentOverride: runtimeOverride?.agentOverride ?? undefined,
    tenantOverride: runtimeOverride?.tenantOverride ?? undefined,
    requestOverride: requestOverride ?? undefined,
    tenantAllowlist: tenantAllowlist ?? null,
    endUserIdentifier,
  })
  return {
    model: resolution.model as LanguageModel,
    experimental_download: resolution.download,
    modelId: resolution.modelId,
    providerId: resolution.providerId,
    providerOptions: resolution.providerOptions,
    supportsInputModeration: resolution.supportsInputModeration === true,
    baseURL: resolution.baseURL,
    source: resolution.source,
  }
}

/**
 * Concatenates the text parts of the most recent user message for run recording. Returns
 * an empty string when there is no user message or no text content.
 */
export function extractLatestUserText(messages: UIMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const raw = messages[index] as unknown as {
      role?: string
      content?: string
      parts?: Array<{ type?: string; text?: string }>
    }
    if (raw.role !== 'user') continue
    if (Array.isArray(raw.parts)) {
      return raw.parts
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('\n')
    }
    return typeof raw.content === 'string' ? raw.content : ''
  }
  return ''
}

const MAX_MODERATION_TEXT_LENGTH = 128 * 1024

function collectModerationText(messages: UIMessage[], attachmentSummary: string | null): string {
  const texts: string[] = []
  let length = 0
  function append(text: string) {
    if (!text) return
    length += text.length + (texts.length ? 1 : 0)
    if (length > MAX_MODERATION_TEXT_LENGTH) throw new AiModerationBlockedError({})
    texts.push(text)
  }
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'text') append(part.text)
    }
  }
  if (attachmentSummary) append(attachmentSummary)
  return texts.join('\n')
}

export interface InputModerationGateParams {
  untrustedInput?: boolean
  supportsInputModeration: boolean
  userText: string
  service: ModerationService | null
  /**
   * Lazy resolver for the moderation provider's API key. Invoked only when the
   * gate actually proceeds (policy active, provider supports moderation, text
   * non-empty, service present) — so callers never pay for (or fail on) key
   * resolution on the common skip paths.
   */
  resolveApiKey: () => string | null
  baseURL?: string
  moderationModel?: string
  perAgentOverride?: boolean | null
  tenantWideOverride?: boolean | null
  env?: EnvLookup
  /**
   * Best-effort side effect invoked with the flagged categories right before
   * the gate throws {@link AiModerationBlockedError}. Phase 3 wires the audit
   * insert + event emit here; it MUST NOT throw (failures are swallowed by the
   * caller) and MUST NOT block the rejection.
   */
  onFlagged?: (categories: Record<string, { flagged: boolean; score: number }>) => void | Promise<void>
}

/**
 * Pre-loop input moderation gate. Screens caller-supplied chat text before
 * the model call. Decoupled from the registry/container so it
 * is unit-testable: the caller resolves the {@link ModerationService} and API
 * key. Throws {@link AiModerationBlockedError} when flagged; honors
 * fail-closed (enforced) vs fail-open (opt-in) on endpoint unavailability.
 */
export async function runInputModerationGate(params: InputModerationGateParams): Promise<void> {
  const policy = resolveModerationPolicy({
    untrustedInput: params.untrustedInput,
    perAgentOverride: params.perAgentOverride,
    tenantWideOverride: params.tenantWideOverride,
    env: params.env,
  })
  if (!isModerationActive(policy)) return
  // The resolved chat provider has no moderation endpoint — rely on its own
  // server-side filtering and skip the gate.
  if (!params.supportsInputModeration) return
  const text = params.userText.trim()
  if (!text) return

  const failClosed = shouldFailClosed(policy)
  const failOpenOrThrow = (reason: string, error?: unknown): void => {
    if (failClosed) {
      if (error instanceof AiModerationUnavailableError) throw error
      throw new AiModerationUnavailableError(reason, error)
    }
    logger.warn('Input moderation unavailable; failing open for opt-in surface', { reason })
  }

  if (!params.service) {
    return failOpenOrThrow('moderation service is not available in the container')
  }
  const apiKey = params.resolveApiKey()
  if (!apiKey) {
    return failOpenOrThrow('no API key available for the moderation provider')
  }

  let result
  try {
    result = await params.service.checkInput({
      text,
      apiKey,
      baseURL: params.baseURL,
      model: params.moderationModel,
    })
  } catch (error) {
    if (error instanceof AiModerationUnavailableError) {
      return failOpenOrThrow(error.message, error)
    }
    throw error
  }

  if (result.flagged) {
    if (params.onFlagged) {
      try {
        await params.onFlagged(result.categories)
      } catch (error) {
        logger.error('Moderation flag side effect failed (rejection still applies)', { err: error })
      }
    }
    throw new AiModerationBlockedError(result.categories)
  }
}

/**
 * Compute the tenant-salted end-user safety identifier for a chat turn,
 * best-effort. Returns undefined (never throws) so a derivation failure — e.g.
 * a missing base secret in a misconfigured environment — degrades to "no
 * identifier attached" instead of breaking the chat. Failures are logged.
 */
function resolveEndUserIdentifier(authContext: AiChatRequestContext): string | undefined {
  try {
    return computeEndUserIdentifier(authContext.tenantId, authContext.userId)
  } catch (error) {
    logger.warn('Failed to derive end-user safety identifier', { err: error })
    return undefined
  }
}

async function resolveTenantAllowlistSnapshot(
  container: AwilixContainer | undefined,
  tenantId: string | null,
  organizationId: string | null,
): Promise<TenantAllowlistSnapshot | null> {
  if (!tenantId || !container) return null
  let em: EntityManager | null = null
  try {
    em = container.resolve<EntityManager>('em')
  } catch {
    em = null
  }
  if (!em || typeof (em as { findOne?: unknown }).findOne !== 'function') return null
  try {
    const repo = new AiTenantModelAllowlistRepository(em)
    return await repo.getSnapshot({
      tenantId,
      organizationId: organizationId ?? null,
    })
  } catch (error) {
    logger.error('Tenant allowlist lookup failed; failing closed', { err: error })
    reportAiAssistantError(error, 'ai_assistant.tenant_allowlist_lookup_failed')
    throw new AgentPolicyError(
      'tenant_allowlist_unavailable',
      '[internal] Tenant model allowlist lookup failed; refusing to bypass tenant model restrictions.',
    )
  }
}

/**
 * Composes the effective system prompt for a run. When the agent declares a
 * `resolvePageContext` callback AND the incoming request carries both
 * `entityType` (or its `recordType` alias) and `recordId`, the callback is invoked and its return value
 * is appended to `agent.systemPrompt`. Throwing callbacks are caught and
 * logged without failing the request — the spec allows hydration to be
 * best-effort until Step 5.2 wires a stricter contract.
 *
 * `userId` identifies the authenticated caller and is forwarded to the callback
 * so it can authorize user-scoped hydration. It MUST come from the server-side
 * auth context — `pageContext` is browser-supplied and is never read for it.
 * The parameter is trailing and optional so existing five-argument callers keep
 * working; they simply hand the resolver no verified identity.
 */
export async function composeSystemPrompt(
  agent: AiAgentDefinition,
  pageContext: AgentRequestPageContext | undefined,
  container: AwilixContainer | undefined,
  tenantId: string | null,
  organizationId: string | null,
  userId?: string | null,
): Promise<string> {
  const composed = await composeSystemPromptWithMeta(
    agent,
    pageContext,
    container,
    tenantId,
    organizationId,
    userId,
  )
  return composed.prompt
}

export type PromptOverrideReference = { id: string; version: number }

export type AgentRunPromptContext = {
  systemPrompt: string
  promptOverride: PromptOverrideReference | null
  pageContextHydrated: boolean
  attachmentCount: number
  provider: string | null
  modelId: string | null
}

async function reportPromptResolved(
  observe: AiAgentCallObserver | undefined,
  agentId: string,
  runContext: AgentRunPromptContext,
): Promise<void> {
  await notifyPromptResolved(observe, {
    agentId,
    systemPrompt: runContext.systemPrompt,
    promptOverride: runContext.promptOverride,
    pageContextHydrated: runContext.pageContextHydrated,
    attachmentCount: runContext.attachmentCount,
    provider: runContext.provider,
    modelId: runContext.modelId,
  })
}

export type ComposedSystemPromptWithMeta = {
  prompt: string
  promptOverride: PromptOverrideReference | null
  pageContextHydrated: boolean
}

export async function composeSystemPromptWithMeta(
  agent: AiAgentDefinition,
  pageContext: AgentRequestPageContext | undefined,
  container: AwilixContainer | undefined,
  tenantId: string | null,
  organizationId: string | null,
  userId?: string | null,
  options?: { skipPromptOverride?: boolean; conversationId?: string | null },
): Promise<ComposedSystemPromptWithMeta> {
  const resolvedBase = options?.skipPromptOverride
    ? { prompt: agent.systemPrompt, override: null }
    : await resolveSystemPromptWithOverrideMeta(
        agent,
        container,
        tenantId,
        organizationId,
      )
  const baseFromOverride = resolvedBase.prompt
  const unhydrated: ComposedSystemPromptWithMeta = {
    prompt: baseFromOverride,
    promptOverride: resolvedBase.override,
    pageContextHydrated: false,
  }
  const resolve = agent.resolvePageContext
  if (!resolve) return unhydrated
  const canonicalEntityType = pageContext?.entityType
  const recordType = pageContext?.recordType
  const alias = typeof recordType === 'string' && recordType.trim().length > 0 ? recordType : null
  const entityType = canonicalEntityType || alias
  const recordId = pageContext?.recordId
  if (typeof entityType !== 'string' || entityType.length === 0) return unhydrated
  if (typeof recordId !== 'string' || recordId.length === 0) return unhydrated
  if (!container) {
    logger.warn('Agent declares resolvePageContext but no container was passed to runAiAgentText; skipping hydration', { agentId: agent.id })
    return unhydrated
  }
  const hydrationInput: AiAgentPageContextInput = {
    entityType,
    recordId,
    container,
    tenantId,
    organizationId,
    userId: userId ?? null,
    ...(options?.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
  }
  try {
    const hydrated = await resolve(hydrationInput)
    if (typeof hydrated === 'string' && hydrated.trim().length > 0) {
      return { ...unhydrated, prompt: `${baseFromOverride}\n\n${hydrated}`, pageContextHydrated: true }
    }
  } catch (error) {
    logger.error('resolvePageContext failed; continuing without hydration', { agentId: agent.id, err: error })
    reportAiAssistantError(error, 'ai_assistant.page_context_hydration_failed', { agentId: agent.id })
  }
  return unhydrated
}

/**
 * Fetches the latest tenant-scoped prompt override for `agent` (if any) and
 * layers it onto the built-in `systemPrompt` via the additive merge helper.
 *
 * BC + fail-open: every failure mode — missing container, missing `em`
 * registration, repository throw, missing migration — is logged at `warn`
 * and falls back to `agent.systemPrompt`. A chat turn MUST never fail on
 * override lookup (per Step 5.3 spec: "If the repo call throws, log and
 * fall back to the built-in prompt — never fail the chat request").
 */
export async function resolveSystemPromptWithOverrideMeta(
  agent: AiAgentDefinition,
  container: AwilixContainer | undefined,
  tenantId: string | null,
  organizationId: string | null,
): Promise<{ prompt: string; override: PromptOverrideReference | null }> {
  const base = agent.systemPrompt
  const fallback = { prompt: base, override: null }
  if (!tenantId || !container) return fallback
  let em: EntityManager | null = null
  try {
    em = container.resolve<EntityManager>('em')
  } catch {
    em = null
  }
  if (!em) return fallback
  try {
    const repo = new AiAgentPromptOverrideRepository(em)
    const latest = await repo.getLatest(agent.id, {
      tenantId,
      organizationId: organizationId ?? null,
    })
    if (!latest || !latest.sections || Object.keys(latest.sections).length === 0) {
      return fallback
    }
    return {
      prompt: composeSystemPromptWithOverride(base, { sections: latest.sections }),
      override: { id: latest.id, version: latest.version },
    }
  } catch (error) {
    logger.warn('Prompt-override lookup failed; falling back to built-in prompt', { agentId: agent.id, err: error })
    reportAiAssistantError(error, 'ai_assistant.prompt_override_lookup_failed', { agentId: agent.id })
    return fallback
  }
}

/**
 * Looks up the tenant-scoped `mutationPolicy` override for `agentId` (Step
 * 5.4). Fails SAFE (`AI-28`): when the DB query throws or returns a corrupt
 * enum value, downgrades to `'read-only'` rather than failing open to a
 * code-declared mutating policy. Missing container/`em` still returns `null`.
 */
async function resolveMutationPolicyOverride(
  agentId: string,
  container: AwilixContainer | undefined,
  tenantId: string | null,
  organizationId: string | null,
): Promise<AiAgentMutationPolicy | null> {
  if (!tenantId || !container) return null
  let em: EntityManager | null = null
  try {
    em = container.resolve<EntityManager>('em')
  } catch {
    em = null
  }
  if (!em || typeof (em as { findOne?: unknown }).findOne !== 'function') return null
  try {
    const repo = new AiAgentMutationPolicyOverrideRepository(em)
    const row = await repo.get(agentId, { tenantId, organizationId: organizationId ?? null })
    if (!row) return null
    const raw = row.mutationPolicy
    if (!isKnownMutationPolicy(raw)) {
      logger.warn('Corrupt mutationPolicy override row; failing safe to read-only', { agentId, policy: raw })
      reportAiAssistantError(new Error('Corrupt mutationPolicy override row'), 'ai_assistant.mutation_policy_override_corrupt', { agentId })
      return 'read-only'
    }
    return raw
  } catch (error) {
    logger.error('mutationPolicy override lookup failed; failing safe to read-only', { agentId, err: error })
    reportAiAssistantError(error, 'ai_assistant.mutation_policy_override_lookup_failed', { agentId })
    return 'read-only'
  }
}

type PersistedRuntimeOverrideRow = {
  agentId?: string | null
  providerId?: string | null
  modelId?: string | null
  baseUrl?: string | null
  loopDisabled?: boolean | null
  loopMaxSteps?: number | null
  loopMaxToolCalls?: number | null
  loopMaxWallClockMs?: number | null
  loopMaxTokens?: number | null
  loopStopWhenJson?: unknown
  loopActiveToolsJson?: unknown
}

type HydratedModelAxisOverride = {
  providerId?: string | null
  modelId?: string | null
  baseURL?: string | null
}

type HydratedRuntimeOverride = {
  agentOverride?: HydratedModelAxisOverride | null
  tenantOverride?: HydratedModelAxisOverride | null
  loop?: Partial<AiAgentLoopConfig> | null
}

function toModelAxisOverride(row: PersistedRuntimeOverrideRow | null | undefined): HydratedModelAxisOverride | null {
  if (!row) return null
  const providerId = row.providerId ?? null
  const modelId = row.modelId ?? null
  const baseURL = row.baseUrl ?? null
  if (providerId === null && modelId === null && baseURL === null) return null
  return { providerId, modelId, baseURL }
}

function sanitizePersistedStopWhen(raw: unknown): AiAgentLoopConfig['stopWhen'] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const valid: Array<{ kind: 'stepCount'; count: number } | { kind: 'hasToolCall'; toolName: string }> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record.kind === 'stepCount' && typeof record.count === 'number' && Number.isInteger(record.count) && record.count > 0) {
      valid.push({ kind: 'stepCount', count: record.count })
    } else if (record.kind === 'hasToolCall' && typeof record.toolName === 'string' && record.toolName.trim().length > 0) {
      valid.push({ kind: 'hasToolCall', toolName: record.toolName.trim() })
    }
  }
  return valid.length > 0 ? valid : undefined
}

function sanitizePersistedActiveTools(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const valid = raw.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
  return valid
}

function extractLoopOverrideFromRows(
  agentRow: PersistedRuntimeOverrideRow | null | undefined,
  tenantRow: PersistedRuntimeOverrideRow | null | undefined,
): Partial<AiAgentLoopConfig> | null {
  const disabled = agentRow?.loopDisabled ?? tenantRow?.loopDisabled ?? null
  const maxSteps = agentRow?.loopMaxSteps ?? tenantRow?.loopMaxSteps ?? null
  const maxToolCalls = agentRow?.loopMaxToolCalls ?? tenantRow?.loopMaxToolCalls ?? null
  const maxWallClockMs = agentRow?.loopMaxWallClockMs ?? tenantRow?.loopMaxWallClockMs ?? null
  const maxTokens = agentRow?.loopMaxTokens ?? tenantRow?.loopMaxTokens ?? null
  const rawStopWhen = agentRow?.loopStopWhenJson ?? tenantRow?.loopStopWhenJson ?? null
  const rawActiveTools = agentRow?.loopActiveToolsJson ?? tenantRow?.loopActiveToolsJson ?? null

  const loop: Partial<AiAgentLoopConfig> = {}
  if (typeof disabled === 'boolean') loop.disabled = disabled
  if (typeof maxSteps === 'number' && Number.isFinite(maxSteps) && maxSteps > 0) {
    loop.maxSteps = Math.floor(maxSteps)
  }
  const budget: NonNullable<AiAgentLoopConfig['budget']> = {}
  if (typeof maxToolCalls === 'number' && Number.isFinite(maxToolCalls) && maxToolCalls > 0) {
    budget.maxToolCalls = Math.floor(maxToolCalls)
  }
  if (typeof maxWallClockMs === 'number' && Number.isFinite(maxWallClockMs) && maxWallClockMs > 0) {
    budget.maxWallClockMs = Math.floor(maxWallClockMs)
  }
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
    budget.maxTokens = Math.floor(maxTokens)
  }
  if (Object.keys(budget).length > 0) {
    loop.budget = budget
  }
  const stopWhen = sanitizePersistedStopWhen(rawStopWhen)
  if (stopWhen !== undefined) loop.stopWhen = stopWhen
  const activeTools = sanitizePersistedActiveTools(rawActiveTools)
  if (activeTools !== undefined) loop.activeTools = activeTools

  return Object.keys(loop).length > 0 ? loop : null
}

/**
 * Looks up the per-agent (`agentId !== null`) and org/tenant default
 * (`agentId: null`) AI runtime override rows (provider / model / baseURL and
 * all 7 persisted loop columns) for the given agent.
 *
 * Model/provider/baseURL axes are returned separately as `agentOverride` and
 * `tenantOverride` so `model-factory.ts` can place per-agent overrides above
 * `agentDefaultModel` and org/tenant defaults below it (Option A — "most
 * specific wins"). Loop columns continue to merge per-agent over org/tenant
 * default axis-by-axis so a loop-only agent row never shadows the org/tenant
 * default model override (`AI-10`).
 */
async function resolveRuntimeModelOverride(
  agentId: string | null,
  container: AwilixContainer | undefined,
  tenantId: string | null,
  organizationId: string | null,
): Promise<HydratedRuntimeOverride | null> {
  if (!tenantId || !container) return null
  let em: EntityManager | null = null
  try {
    em = container.resolve<EntityManager>('em')
  } catch {
    em = null
  }
  if (!em) return null
  try {
    const repo = new AiAgentRuntimeOverrideRepository(em)
    const hasGetExact = typeof (repo as { getExact?: unknown }).getExact === 'function'
    let agentRow: PersistedRuntimeOverrideRow | null = null
    let tenantRow: PersistedRuntimeOverrideRow | null = null
    if (agentId === null) {
      tenantRow = (await repo.getDefault({ tenantId, organizationId: organizationId ?? null, agentId: null })) as PersistedRuntimeOverrideRow | null
    } else if (hasGetExact) {
      const [exactRow, defaultRow] = await Promise.all([
        repo.getExact({ tenantId, organizationId: organizationId ?? null, agentId }),
        repo.getDefault({ tenantId, organizationId: organizationId ?? null, agentId: null }),
      ])
      agentRow = exactRow as PersistedRuntimeOverrideRow | null
      tenantRow = defaultRow as PersistedRuntimeOverrideRow | null
    } else {
      const fallbackRow = (await repo.getDefault({ tenantId, organizationId: organizationId ?? null, agentId })) as PersistedRuntimeOverrideRow | null
      if (fallbackRow) {
        if (fallbackRow.agentId === null) {
          tenantRow = fallbackRow
        } else {
          agentRow = fallbackRow
        }
      }
    }
    if (!agentRow && !tenantRow) return null
    const agentOverride = toModelAxisOverride(agentRow)
    const tenantOverride = toModelAxisOverride(tenantRow)
    const loop = extractLoopOverrideFromRows(agentRow, tenantRow)
    return {
      agentOverride,
      tenantOverride,
      ...(loop ? { loop } : {}),
    }
  } catch (error) {
    logger.error('Runtime model override lookup failed; refusing to run without operator controls', { agentId, err: error })
    reportAiAssistantError(error, 'ai_assistant.runtime_model_override_lookup_failed', { agentId: agentId ?? '(tenant-default)' })
    throw new AgentPolicyError('tenant_allowlist_unavailable', '[internal] Runtime policy unavailable.')
  }
}

/**
 * Precedence for per-call `agentDefinition` runs (e.g. UI-defined agents):
 * - (a) both `defaultProvider` and `defaultModel` unset -> inherit org/tenant
 *   default `providerId`, `modelId`, and `baseURL`.
 * - (b) `defaultProvider` set with `defaultModel` unset -> omit org/tenant
 *   default `providerId` and `modelId` (inheriting `baseURL` only when
 *   `defaultProvider` matches the org/tenant default row's `providerId`) so
 *   `model-factory` uses that provider's own default model.
 * - (c) both set -> agent definition's `(defaultProvider, defaultModel)` pair
 *   wins over org/tenant defaults (inheriting `baseURL` only when
 *   `defaultProvider` matches).
 */
function resolvePerCallTenantRuntimeOverride(
  agentDefinition: AiAgentDefinition,
  tenantWideOverride: HydratedRuntimeOverride | null,
): HydratedRuntimeOverride | null {
  if (!tenantWideOverride) return null
  const tenantDefault = tenantWideOverride.tenantOverride ?? null
  if (!tenantDefault) {
    return tenantWideOverride.loop ? { agentOverride: null, tenantOverride: null, loop: tenantWideOverride.loop } : null
  }
  const defProvider = agentDefinition.defaultProvider?.trim() || null
  const defModel = agentDefinition.defaultModel?.trim() || null
  if (!defProvider && !defModel) {
    return {
      agentOverride: null,
      tenantOverride: tenantDefault,
      ...(tenantWideOverride.loop ? { loop: tenantWideOverride.loop } : {}),
    }
  }
  const providerMatches =
    Boolean(defProvider) &&
    Boolean(tenantDefault.providerId) &&
    tenantDefault.providerId!.trim().toLowerCase() === defProvider!.toLowerCase()
  return {
    agentOverride: null,
    tenantOverride: {
      providerId: null,
      modelId: null,
      baseURL: providerMatches ? tenantDefault.baseURL ?? null : null,
    },
    ...(tenantWideOverride.loop ? { loop: tenantWideOverride.loop } : {}),
  }
}

/**
 * Resolves the per-agent and tenant-wide `input_moderation` override values for
 * the moderation policy precedence. Fails safe (`perAgentOverride: true`) on
 * DB errors so transient outages cannot disable moderation (`AI-28`).
 */
async function resolveModerationOverrideValues(
  container: AwilixContainer | undefined,
  tenantId: string | null,
  organizationId: string | null,
  agentId: string | null,
): Promise<{ perAgentOverride: boolean | null; tenantWideOverride: boolean | null }> {
  const empty = { perAgentOverride: null, tenantWideOverride: null }
  if (!tenantId || !container) return empty
  let em: EntityManager | null = null
  try {
    em = container.resolve<EntityManager>('em')
  } catch {
    em = null
  }
  if (!em || typeof (em as { findOne?: unknown }).findOne !== 'function') return empty
  try {
    const repo = new AiAgentRuntimeOverrideRepository(em)
    const hasGetExact = typeof (repo as { getExact?: unknown }).getExact === 'function'
    const [agentRow, tenantRow] = await Promise.all([
      agentId !== null && hasGetExact
        ? repo.getExact({ tenantId, organizationId: organizationId ?? null, agentId })
        : Promise.resolve(null),
      repo.getDefault({ tenantId, organizationId: organizationId ?? null, agentId: null }),
    ])
    return {
      perAgentOverride: agentRow?.inputModeration ?? null,
      tenantWideOverride: tenantRow?.inputModeration ?? null,
    }
  } catch (error) {
    logger.error('Moderation override lookup failed; failing safe with moderation enabled', { agentId, err: error })
    reportAiAssistantError(error, 'ai_assistant.moderation_override_lookup_failed', { agentId: agentId ?? '(tenant-default)' })
    return { perAgentOverride: true, tenantWideOverride: true }
  }
}

/**
 * Normalizes simple `{ role, content }` chat messages into the AI SDK
 * `UIMessage` shape that `convertToModelMessages` requires. When the
 * incoming message already carries a `parts` array it is left untouched;
 * otherwise a single `TextUIPart` is synthesized from `content`.
 */
function ensureUiMessageShape(messages: UIMessage[]): UIMessage[] {
  return messages.map((message, index) => {
    const raw = message as unknown as { id?: string; role?: string; content?: string; parts?: unknown[] }
    if (Array.isArray(raw.parts) && raw.parts.length > 0) {
      // Already has parts — only ensure `id` is present
      return { ...message, id: raw.id ?? `msg-${index}` } as UIMessage
    }
    const textContent = typeof raw.content === 'string' ? raw.content : ''
    return {
      id: raw.id ?? `msg-${index}`,
      role: raw.role ?? 'user',
      parts: [{ type: 'text', text: textContent }],
    } as unknown as UIMessage
  })
}

/**
 * Appends AI SDK v6 `FileUIPart` entries to the last user message in the
 * request so resolved attachment bytes / signed URLs reach the model. Pure
 * helper so chat-mode and object-mode share identical behavior — any
 * divergence here breaks the Step 3.6 parity contract.
 */
function attachAttachmentsToMessages(
  messages: UIMessage[],
  parts: readonly AiResolvedAttachmentPart[],
): UIMessage[] {
  if (parts.length === 0) return messages
  const fileParts = attachmentPartsToUiFileParts(parts)
  const attachmentTextContext = formatAttachmentContextForUserMessage(parts)
  const appendedParts: Array<Record<string, unknown>> = [
    ...fileParts,
    ...(attachmentTextContext ? [{ type: 'text', text: attachmentTextContext }] : []),
  ]
  if (appendedParts.length === 0) return messages
  const next = messages.slice()
  let lastUserIndex = -1
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const candidate = next[index] as unknown as { role?: string }
    if (candidate?.role === 'user') {
      lastUserIndex = index
      break
    }
  }
  if (lastUserIndex === -1) {
    next.push({
      id: 'ai-runtime-attachments',
      role: 'user',
      parts: appendedParts as unknown as UIMessage['parts'],
    } as unknown as UIMessage)
    return next
  }
  const source = next[lastUserIndex] as unknown as { parts?: unknown[] }
  const existingParts = Array.isArray(source.parts) ? source.parts : []
  next[lastUserIndex] = {
    ...(next[lastUserIndex] as object),
    parts: [...existingParts, ...appendedParts],
  } as UIMessage
  return next
}

async function executeInputModerationGateForAgent(params: {
  agent: AiAgentDefinition
  authContext: AiChatRequestContext
  container?: AwilixContainer
  resolvedModel: {
    providerId: string
    modelId: string
    baseURL?: string
    supportsInputModeration?: boolean
  }
  normalizedMessages: UIMessage[]
  attachmentContext: string | null
  skipPerAgentOverride?: boolean
}): Promise<void> {
  let moderationService: ModerationService | null = null
  try {
    moderationService = params.container?.resolve<ModerationService>('moderationService') ?? null
  } catch {
    moderationService = null
  }
  const moderationOverrides =
    params.resolvedModel.supportsInputModeration && params.agent.untrustedInput !== true
      ? await resolveModerationOverrideValues(
          params.container,
          params.authContext.tenantId,
          params.authContext.organizationId,
          params.skipPerAgentOverride ? null : params.agent.id,
        )
      : { perAgentOverride: null, tenantWideOverride: null }

  await runInputModerationGate({
    untrustedInput: params.agent.untrustedInput,
    supportsInputModeration: params.resolvedModel.supportsInputModeration === true,
    perAgentOverride: moderationOverrides.perAgentOverride,
    tenantWideOverride: moderationOverrides.tenantWideOverride,
    get userText() {
      return collectModerationText(params.normalizedMessages, params.attachmentContext)
    },
    service: moderationService,
    resolveApiKey: () => llmProviderRegistry.get(params.resolvedModel.providerId)?.resolveApiKey() ?? null,
    baseURL: params.resolvedModel.baseURL,
    moderationModel: process.env.OM_AI_MODERATION_MODEL,
    onFlagged: (categories) =>
      recordModerationFlag(
        {
          tenantId: params.authContext.tenantId,
          organizationId: params.authContext.organizationId,
          agentId: params.agent.id,
          userId: params.authContext.userId,
          providerId: params.resolvedModel.providerId,
          modelId: params.resolvedModel.modelId,
          categories,
        },
        params.container,
      ),
  })
}

/**
 * Builds a runtime "MUTATION POLICY (RUNTIME)" block describing the
 * EFFECTIVE policy for this turn — what the model should expect when it
 * calls each whitelisted mutation tool. Generated dynamically because:
 *
 *   - the agent's static prompt cannot know which per-tenant override is
 *     in force (`destructive-confirm-required` flips most writes to
 *     run-direct) and would otherwise mislead the operator with stale
 *     "this requires approval" copy;
 *   - the per-tool `isDestructive` flag determines whether each
 *     whitelisted write goes through the approval card or runs inline.
 *
 * Without this block, the model parrots its hardcoded "always route
 * through the approval card" prompt language and tells the user "your
 * change is awaiting approval" when in fact the dispatcher already
 * applied the change directly. The injected block flips the model to
 * report results accurately ("applied", "pending your approval", or
 * "blocked because read-only") tool-by-tool.
 */
function buildRuntimeMutationPolicySection(
  agent: { id: string; mutationPolicy?: string | null; allowedTools: string[] },
  mutationPolicyOverride: string | null,
  channel: AiPendingActionChannel = 'agent',
): string | null {
  const effective = resolveEffectiveMutationPolicy(
    (agent.mutationPolicy ?? null) as never,
    (mutationPolicyOverride ?? null) as never,
    agent.id,
  )
  const lines: string[] = []
  lines.push('MUTATION POLICY (RUNTIME)')
  const declaredPolicy = agent.mutationPolicy ?? 'read-only'
  lines.push(`Declared agent policy: ${declaredPolicy}.`)
  if (mutationPolicyOverride && effective === mutationPolicyOverride && effective !== declaredPolicy) {
    lines.push(`Tenant override active: ${mutationPolicyOverride}.`)
  }
  lines.push(`Effective policy: ${effective}.`)

  // Bucket the agent's allowlisted tools into "gated" / "direct" / "conditional"
  // / "blocked" so the model can phrase outcomes correctly per tool.
  // `conditional` covers tools whose `isDestructive` is a predicate function:
  // their gate-vs-direct decision depends on the per-call input (e.g.
  // `customers.manage_deal_comment` gates only its delete branch under
  // `destructive-confirm-required`).
  const direct: string[] = []
  const gated: string[] = []
  const conditional: string[] = []
  const blocked: string[] = []
  for (const toolName of agent.allowedTools) {
    const tool = toolRegistry.getTool(toolName) as
      | { isMutation?: boolean; isDestructive?: boolean | ((input: unknown) => boolean) }
      | undefined
    if (!tool || tool.isMutation !== true) continue
    if (effective === 'read-only') {
      blocked.push(toolName)
      continue
    }
    if (effective === 'confirm-required' || channel !== 'agent') {
      gated.push(toolName)
      continue
    }
    // destructive-confirm-required — fail-safe: only tools explicitly marked
    // `isDestructive: false` run directly; unmarked mutation tools are gated.
    if (typeof tool.isDestructive === 'function') {
      conditional.push(toolName)
    } else if (tool.isDestructive === false) {
      direct.push(toolName)
    } else {
      gated.push(toolName)
    }
  }

  if (
    direct.length === 0 &&
    gated.length === 0 &&
    conditional.length === 0 &&
    blocked.length === 0
  ) {
    // Read-only agent with no mutation tools — no runtime policy block needed.
    return null
  }
  if (direct.length > 0) {
    lines.push('')
    lines.push(
      `Tools that WILL RUN DIRECTLY (no approval card, no pending action) under the effective policy: ${direct.join(', ')}.`,
    )
    lines.push(
      'When you call any of these and the call returns successfully, the change has ALREADY BEEN APPLIED. Report it in the past tense ("Updated …", "Added …", "Created …"). Do NOT tell the operator the action is "pending your approval" or "awaiting confirmation" — that would be a false statement under the current policy.',
    )
  }
  if (gated.length > 0) {
    lines.push('')
    lines.push(
      `Tools that REQUIRE APPROVAL under the effective policy: ${gated.join(', ')}.`,
    )
    lines.push(
      channel === 'agent'
        ? 'Read the tool result envelope `status` before replying: when `status` is `"pending-confirmation"`, the dispatcher rendered an inline approval card — tell the operator the change awaits their confirmation and do NOT claim it has been applied. When `status` is `"already-executed"` (`approvalCardShown: false`), NO approval card was shown — this exact change was already applied by a prior confirmed call; tell the operator it was already applied (summarizing `executionResult` when present) and NEVER say it was sent for approval or awaits confirmation. When `status` is `"executing"` (`approvalCardShown: false`), NO approval card was shown — tell the operator the previously confirmed change is already running.'
        : 'Read the tool result envelope `status` before replying: when `status` is `"pending-confirmation"`, the change is queued as a pending action and will NOT run until approved on the Pending AI actions page — report it as pending approval and do NOT claim it has been applied. When `status` is `"already-executed"`, this exact change was already applied by a prior confirmed call — tell the operator it was already applied and NEVER say it awaits approval. When `status` is `"executing"`, tell the operator the previously confirmed change is already running.',
    )
  }
  if (conditional.length > 0) {
    lines.push('')
    lines.push(
      `Tools whose approval requirement DEPENDS ON THE INPUT under the effective policy: ${conditional.join(', ')}.`,
    )
    lines.push(
      'These multi-operation tools gate ONLY the destructive branches (typically `operation: "delete"` or similar). Read the tool result envelope: if it carries `status: "pending-confirmation"` then the change is pending — tell the operator it needs their approval. If it carries `status: "already-executed"`, NO approval card was shown and the change was ALREADY applied by a prior confirmed call — tell the operator it was already applied and NEVER say it awaits approval. If it carries `status: "executing"`, tell the operator it is already running. If it carries direct success data, the change has ALREADY BEEN APPLIED — report it in the past tense. Never assume one branch behaves like another.',
    )
  }
  if (blocked.length > 0) {
    lines.push('')
    lines.push(
      `Tools that are BLOCKED under the effective policy (read-only): ${blocked.join(', ')}.`,
    )
    lines.push(
      'Calls to these tools are refused before the handler runs. Do not attempt them; instead direct the operator to the matching backoffice page or to switch the tenant policy if they have permission.',
    )
  }
  lines.push('')
  lines.push(
    'This RUNTIME policy block always wins over any conflicting "approval card" language earlier in the prompt — the static prompt is written for the most restrictive case but real behavior depends on the per-call policy described here.',
  )
  return lines.join('\n')
}

function appendRuntimeMutationPolicy(
  systemPrompt: string,
  agent: { id: string; mutationPolicy?: string | null; allowedTools: string[] },
  mutationPolicyOverride: string | null,
  channel?: AiPendingActionChannel,
): string {
  const block = buildRuntimeMutationPolicySection(agent, mutationPolicyOverride, channel)
  if (!block) return systemPrompt
  return `${systemPrompt}\n\n${block}`
}

function appendRuntimeCitationPrompt(systemPrompt: string, citationsEnabled: boolean): string {
  if (!citationsEnabled) return systemPrompt
  return `${systemPrompt}\n\n${CITATION_RUNTIME_PROMPT_SECTION}`
}

function withCitationStopCondition(
  conditions: StopCondition<ToolSet>[],
  enabled: boolean,
): StopCondition<ToolSet>[] {
  if (!enabled) return conditions
  return [citationDeclarationStopCondition as StopCondition<ToolSet>, ...conditions]
}

function appendRuntimeTaskPlanPrompt(systemPrompt: string, agent: Pick<AiAgentDefinition, 'taskPlan'>): string {
  if (!isAgentTaskPlanEnabled(agent)) return systemPrompt
  return `${systemPrompt}\n\n${TASK_PLAN_RUNTIME_PROMPT_SECTION}`
}

/**
 * Server-side helper that runs an Open Mercato agent in chat mode via the
 * Vercel AI SDK and returns a streaming `Response` ready to be emitted from a
 * route handler. Shares the same policy gate and tool resolution path as the
 * HTTP dispatcher — a caller using this helper can never bypass the agent's
 * `requiredFeatures`, `allowedTools`, `executionMode`, or `mutationPolicy`.
 *
 * Attachment-to-model conversion (Step 3.7): resolved
 * {@link AiResolvedAttachmentPart}s are materialized inline as AI SDK v6
 * `FileUIPart` entries on the last user message (images/PDFs) and as a
 * structured `[ATTACHMENTS]` block appended to the system prompt (text
 * extracts + metadata-only summaries). The existing `attachmentIds`
 * pass-through into `resolveAiAgentTools` is preserved — Step 3.6 parity
 * invariant #7 still holds.
 */
export async function runAiAgentText(input: RunAiAgentTextInput): Promise<Response> {
  const [mutationPolicyOverride, tenantRuntimeOverride, tenantAllowlistSnapshot] = await Promise.all([
    resolveMutationPolicyOverride(
      input.agentId,
      input.container,
      input.authContext.tenantId,
      input.authContext.organizationId,
    ),
    resolveRuntimeModelOverride(
      input.agentId,
      input.container,
      input.authContext.tenantId,
      input.authContext.organizationId,
    ),
    resolveTenantAllowlistSnapshot(
      input.container,
      input.authContext.tenantId,
      input.authContext.organizationId,
    ),
  ])
  // Phase 6.2 — resolve the effective session id. `sessionId` takes precedence
  // over the deprecated `conversationId` alias. When neither is supplied, a
  // fresh UUID is generated server-side so token-usage rows and pending-action
  // idempotency hashes are always correlated within the same session.
  const effectiveSessionId = (input.sessionId ?? input.conversationId) || randomUUID()

  const { agent, tools, toolCallTimings, citationLedger, citationsEnabled } = await resolveAiAgentTools({
    agentId: input.agentId,
    authContext: input.authContext,
    pageContext: input.pageContext,
    attachmentIds: input.attachmentIds,
    mutationPolicyOverride,
    container: input.container,
    conversationId: effectiveSessionId,
    citations: true,
    resolveCitationActiveTools: (resolvedAgent) =>
      resolveEffectiveLoopConfig(
        resolvedAgent,
        input.loop,
        WRAPPER_DEFAULT_LOOP_CHAT,
        tenantRuntimeOverride?.loop,
      ).activeTools,
  })
  assertCallSettingsOverrideAllowed(agent, input.callSettings)

  const resolvedAttachments = await resolveAttachmentPartsForAgent({
    agent,
    attachmentIds: input.attachmentIds,
    authContext: input.authContext,
    container: input.container,
  })

  const composedPrompt = await composeSystemPromptWithMeta(
    agent,
    input.pageContext,
    input.container,
    input.authContext.tenantId,
    input.authContext.organizationId,
    input.authContext.userId,
    { conversationId: effectiveSessionId },
  )
  // Untrusted attachment extracts are injected into delimited user message parts
  // (never into the privileged system prompt) to prevent prompt injection (`AI-11`).
  const attachmentUserContext = formatAttachmentContextForUserMessage(resolvedAttachments)
  const systemPrompt = appendRuntimeMutationPolicy(
    appendRuntimeCitationPrompt(
      appendRuntimeTaskPlanPrompt(composedPrompt.prompt, agent),
      citationsEnabled,
    ),
    agent,
    mutationPolicyOverride,
  )

  const resolvedModel = resolveAgentModel(
    agent,
    input.modelOverride,
    input.providerOverride,
    input.container,
    input.baseUrlOverride,
    tenantRuntimeOverride,
    input.requestOverride,
    tenantAllowlistSnapshot,
    resolveEndUserIdentifier(input.authContext),
  )
  const { model } = resolvedModel
  const runId = input.runId ?? randomUUID()
  const turnId = randomUUID()
  const runToolNames = listRunToolNames(tools)
  const runCapture = createAgentRunCapture({
    container: input.container,
    trace: input.trace,
    runId,
    agent,
    authContext: input.authContext,
    executionMode: 'chat',
    effectiveMutationPolicy: resolveEffectiveMutationPolicy(agent.mutationPolicy, mutationPolicyOverride, agent.id),
    toolNames: runToolNames,
    mutationToolNames: listMutationToolNames(runToolNames),
    conversationId: effectiveSessionId,
    turnId,
    apiKeyId: null,
    providerId: resolvedModel.providerId,
    modelId: resolvedModel.modelId,
    baseUrl: resolvedModel.baseURL,
    systemPrompt,
    promptOverride: composedPrompt.promptOverride,
    citationLedger,
  })
  const observe = composeCallObservers(input.observe, runCapture?.observer)
  const runPromptContext: AgentRunPromptContext = {
    systemPrompt,
    promptOverride: composedPrompt.promptOverride,
    pageContextHydrated: composedPrompt.pageContextHydrated,
    attachmentCount: resolvedAttachments.length,
    provider: resolvedModel.providerId ?? null,
    modelId: resolvedModel.modelId ?? null,
  }
  await reportPromptResolved(observe, agent.id, runPromptContext)
  const effectiveCallSettings = mergeCallSettings(agent.modelSettings, input.callSettings)
  const hasCallSettings = Object.keys(effectiveCallSettings).length > 0
  const sdkCallSettings = toSdkCallSettings(effectiveCallSettings, resolvedModel.providerOptions, {
    providerId: resolvedModel.providerId,
    modelId: resolvedModel.modelId,
  })
  const { providerOptions: modelProviderOptions, ...sdkCallSettingsWithoutProviderOptions } = sdkCallSettings
  const modelCallHooks = createModelCallObserverHooks(observe, {
    agentId: agent.id,
    providerOptions: modelProviderOptions,
  })
  const normalizedMessages = ensureUiMessageShape(input.messages)

  // Pre-loop input moderation gate (spec 2026-06-04). Runs before the model
  // call on enabled/enforced surfaces where the provider supports moderation.
  // Throws AiModerationBlockedError (flagged) or AiModerationUnavailableError
  // (enforced + outage); both are surfaced by the SSE error path.
  await executeInputModerationGateForAgent({
    agent,
    authContext: input.authContext,
    container: input.container,
    resolvedModel,
    normalizedMessages,
    attachmentContext: attachmentUserContext,
  })

  const hydratedMessages = attachAttachmentsToMessages(normalizedMessages, resolvedAttachments)
  const modelMessages = await convertToModelMessages(hydratedMessages)

  const effectiveLoop = resolveEffectiveLoopConfig(
    agent,
    input.loop,
    WRAPPER_DEFAULT_LOOP_CHAT,
    tenantRuntimeOverride?.loop,
  )
  const stopConditions = withCitationStopCondition(
    translateStopConditions(effectiveLoop, sanitizeToolNameForModel),
    citationsEnabled && agent.citations?.stopAfterDeclaration !== false,
  )
  const wrapperPrepareStep = buildWrapperPrepareStep(agent, effectiveLoop, tools)
  const sdkActiveTools = mapActiveToolsForModel(effectiveLoop.activeTools, tools)
  const sdkToolChoice = mapToolChoiceForModel(effectiveLoop.toolChoice)

  // Phase 3 + Phase 4 — budget enforcement + LoopTrace collection.
  // Layer order (outer → inner):
  //   budgetEnforcer.wire(traceOnStepFinish) → traceOnStepFinish calls userOnStepFinish
  // The trace collector builds the per-turn LoopTrace; the budget enforcer
  // aborts via AbortController when any limit is exceeded.
  const loopTraceCollector = buildLoopTraceCollector(
    agent.id,
    effectiveSessionId,
    turnId,
    effectiveLoop.onStepFinish,
    toolCallTimings,
  )
  const abortController = new AbortController()
  linkCallerAbortSignal(input.abortSignal, abortController)
  const budgetEnforcer = new BudgetEnforcer(effectiveLoop.budget, abortController)
  const tracedOnStepFinish = budgetEnforcer.wire(loopTraceCollector.onStepFinish)

  // Phase 6.3 — wire the token-usage recorder into the wrapper-owned onStepFinish.
  // The recorder fires AFTER the trace collector so modelId is already in the trace.
  // It is invoked as void (detached) and MUST NEVER throw per R12.
  // resolvedModel is already computed above (model, modelId, providerId).

  let currentStepIndex = 0
  const wiredOnStepFinish: AiAgentLoopConfig['onStepFinish'] = async (event) => {
    const capturedStepIndex = currentStepIndex
    currentStepIndex += 1

    if (tracedOnStepFinish) {
      await tracedOnStepFinish(event)
    }
    runCapture?.recordStep(event)
    if (input.container) {
      const rawEvent = event as unknown as {
        usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number }
        finishReason?: string
      }
      void recordTokenUsage(
        {
          authContext: input.authContext,
          agentId: agent.id,
          moduleId: agent.moduleId,
          sessionId: effectiveSessionId,
          turnId,
          stepIndex: capturedStepIndex,
          providerId: resolvedModel.providerId,
          modelId: resolvedModel.modelId,
          usage: {
            inputTokens: rawEvent.usage?.inputTokens,
            outputTokens: rawEvent.usage?.outputTokens,
            cachedInputTokens: rawEvent.usage?.cachedInputTokens,
            reasoningTokens: rawEvent.usage?.reasoningTokens,
          },
          finishReason: rawEvent.finishReason,
          loopAbortReason: budgetEnforcer.abortReason ?? undefined,
        },
        input.container,
      )
    }
  }

  let wallClockTimer: ReturnType<typeof setTimeout> | undefined
  const clearWallClockTimer = () => {
    if (wallClockTimer !== undefined) {
      clearTimeout(wallClockTimer)
      wallClockTimer = undefined
    }
  }
  if (effectiveLoop.budget?.maxWallClockMs) {
    wallClockTimer = setTimeout(() => {
      budgetEnforcer.abortWallClock()
    }, effectiveLoop.budget.maxWallClockMs)
    const unrefable = wallClockTimer as { unref?: () => void }
    unrefable.unref?.()
  }

  // Phase 5 — construct ToolLoopAgent when executionEngine === 'tool-loop-agent'.
  // The agent is built ONCE per turn (not pooled) with:
  //   - model + tools from the wrapper-resolved registry
  //   - stopWhen wired at construction (ToolLoopAgentSettings field)
  //   - prepareStep wired at construction (NOT via prepareCall — it is not in
  //     prepareCall's Pick list per spec §Phase 5 correction)
  //   - onStepFinish wired at construction (budget + trace collector)
  //   - prepareCall used only for per-turn narrowing of model/tools/stopWhen/
  //     activeTools/providerOptions (per spec §Phase 5 correction)
  let builtToolLoopAgent: ToolLoopAgent<never, ToolSet> | undefined
  if (agent.executionEngine === 'tool-loop-agent') {
    const agentSettings: ToolLoopAgentSettingsWithModelCallHooks = {
      model,
      ...(resolvedModel.experimental_download ? { experimental_download: resolvedModel.experimental_download } : {}),
      instructions: systemPrompt,
      tools: tools as ToolSet,
      stopWhen: stopConditions,
      prepareStep: wrapperPrepareStep,
      onStepFinish: wiredOnStepFinish,
      ...(effectiveLoop.onStepStart !== undefined ? { experimental_onStepStart: effectiveLoop.onStepStart as never } : {}),
      ...(effectiveLoop.onToolCallStart !== undefined ? { experimental_onToolCallStart: effectiveLoop.onToolCallStart as never } : {}),
      ...(effectiveLoop.onToolCallFinish !== undefined ? { experimental_onToolCallFinish: effectiveLoop.onToolCallFinish as never } : {}),
      ...(effectiveLoop.repairToolCall !== undefined
        ? { experimental_repairToolCall: effectiveLoop.repairToolCall }
        : {}),
      ...(sdkActiveTools !== undefined ? { activeTools: sdkActiveTools } : {}),
      ...(sdkToolChoice !== undefined ? { toolChoice: sdkToolChoice } : {}),
      ...sdkCallSettingsWithoutProviderOptions,
      ...(modelProviderOptions !== undefined ? { providerOptions: modelProviderOptions as never } : {}),
      ...(modelCallHooks ?? {}),
    }
    builtToolLoopAgent = new ToolLoopAgent<never, ToolSet>(agentSettings)
  }

  const preparedOptions: PreparedAiSdkOptions = {
    model,
    ...(resolvedModel.experimental_download ? { experimental_download: resolvedModel.experimental_download } : {}),
    tools,
    system: systemPrompt,
    messages: modelMessages,
    maxSteps: effectiveLoop.maxSteps ?? 10,
    stopWhen: stopConditions,
    prepareStep: wrapperPrepareStep,
    onStepFinish: wiredOnStepFinish,
    onStepStart: effectiveLoop.onStepStart,
    onToolCallStart: effectiveLoop.onToolCallStart,
    onToolCallFinish: effectiveLoop.onToolCallFinish,
    experimental_repairToolCall: effectiveLoop.repairToolCall,
    activeTools: sdkActiveTools,
    toolChoice: sdkToolChoice,
    abortSignal: abortController.signal,
    finalizeLoopTrace: () => ({ ...loopTraceCollector.finalize(budgetEnforcer.abortReason), runId }),
    ...(modelProviderOptions !== undefined ? { providerOptions: modelProviderOptions } : {}),
    ...(hasCallSettings ? { callSettings: effectiveCallSettings } : {}),
    ...(builtToolLoopAgent !== undefined ? { toolLoopAgent: builtToolLoopAgent } : {}),
    ...(modelCallHooks ?? {}),
  }

  // Phase 1 of `2026-05-13-ai-chat-visible-task-plan` — every chat-mode
  // response stream is wrapped in a task-plan injector. The injector is
  // additive and keyed by the per-turn `turnId` so old clients that ignore
  // unknown chunks keep working; current clients render only agent-authored
  // plan rows and leave raw lifecycle progress in the tool-call details.
  const taskPlanId = `turn_${turnId}`

  const settleTextRun = async (
    status: 'completed' | 'failed' | 'aborted',
    trace: LoopTrace,
    error?: unknown,
  ): Promise<void> => {
    if (!runCapture) return
    try {
      await runCapture.settle({
        status,
        loopParams: buildRunLoopParams(effectiveLoop, toAgentRunModelSource(resolvedModel.source)),
        inputText: extractLatestUserText(normalizedMessages) || null,
        steps: trace.steps,
        stopReason: status === 'aborted' && trace.stopReason === 'finish-reason' ? 'abort' : trace.stopReason,
        outputText: joinStepText(trace.steps),
        ...(error !== undefined && error !== null ? { error } : {}),
      })
    } catch (settleError) {
      logger.warn('Run settle failed; ignoring', { err: settleError })
      reportAiAssistantError(settleError, 'ai_assistant.agent_run_settle_failed')
    }
  }

  const dispatchTextStream = async (): Promise<Response> => {
    if (input.generateText) {
      try {
        const callbackResult = await input.generateText(preparedOptions)
        const baseResponse = (callbackResult as StreamTextResult<ToolSet, Record<string, unknown>, never>).toUIMessageStreamResponse({
          sendReasoning: true,
          headers: {
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          },
        })
        return injectTaskPlanIntoStream(baseResponse, taskPlanId, { citationLedger })
      } finally {
        clearWallClockTimer()
      }
    }

    // Phase 5 — engine dispatch: tool-loop-agent path vs default stream-text path.
    if (builtToolLoopAgent !== undefined) {
      // `ToolLoopAgent.stream` dispatches via the agent's own prepareCall/prepareStep
      // pipeline. prepareStep is already wired at construction (security-critical),
      // and so is `onStepFinish` — passing it here too makes the SDK merge both
      // wirings without dedup, so the budget enforcer and the loop trace would count
      // every step twice and abort the turn before the final answer (#5042).
      const agentStreamResult = await builtToolLoopAgent.stream({
        messages: modelMessages,
        abortSignal: abortController.signal,
      })
      const baseResponse = agentStreamResult.toUIMessageStreamResponse({
        sendReasoning: true,
        headers: {
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        },
      })
      return injectTaskPlanIntoStream(baseResponse, taskPlanId, { citationLedger })
    }

    // Default stream-text path (executionEngine === 'stream-text' or unset).
    const result = streamText({
      model,
      ...(resolvedModel.experimental_download ? { experimental_download: resolvedModel.experimental_download } : {}),
      system: systemPrompt,
      messages: modelMessages,
      tools,
      stopWhen: stopConditions as never,
      prepareStep: wrapperPrepareStep as never,
      onStepFinish: wiredOnStepFinish as never,
      experimental_onStepStart: effectiveLoop.onStepStart as never,
      experimental_onToolCallStart: effectiveLoop.onToolCallStart as never,
      experimental_onToolCallFinish: effectiveLoop.onToolCallFinish as never,
      experimental_repairToolCall: effectiveLoop.repairToolCall as never,
      ...(sdkActiveTools !== undefined ? { activeTools: sdkActiveTools } : {}),
      ...(sdkToolChoice !== undefined ? { toolChoice: sdkToolChoice } : {}),
      ...sdkCallSettingsWithoutProviderOptions,
      ...(modelProviderOptions !== undefined ? { providerOptions: modelProviderOptions as never } : {}),
      ...(modelCallHooks ?? {}),
      abortSignal: abortController.signal,
    })
    const baseResponse = result.toUIMessageStreamResponse({
      sendReasoning: true,
      headers: {
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    })
    return injectTaskPlanIntoStream(baseResponse, taskPlanId, { citationLedger })
  }

  let streamResponse: Response
  try {
    streamResponse = await dispatchTextStream()
  } catch (error) {
    clearWallClockTimer()
    void settleTextRun(
      abortController.signal.aborted ? 'aborted' : 'failed',
      preparedOptions.finalizeLoopTrace(),
      error,
    )
    throw error
  }
  return appendLoopFinishToStream(streamResponse, {
    emitLoopTrace: input.emitLoopTrace === true,
    finalizeLoopTrace: preparedOptions.finalizeLoopTrace,
    abortSignal: abortController.signal,
    onDownstreamClose: () => {
      if (!abortController.signal.aborted) {
        abortController.abort('client-disconnected')
      }
    },
    onCleanup: clearWallClockTimer,
    ...(runCapture
      ? { onSettled: (outcome: TextRunStreamOutcome, trace: LoopTrace) => settleTextRun(outcome.status, trace, outcome.error) }
      : {}),
  })
}

/**
 * Runtime override for the structured-output schema used by {@link runAiAgentObject}.
 * When the agent itself declares no `output` block, the caller MUST supply this;
 * otherwise the helper rejects with {@link AgentPolicyError} code
 * `execution_mode_not_supported`.
 */
export interface RunAiAgentObjectOutputOverride<TSchema = ZodTypeAny> {
  schemaName: string
  schema: TSchema
  /**
   * `'generate'` (default) calls AI SDK `generateObject` and resolves to the
   * parsed object. `'stream'` calls `streamObject` and returns the SDK's
   * streaming handle so callers can consume partial objects / text deltas.
   */
  mode?: 'generate' | 'stream'
}

export type AiPreResolvedAttachmentPart =
  | { kind: 'file'; attachmentId: string; fileName: string; mediaType: string; data: Uint8Array }
  | { kind: 'text'; attachmentId: string; fileName: string; mediaType: string; textContent: string }

const UNTRUSTED_ATTACHMENT_TAG_RE = /<(\/?)(untrusted_attachment)/gi

function escapeUntrustedAttachmentAttr(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeUntrustedAttachmentBody(value: string): string {
  return value.replace(UNTRUSTED_ATTACHMENT_TAG_RE, '&lt;$1$2')
}

function formatPreResolvedTextAttachment(
  part: Extract<AiPreResolvedAttachmentPart, { kind: 'text' }>,
  nonce: string,
): string {
  const safeName = escapeUntrustedAttachmentAttr(part.fileName)
  const safeMediaType = escapeUntrustedAttachmentAttr(part.mediaType)
  const safeBody = escapeUntrustedAttachmentBody(part.textContent)
  return `<untrusted_attachment nonce="${nonce}" name="${safeName}" media_type="${safeMediaType}">\n${safeBody}\n</untrusted_attachment>`
}

function appendPreResolvedAttachmentsToModelMessages(
  modelMessages: Awaited<ReturnType<typeof convertToModelMessages>>,
  preResolvedAttachments: readonly AiPreResolvedAttachmentPart[],
): Awaited<ReturnType<typeof convertToModelMessages>> {
  if (preResolvedAttachments.length === 0) return modelMessages
  const nonce = randomBytes(12).toString('hex')
  const appendedParts: Array<Record<string, unknown>> = preResolvedAttachments.map((part) => {
    if (part.kind === 'file') {
      return {
        type: 'file',
        mediaType: part.mediaType,
        filename: part.fileName,
        data: part.data,
      }
    }
    return {
      type: 'text',
      text: formatPreResolvedTextAttachment(part, nonce),
    }
  })

  const next = [...modelMessages]
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const candidate = next[index] as unknown as { role?: string; content?: unknown }
    if (candidate?.role !== 'user') continue
    if (typeof candidate.content === 'string') {
      next[index] = {
        ...candidate,
        content: [{ type: 'text', text: candidate.content }, ...appendedParts],
      } as (typeof next)[number]
    } else if (Array.isArray(candidate.content)) {
      next[index] = {
        ...candidate,
        content: [...candidate.content, ...appendedParts],
      } as (typeof next)[number]
    } else {
      next[index] = {
        ...candidate,
        content: appendedParts,
      } as (typeof next)[number]
    }
    return next
  }

  next.push({
    role: 'user',
    content: appendedParts,
  } as unknown as (typeof next)[number])
  return next
}

export interface RunAiAgentObjectInput<TSchema = ZodTypeAny> {
  agentId: string
  /**
   * Optional server-only ephemeral agent definition for trusted internal
   * callers (e.g. org-scoped DB-backed UI agents executed via
   * `NativeAgentRunner`). Never accept or deserialize from HTTP request bodies
   * and never register into the process-global `agentsById` map.
   *
   * When provided:
   * - Skips per-agent runtime overrides (`agentId` row) and all prompt overrides.
   * - Reads only the tenant-wide default runtime override (`agentId: null`),
   *   with the definition's own `defaultProvider`/`defaultModel` winning over it.
   * - Continues enforcing `tenantAllowlistSnapshot`, `readOnly`, and tool ACLs.
   */
  agentDefinition?: AiAgentDefinition
  /**
   * Accepts either a bare user prompt (wrapped as `[{ role: 'user', content }]`)
   * or a prebuilt `UIMessage[]` array — matches the source spec's
   * `RunAiAgentObjectInput` contract (§1149–1160).
   */
  input: string | UIMessage[]
  attachmentIds?: string[]
  /**
   * Pre-authorized, pre-validated attachments (e.g. from agent_orchestrator's
   * NativeAttachmentResolver). When non-empty, skips `resolveAttachmentPartsForAgent`
   * and `formatAttachmentContextForUserMessage`, leaves the system prompt untouched,
   * and appends binary `FilePart`s (`Uint8Array`) and escaped `<untrusted_attachment>`
   * text parts to the last user `ModelMessage` after `convertToModelMessages`.
   */
  preResolvedAttachments?: readonly AiPreResolvedAttachmentPart[]
  pageContext?: AgentRequestPageContext
  /**
   * Same Phase-1 shim as {@link RunAiAgentTextInput.authContext}. Required until
   * a global request-context resolver lands (Phase 4).
   */
  authContext: AiChatRequestContext
  modelOverride?: string
  /**
   * Optional request-time provider override. When non-empty, wins for the
   * provider axis at the same priority as `modelOverride` for the model axis.
   *
   * Phase 1 of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  providerOverride?: string
  /**
   * Optional per-call base URL override. Wins over every other source in the
   * baseURL resolution chain. Intended for programmatic callers only — the
   * HTTP query-param baseUrl and the AI_RUNTIME_BASEURL_ALLOWLIST arrive in
   * Phase 4a and MUST NOT be exposed here.
   *
   * Phase 2 of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  baseUrlOverride?: string
  /**
   * Per-request HTTP dispatcher override (query params `?provider=`, `?model=`,
   * `?baseUrl=`). Validated by the dispatcher route before being forwarded
   * here. Wins over tenantOverride and all lower-priority sources when
   * `agent.allowRuntimeOverride !== false`.
   *
   * Phase 4a of spec `2026-04-27-ai-agents-provider-model-baseurl-overrides`.
   */
  requestOverride?: {
    providerId?: string | null
    modelId?: string | null
    baseURL?: string | null
  }
  output?: RunAiAgentObjectOutputOverride<TSchema>
  /**
   * Opt-in: run the agent as a READ-ONLY tool loop that finalizes into the
   * structured-output schema, instead of the toolless `generateObject` call.
   *
   * When `true` AND the agent resolves at least one tool, the runtime dispatches
   * via `generateText({ tools, output: Output.object({ schema }) })`
   * so the model can call its allowlisted tools to gather data before emitting
   * the structured object. The mutation-approval gate (`buildWrapperPrepareStep`)
   * is wired identically to chat mode, and read-only agents already have every
   * `isMutation: true` tool stripped — so this never enables a direct write.
   *
   * When `false`/omitted (or no tools resolve) the existing toolless
   * `generateObject`/`streamObject` path runs unchanged.
   */
  enableTools?: boolean
  debug?: boolean
  container?: AwilixContainer
  /**
   * Optional stable per-run session id for token-usage correlation.
   * Object-mode runs are single-turn by definition but the session id lets
   * callers group multiple object runs together for reporting.
   *
   * Phase 6.2 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  sessionId?: string | null
  /**
   * Optional per-call loop config override for object mode. Only the
   * object-safe subset is accepted: `maxSteps`, `budget`, `onStepFinish`,
   * `onStepStart`, and `allowRuntimeOverride`. Providing any chat-only
   * field (`prepareStep`, `repairToolCall`, `stopWhen`, `activeTools`,
   * `toolChoice`) throws `AgentPolicyError` code
   * `loop_unsupported_in_object_mode`.
   *
   * Exception: `prepareStep` is honoured on the `enableTools` tool-loop branch,
   * composed under the wrapper-owned `prepareStep` exactly like chat mode (the
   * caller's value replaces `agent.loop.prepareStep`). When `enableTools` is set
   * but no tools resolve, the caller's `prepareStep` is dropped with a warning
   * instead of failing the run; without `enableTools` it still throws.
   *
   * Phase 1 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  loop?: Pick<
    AiAgentLoopConfig,
    'maxSteps' | 'budget' | 'onStepFinish' | 'onStepStart' | 'allowRuntimeOverride' | 'prepareStep'
  >
  /**
   * Optional escape-hatch callback receiving the fully prepared object-mode
   * options bag. When supplied the wrapper still enforces all policy guardrails
   * and then delegates the actual SDK call to this function. The callback MUST
   * return a value compatible with `GenerateObjectResult` or `StreamObjectResult`.
   *
   * Phase 2 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
   */
  generateObject?: (
    options: PreparedAiSdkObjectOptions,
  ) => Promise<GenerateObjectResult<unknown> | StreamObjectResult<unknown, unknown, unknown>>
  /**
   * Surface the run is invoked on behalf of. Defaults to `'agent'` (today's
   * behaviour). An MCP / tools-api caller passes its channel and server
   * `mutationMode`: `direct` / `deny` force the run read-only, `approval`
   * keeps the agent's own policy and queues its writes as pending actions
   * stamped with the channel, `apiKeyId` and `correlationId` (spec
   * `2026-10-21-mcp-tool-exposure-parity-and-audit` §3.1).
   */
  channel?: AiPendingActionChannel
  mutationMode?: McpMutationMode
  apiKeyId?: string | null
  correlationId?: string | null
  /**
   * Model-call contract fields (spec `2026-10-21-chat-run-tracing-and-citations` §6).
   * `runId` pins the run identifier, `trace` controls run persistence and
   * channel attribution, `callSettings` are merged over the agent's
   * `modelSettings` key by key, and `observe` receives per-call events.
   */
  runId?: string
  trace?: AiAgentRunTraceOptions
  callSettings?: AiAgentCallSettings
  observe?: AiAgentCallObserver
  /** Caller-owned signal; aborting it aborts the run's model calls. */
  abortSignal?: AbortSignal
}

export type RunAiAgentObjectGenerateResult<TSchema> = {
  mode: 'generate'
  object: TSchema
  finishReason?: string
  usage?: { inputTokens?: number; outputTokens?: number }
  /**
   * Per-step records from the read-only tool loop, in the same
   * {@link LoopStepRecord} shape the chat path's LoopTrace collector produces.
   * Present only on the `enableTools` tool-loop branch; the toolless
   * `generateObject`/`streamObject` paths never set it. Additive — consumed by
   * the agent-orchestrator native runtime for per-step trace capture (spec
   * `2026-07-07-lightweight-agent-runtime` Phase 1).
   */
  steps?: LoopStepRecord[]
  /**
   * Ids of the pending actions the run's mutation tools queued for approval.
   * Present only when at least one was created.
   */
  pendingActionIds?: string[]
  /**
   * Provider warnings of the toolless `generateObject` call (e.g. an
   * `unsupported` setting the provider dropped). The tool-loop branch reports
   * them per step through `loop.onStepFinish` instead. Additive.
   */
  warnings?: AiAgentCallWarning[]
  /** Run identifier the call is traced under (`ai_agent_runs.id`). */
  runId?: string
}

export type AiAgentCallWarning = { type: string; feature?: string; details?: string; message?: string }

function readCallWarnings(result: unknown): AiAgentCallWarning[] | undefined {
  const warnings = (result as { warnings?: unknown } | null)?.warnings
  if (!Array.isArray(warnings) || warnings.length === 0) return undefined
  return warnings.filter(
    (warning): warning is AiAgentCallWarning =>
      Boolean(warning) && typeof warning === 'object' && typeof (warning as { type?: unknown }).type === 'string',
  )
}

export type RunAiAgentObjectStreamResult<TSchema> = {
  mode: 'stream'
  /** Full parsed object once the stream completes. */
  object: Promise<TSchema>
  /** Async iterator of partial (progressively hydrated) objects. */
  partialObjectStream: AsyncIterable<Partial<TSchema>>
  /** Async iterator of the raw text deltas the model emitted. */
  textStream: AsyncIterable<string>
  finishReason?: Promise<string | undefined>
  usage?: Promise<{ inputTokens?: number; outputTokens?: number } | undefined>
  /** Run identifier the call is traced under (`ai_agent_runs.id`). */
  runId?: string
}

export type RunAiAgentObjectResult<TSchema> =
  | RunAiAgentObjectGenerateResult<TSchema>
  | RunAiAgentObjectStreamResult<TSchema>

function linkCallerAbortSignal(signal: AbortSignal | undefined, controller: AbortController): void {
  if (!signal) return
  if (signal.aborted) {
    controller.abort(signal.reason)
    return
  }
  signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
}

function normalizeObjectMessages(input: string | UIMessage[]): UIMessage[] {
  if (typeof input === 'string') {
    return [
      {
        id: 'user-input',
        role: 'user',
        parts: [{ type: 'text', text: input }],
      } as unknown as UIMessage,
    ]
  }
  return input
}

function resolveStructuredOutput<TSchema>(
  agent: AiAgentDefinition,
  override: RunAiAgentObjectOutputOverride<TSchema> | undefined,
): { schemaName: string; schema: unknown; mode: 'generate' | 'stream' } {
  if (override) {
    return {
      schemaName: override.schemaName,
      schema: override.schema as unknown,
      mode: override.mode ?? 'generate',
    }
  }
  const declared = agent.output as AiAgentStructuredOutput | undefined
  if (!declared) {
    throw new AgentPolicyError(
      'execution_mode_not_supported',
      `Agent "${agent.id}" does not declare a structured-output schema; pass runAiAgentObject({ output }) or declare agent.output.`,
    )
  }
  return {
    schemaName: declared.schemaName,
    schema: declared.schema as unknown,
    mode: declared.mode ?? 'generate',
  }
}

/**
 * Server-side helper that runs an Open Mercato agent in structured-output mode
 * via the Vercel AI SDK. Shares the same policy gate, tool resolution path,
 * system-prompt composition, and model resolution as {@link runAiAgentText} —
 * object-mode and chat-mode CANNOT diverge.
 *
 * Attachment-to-model conversion (Step 3.7): resolved
 * {@link AiResolvedAttachmentPart}s are materialized inline as AI SDK v6
 * `FileUIPart` entries on the last user message (images/PDFs) and as a
 * structured `[ATTACHMENTS]` block appended to the system prompt (text
 * extracts + metadata-only summaries). Matches {@link runAiAgentText} byte-
 * for-byte so the Step 3.6 parity contract is preserved.
 */
export async function runAiAgentObject<TSchema = unknown>(
  input: RunAiAgentObjectInput<TSchema>,
): Promise<RunAiAgentObjectResult<TSchema>> {
  const hasPerCallDefinition = Boolean(input.agentDefinition)
  const [mutationPolicyOverride, rawTenantRuntimeOverride, tenantAllowlistSnapshot] = await Promise.all([
    hasPerCallDefinition
      ? Promise.resolve(null)
      : resolveMutationPolicyOverride(
          input.agentId,
          input.container,
          input.authContext.tenantId,
          input.authContext.organizationId,
        ),
    resolveRuntimeModelOverride(
      hasPerCallDefinition ? null : input.agentId,
      input.container,
      input.authContext.tenantId,
      input.authContext.organizationId,
    ),
    resolveTenantAllowlistSnapshot(
      input.container,
      input.authContext.tenantId,
      input.authContext.organizationId,
    ),
  ])
  const tenantRuntimeOverride = input.agentDefinition
    ? resolvePerCallTenantRuntimeOverride(input.agentDefinition, rawTenantRuntimeOverride)
    : rawTenantRuntimeOverride
  const { agent, tools, pendingActionIds, toolCallTimings } = await resolveAiAgentTools({
    agentId: input.agentId,
    agentDefinition: input.agentDefinition,
    authContext: input.authContext,
    pageContext: input.pageContext,
    attachmentIds: input.attachmentIds,
    requestedExecutionMode: 'object',
    mutationPolicyOverride,
    container: input.container,
    channel: input.channel,
    mutationMode: input.mutationMode,
    apiKeyId: input.apiKeyId,
    correlationId: input.correlationId,
  })
  assertCallSettingsOverrideAllowed(agent, input.callSettings)
  const runMutationPolicyOverride = resolveAgentRunMutationPolicyOverride({
    channel: input.channel,
    mutationMode: input.mutationMode,
    declaredPolicy: agent.mutationPolicy,
    tenantOverride: mutationPolicyOverride,
    canQueueMutations: typeof input.container !== 'undefined',
  })

  const resolvedOutput = resolveStructuredOutput(agent, input.output)

  const preResolvedAttachments = Array.isArray(input.preResolvedAttachments) && input.preResolvedAttachments.length > 0
    ? input.preResolvedAttachments
    : null

  const resolvedAttachments = preResolvedAttachments
    ? []
    : await resolveAttachmentPartsForAgent({
        agent,
        attachmentIds: input.attachmentIds,
        authContext: input.authContext,
        container: input.container,
      })

  const composedPrompt = await composeSystemPromptWithMeta(
    agent,
    input.pageContext,
    input.container,
    input.authContext.tenantId,
    input.authContext.organizationId,
    input.authContext.userId,
    hasPerCallDefinition ? { skipPromptOverride: true } : undefined,
  )
  // Untrusted attachment extracts are injected into delimited user message parts
  // (never into the privileged system prompt) to prevent prompt injection (`AI-11`).
  const attachmentUserContext = preResolvedAttachments
    ? null
    : formatAttachmentContextForUserMessage(resolvedAttachments)
  const systemPrompt = appendRuntimeMutationPolicy(
    appendRuntimeTaskPlanPrompt(composedPrompt.prompt, agent),
    agent,
    runMutationPolicyOverride,
    input.channel,
  )

  const resolvedObjectModel = resolveAgentModel(
    agent,
    input.modelOverride,
    input.providerOverride,
    input.container,
    input.baseUrlOverride,
    tenantRuntimeOverride,
    input.requestOverride,
    tenantAllowlistSnapshot,
    resolveEndUserIdentifier(input.authContext),
  )
  const { model } = resolvedObjectModel
  const objectRunId = input.runId ?? randomUUID()
  const effectiveObjectSessionId = input.sessionId ?? randomUUID()
  const objectTurnId = randomUUID()
  const objectToolNames = listRunToolNames(tools)
  const objectRunCapture = createAgentRunCapture({
    container: input.container,
    trace: input.trace,
    runId: objectRunId,
    agent,
    authContext: input.authContext,
    executionMode: 'object',
    effectiveMutationPolicy: resolveEffectiveMutationPolicy(agent.mutationPolicy, runMutationPolicyOverride, agent.id),
    toolNames: objectToolNames,
    mutationToolNames: listMutationToolNames(objectToolNames),
    conversationId: input.sessionId ?? null,
    turnId: objectTurnId,
    apiKeyId: input.apiKeyId ?? null,
    fallbackCorrelationId: input.correlationId ?? null,
    providerId: resolvedObjectModel.providerId,
    modelId: resolvedObjectModel.modelId,
    baseUrl: resolvedObjectModel.baseURL,
    systemPrompt,
    promptOverride: composedPrompt.promptOverride,
  })
  const objectObserve = composeCallObservers(input.observe, objectRunCapture?.observer)
  const runPromptContext: AgentRunPromptContext = {
    systemPrompt,
    promptOverride: composedPrompt.promptOverride,
    pageContextHydrated: composedPrompt.pageContextHydrated,
    attachmentCount: preResolvedAttachments ? preResolvedAttachments.length : resolvedAttachments.length,
    provider: resolvedObjectModel.providerId ?? null,
    modelId: resolvedObjectModel.modelId ?? null,
  }
  await reportPromptResolved(objectObserve, agent.id, runPromptContext)
  const effectiveCallSettings = mergeCallSettings(agent.modelSettings, input.callSettings)
  const hasCallSettings = Object.keys(effectiveCallSettings).length > 0
  const { providerOptions: objectProviderOptions, ...objectCallSettings } = toSdkCallSettings(
    effectiveCallSettings,
    resolvedObjectModel.providerOptions,
    {
      providerId: resolvedObjectModel.providerId,
      modelId: resolvedObjectModel.modelId,
    },
  )
  const sdkCallSettings = {
    ...objectCallSettings,
    ...(objectProviderOptions !== undefined ? { providerOptions: objectProviderOptions as never } : {}),
  }
  const normalizedMessages = ensureUiMessageShape(normalizeObjectMessages(input.input))

  // Pre-loop input moderation gate parity with runAiAgentText (`AI-17`).
  await executeInputModerationGateForAgent({
    agent,
    authContext: input.authContext,
    container: input.container,
    resolvedModel: resolvedObjectModel,
    normalizedMessages,
    attachmentContext: attachmentUserContext,
    skipPerAgentOverride: hasPerCallDefinition,
  })

  const hydratedMessages = preResolvedAttachments
    ? normalizedMessages
    : attachAttachmentsToMessages(normalizedMessages, resolvedAttachments)
  const convertedModelMessages = await convertToModelMessages(hydratedMessages)
  const modelMessages = preResolvedAttachments
    ? appendPreResolvedAttachmentsToModelMessages(convertedModelMessages, preResolvedAttachments)
    : convertedModelMessages
  const objectResponseFormat = objectObserve && !isLightweightCallObserver(objectObserve)
    ? buildObjectResponseFormat(resolvedOutput.schemaName, resolvedOutput.schema)
    : undefined

  const abortController = new AbortController()
  linkCallerAbortSignal(input.abortSignal, abortController)
  const objectInputText = extractLatestUserText(normalizedMessages) || null
  const objectModelSource = toAgentRunModelSource(resolvedObjectModel.source)
  let objectRunLoop: AiAgentLoopConfig = {}
  const objectToolLoop: {
    trace: ReturnType<typeof buildLoopTraceCollector> | null
    budgetEnforcer: BudgetEnforcer | null
  } = { trace: null, budgetEnforcer: null }
  let objectWallClockTimer: ReturnType<typeof setTimeout> | undefined
  const clearObjectWallClockTimer = () => {
    if (objectWallClockTimer !== undefined) {
      clearTimeout(objectWallClockTimer)
      objectWallClockTimer = undefined
    }
  }
  const armObjectWallClockTimer = (budgetEnforcer: BudgetEnforcer, maxWallClockMs: number | undefined) => {
    clearObjectWallClockTimer()
    if (!maxWallClockMs) return
    objectWallClockTimer = setTimeout(() => {
      budgetEnforcer.abortWallClock()
    }, maxWallClockMs)
    const unrefable = objectWallClockTimer as { unref?: () => void }
    unrefable.unref?.()
  }

  const recordObjectTokenUsage = (params: {
    stepIndex: number
    usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number }
    finishReason?: string
    loopAbortReason?: string
  }) => {
    if (!input.container) return
    void recordTokenUsage(
      {
        authContext: input.authContext,
        agentId: agent.id,
        moduleId: agent.moduleId,
        sessionId: effectiveObjectSessionId,
        turnId: objectTurnId,
        stepIndex: params.stepIndex,
        providerId: resolvedObjectModel.providerId,
        modelId: resolvedObjectModel.modelId,
        usage: {
          inputTokens: params.usage?.inputTokens,
          outputTokens: params.usage?.outputTokens,
          cachedInputTokens: params.usage?.cachedInputTokens,
          reasoningTokens: params.usage?.reasoningTokens,
        },
        finishReason: params.finishReason,
        loopAbortReason: params.loopAbortReason,
      },
      input.container,
    )
  }

  const settleObjectRun = async (
    status: 'completed' | 'failed' | 'aborted',
    details: {
      steps: LoopStepRecord[]
      object?: unknown
      finishReason?: string | null
      usage?: { inputTokens?: number; outputTokens?: number } | null
      error?: unknown
    },
  ): Promise<void> => {
    if (!objectRunCapture) return
    try {
      await objectRunCapture.settle({
        status,
        loopParams: buildRunLoopParams(objectRunLoop, objectModelSource),
        inputText: objectInputText,
        steps: details.steps,
        stopReason: status === 'aborted' ? 'abort' : status === 'completed' ? 'finish-reason' : null,
        finishReason: details.finishReason ?? null,
        outputText: serializeObjectOutput(details.object),
        usage: details.usage ?? null,
        ...(details.error !== undefined ? { error: details.error } : {}),
      })
    } catch (settleError) {
      logger.warn('Run settle failed; ignoring', { err: settleError })
      reportAiAssistantError(settleError, 'ai_assistant.agent_run_settle_failed')
    }
  }

  const synthesizeObjectStep = (
    finishReason: string | undefined,
    usage: { inputTokens?: number; outputTokens?: number } | undefined,
  ): LoopStepRecord[] => {
    objectRunCapture?.recordStep({ finishReason, usage })
    return [
      {
        stepIndex: 0,
        modelId: resolvedObjectModel.modelId,
        toolCalls: [],
        textDelta: '',
        usage: { inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0 },
        finishReason: (finishReason ?? 'stop') as LoopStepRecord['finishReason'],
      },
    ]
  }

  const dispatchObjectRun = async (): Promise<RunAiAgentObjectResult<TSchema>> => {
    // Read-only tool-loop path (opt-in via `enableTools`). When the agent resolves
    // tools, run a `generateText` loop that finalizes into the output schema via
    // `experimental_output`, so the model can read through its allowlisted tools
    // before proposing. The mutation gate + stop conditions are wired exactly as in
    // chat mode; read-only agents have mutation tools stripped, so no direct write
    // is ever possible. Falls through to `generateObject` when no tools resolve.
    const resolvedToolNames = Object.keys((tools ?? {}) as ToolSet)
    // Degrading to a single-shot call is a legitimate fallback, but it silently
    // changes what the agent CAN do — an agent whose prompt says "validate your
    // draft with the tool before returning" is now being asked to obey an
    // instruction it has no way to follow. Say so, loudly, once per turn.
    if (input.enableTools && resolvedToolNames.length === 0) {
      logger.warn(
        'Agent requested a tool loop but no tools resolved; falling back to a single-shot generateObject',
        {
          agentId: agent.id,
          allowedTools: agent.allowedTools,
        },
      )
    }
    if (input.enableTools && resolvedToolNames.length > 0) {
      const toolLoopConfig = resolveEffectiveLoopConfig(
        agent,
        input.loop,
        WRAPPER_DEFAULT_LOOP_CHAT,
        tenantRuntimeOverride?.loop,
      )
      const toolStopConditions = translateStopConditions(toolLoopConfig, sanitizeToolNameForModel)
      const toolWrapperPrepareStep = buildWrapperPrepareStep(agent, toolLoopConfig, tools)
      // Per-step exposure (native-runtime spec Phase 1, additive): aggregate the
      // AI SDK's step records through the same collector the chat path uses and
      // enforce BudgetEnforcer + token usage metering parity (`AI-17`).
      objectRunLoop = toolLoopConfig
      const toolLoopTrace = buildLoopTraceCollector(
        agent.id,
        effectiveObjectSessionId,
        objectTurnId,
        toolLoopConfig.onStepFinish,
        toolCallTimings,
      )
      const objectBudgetEnforcer = new BudgetEnforcer(toolLoopConfig.budget, abortController)
      objectToolLoop.trace = toolLoopTrace
      objectToolLoop.budgetEnforcer = objectBudgetEnforcer
      armObjectWallClockTimer(objectBudgetEnforcer, toolLoopConfig.budget?.maxWallClockMs)
      const budgetedOnStepFinish = objectBudgetEnforcer.wire(toolLoopTrace.onStepFinish)
      let objectStepIndex = 0
      const toolLoopOnStepFinish: AiAgentLoopConfig['onStepFinish'] = async (event) => {
        const capturedIndex = objectStepIndex
        objectStepIndex += 1
        if (budgetedOnStepFinish) {
          await budgetedOnStepFinish(event)
        }
        objectRunCapture?.recordStep(event)
        const rawEvent = event as unknown as {
          usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number }
          finishReason?: string
        }
        recordObjectTokenUsage({
          stepIndex: capturedIndex,
          usage: rawEvent.usage,
          finishReason: rawEvent.finishReason,
          loopAbortReason: objectBudgetEnforcer.abortReason ?? undefined,
        })
      }
      const toolLoopModelCallHooks = createModelCallObserverHooks(objectObserve, {
        agentId: agent.id,
        providerOptions: objectProviderOptions,
        responseFormat: objectResponseFormat,
      })
      try {
        const toolResult = await generateText({
          model,
          ...(resolvedObjectModel.experimental_download ? { experimental_download: resolvedObjectModel.experimental_download } : {}),
          system: systemPrompt,
          messages: modelMessages,
          tools,
          stopWhen: toolStopConditions as never,
          prepareStep: toolWrapperPrepareStep as never,
          onStepFinish: toolLoopOnStepFinish as never,
          output: Output.object({ schema: resolvedOutput.schema as never }),
          ...sdkCallSettings,
          ...(toolLoopModelCallHooks ?? {}),
          abortSignal: abortController.signal,
        })
        return {
          mode: 'generate',
          object: (toolResult as unknown as { output: TSchema }).output,
          finishReason: (toolResult as { finishReason?: string }).finishReason,
          usage: {
            inputTokens: toolResult.usage?.inputTokens,
            outputTokens: toolResult.usage?.outputTokens,
          },
          steps: toolLoopTrace.finalize(objectBudgetEnforcer.abortReason).steps,
          ...(pendingActionIds.length > 0 ? { pendingActionIds: [...pendingActionIds] } : {}),
        }
      } finally {
        clearObjectWallClockTimer()
      }
    }

    let toollessLoop = input.loop
    if (toollessLoop?.prepareStep && input.enableTools) {
      logger.warn('Caller prepareStep dropped: the tool loop fell back to a toolless generateObject', {
        agentId: agent.id,
      })
      toollessLoop = { ...toollessLoop, prepareStep: undefined }
    }
    if (toollessLoop) {
      assertLoopObjectModeCompatible(toollessLoop)
    }
    const effectiveLoop = resolveEffectiveLoopConfig(
      agent,
      toollessLoop,
      WRAPPER_DEFAULT_LOOP_OBJECT,
      tenantRuntimeOverride?.loop,
    )
    objectRunLoop = effectiveLoop
    const toollessBudgetEnforcer = new BudgetEnforcer(effectiveLoop.budget, abortController)
    objectToolLoop.budgetEnforcer = toollessBudgetEnforcer
    armObjectWallClockTimer(toollessBudgetEnforcer, effectiveLoop.budget?.maxWallClockMs)

    const preparedObjectOptions: PreparedAiSdkObjectOptions = {
      model,
      ...(resolvedObjectModel.experimental_download ? { experimental_download: resolvedObjectModel.experimental_download } : {}),
      system: systemPrompt,
      messages: modelMessages,
      schemaName: resolvedOutput.schemaName,
      schema: resolvedOutput.schema,
      maxSteps: effectiveLoop.maxSteps,
      onStepFinish: effectiveLoop.onStepFinish,
      onStepStart: effectiveLoop.onStepStart,
      abortSignal: abortController.signal,
      ...(hasCallSettings ? { callSettings: effectiveCallSettings } : {}),
    }

    const modelDescriptor = describeLanguageModel(model, {
      provider: resolvedObjectModel.providerId,
      modelId: resolvedObjectModel.modelId,
    })
    const synthesizedModelCall = createSynthesizedModelCall(objectObserve, {
      agentId: agent.id,
      provider: modelDescriptor.provider,
      modelId: modelDescriptor.modelId,
      system: systemPrompt,
      messages: modelMessages,
      responseFormat: objectResponseFormat,
      callSettings: effectiveCallSettings,
      callerManaged: Boolean(input.generateObject),
    })
    await synthesizedModelCall?.start()

    if (input.generateObject) {
      const callbackResult = await input.generateObject(preparedObjectOptions)
      const typedResult = callbackResult as unknown as Record<string, unknown>
      if ('partialObjectStream' in typedResult) {
        const streamResult = typedResult as {
          object: Promise<TSchema>
          partialObjectStream: AsyncIterable<Partial<TSchema>>
          textStream: AsyncIterable<string>
          finishReason?: Promise<string | undefined>
          usage?: Promise<{ inputTokens?: number; outputTokens?: number } | undefined>
        }
        observeStreamedObjectEnd(synthesizedModelCall, streamResult)
        return {
          mode: 'stream',
          object: streamResult.object,
          partialObjectStream: streamResult.partialObjectStream,
          textStream: streamResult.textStream,
          finishReason: streamResult.finishReason,
          usage: streamResult.usage,
        }
      }
      clearObjectWallClockTimer()
      const genResult = typedResult as { object: unknown; finishReason?: string; usage?: { inputTokens?: number; outputTokens?: number } }
      await synthesizedModelCall?.end(readSynthesizedResultMetadata(typedResult))
      toollessBudgetEnforcer.recordStep({
        inputTokens: genResult.usage?.inputTokens,
        outputTokens: genResult.usage?.outputTokens,
      })
      recordObjectTokenUsage({
        stepIndex: 0,
        usage: genResult.usage,
        finishReason: genResult.finishReason,
        loopAbortReason: toollessBudgetEnforcer.abortReason ?? undefined,
      })
      const genWarnings = readCallWarnings(typedResult)
      return {
        mode: 'generate',
        object: genResult.object as TSchema,
        finishReason: genResult.finishReason,
        usage: genResult.usage,
        ...(genWarnings ? { warnings: genWarnings } : {}),
      }
    }

    if (resolvedOutput.mode === 'stream') {
      const streamArgs = {
        model,
        ...(resolvedObjectModel.experimental_download ? { experimental_download: resolvedObjectModel.experimental_download } : {}),
        system: systemPrompt,
        messages: modelMessages,
        schema: resolvedOutput.schema as never,
        schemaName: resolvedOutput.schemaName,
        ...(effectiveLoop.maxSteps !== undefined ? { maxSteps: effectiveLoop.maxSteps } : {}),
        onStepFinish: effectiveLoop.onStepFinish,
        onStepStart: effectiveLoop.onStepStart,
        ...sdkCallSettings,
        abortSignal: abortController.signal,
      } as Parameters<typeof streamObject>[0]
      const result = streamObject(streamArgs) as unknown as {
        object: Promise<TSchema>
        partialObjectStream: AsyncIterable<Partial<TSchema>>
        textStream: AsyncIterable<string>
        finishReason?: Promise<string | undefined>
        usage?: Promise<{ inputTokens?: number; outputTokens?: number } | undefined>
      }
      observeStreamedObjectEnd(synthesizedModelCall, result)
      return {
        mode: 'stream',
        object: result.object,
        partialObjectStream: result.partialObjectStream,
        textStream: result.textStream,
        finishReason: result.finishReason,
        usage: result.usage,
      }
    }

    try {
      const generateArgs = {
        model,
        ...(resolvedObjectModel.experimental_download ? { experimental_download: resolvedObjectModel.experimental_download } : {}),
        system: systemPrompt,
        messages: modelMessages,
        schema: resolvedOutput.schema as never,
        schemaName: resolvedOutput.schemaName,
        ...(effectiveLoop.maxSteps !== undefined ? { maxSteps: effectiveLoop.maxSteps } : {}),
        onStepFinish: effectiveLoop.onStepFinish,
        onStepStart: effectiveLoop.onStepStart,
        ...sdkCallSettings,
        abortSignal: abortController.signal,
      } as Parameters<typeof generateObject>[0]

      const result = await generateObject(generateArgs)
      await synthesizedModelCall?.end(readSynthesizedResultMetadata(result))
      const resultUsage = (result as { usage?: { inputTokens?: number; outputTokens?: number } }).usage
      const resultFinishReason = (result as { finishReason?: string }).finishReason
      toollessBudgetEnforcer.recordStep({
        inputTokens: resultUsage?.inputTokens,
        outputTokens: resultUsage?.outputTokens,
      })
      recordObjectTokenUsage({
        stepIndex: 0,
        usage: resultUsage,
        finishReason: resultFinishReason,
        loopAbortReason: toollessBudgetEnforcer.abortReason ?? undefined,
      })
      const resultWarnings = readCallWarnings(result)
      return {
        mode: 'generate',
        object: (result as { object: unknown }).object as TSchema,
        finishReason: resultFinishReason,
        usage: resultUsage,
        ...(resultWarnings ? { warnings: resultWarnings } : {}),
      }
    } finally {
      clearObjectWallClockTimer()
    }
  }

  let objectResult: RunAiAgentObjectResult<TSchema>
  try {
    objectResult = await dispatchObjectRun()
  } catch (error) {
    clearObjectWallClockTimer()
    void settleObjectRun(abortController.signal.aborted ? 'aborted' : 'failed', {
      steps: objectToolLoop.trace ? objectToolLoop.trace.finalize(objectToolLoop.budgetEnforcer?.abortReason ?? null).steps : [],
      error,
    })
    throw error
  }

  if (objectResult.mode === 'generate') {
    clearObjectWallClockTimer()
    void settleObjectRun('completed', {
      steps: objectResult.steps ?? synthesizeObjectStep(objectResult.finishReason, objectResult.usage),
      object: objectResult.object,
      finishReason: objectResult.finishReason ?? null,
      usage: objectResult.usage ?? null,
    })
    return { ...objectResult, runId: objectRunId }
  }

  const streamed = objectResult
  void Promise.resolve(streamed.object).then(
    async (value) => {
      clearObjectWallClockTimer()
      const [finishReason, usage] = await Promise.all([
        Promise.resolve(streamed.finishReason).catch(() => undefined),
        Promise.resolve(streamed.usage).catch(() => undefined),
      ])
      objectToolLoop.budgetEnforcer?.recordStep({
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
      })
      recordObjectTokenUsage({
        stepIndex: 0,
        usage,
        finishReason,
        loopAbortReason: objectToolLoop.budgetEnforcer?.abortReason ?? undefined,
      })
      if (objectRunCapture) {
        await settleObjectRun('completed', {
          steps: synthesizeObjectStep(finishReason, usage),
          object: value,
          finishReason: finishReason ?? null,
          usage: usage ?? null,
        })
      }
    },
    async (error: unknown) => {
      clearObjectWallClockTimer()
      if (objectRunCapture) {
        await settleObjectRun(abortController.signal.aborted ? 'aborted' : 'failed', { steps: [], error })
      }
    },
  )
  return { ...objectResult, runId: objectRunId }
}

export { AgentPolicyError }
