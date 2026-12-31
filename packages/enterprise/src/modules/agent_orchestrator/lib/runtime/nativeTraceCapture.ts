import type { EntityManager } from '@mikro-orm/postgresql'
import {
  extractStepMeta,
  extractStepToolCalls,
  type ExtractedToolCall,
  type RawStepEvent,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/loop-step-extraction'
import type { TraceIngest, TraceSpanIngest } from '../../data/validators'
import { ingestTrace, SUMMARY_CHAR_LIMIT } from '../trace/traceIngestionService'
import { createArtifactResultOffloader } from '../trace/artifactStore'
import { evaluateRun } from '../eval/evalRuntimeService'
import { enqueueSampledLiveJudge } from '../eval/enqueueLiveJudge'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { invalidateAgentRunCache } from '../crudCache'
import { withRuntimeAuditWrite } from '../identity/agentWriteScope'
import type { RunManifestCaptureLevel, RunManifestInput } from '../trace/runManifest'
import { buildRunManifestSpan } from '../trace/runManifestEntry'
import {
  GEN_AI_ATTRIBUTES,
  GEN_AI_OPERATIONS,
  GEN_AI_OUTPUT_TYPES,
  IGNORABLE_CALL_SETTINGS,
  type IgnorableCallSetting,
  buildLlmUsageAttributes,
  OM_LLM_ATTRIBUTES,
  STOP_SEQUENCES_MAX_COUNT,
  STOP_SEQUENCE_MAX_CHARS,
} from '../trace/genAiAttributes'
import { computeCost } from '../pricing/costCalculator'
import { resolveStaticPriceSchedule } from '../pricing/priceResolver'
import { normalizeAiSdkUsage } from '../pricing/usageNormalizer'
import type { NormalizedUsage, PriceSchedule } from '../pricing/types'
import type { NativeModelCallRecord } from './nativeModelCallRecorder'
import { offloadModelCallContent, withoutContent } from './nativeContentOffload'
import { createCostCurrencyResolver } from '../pricing/costMoney'

const logger = createLogger('agent_orchestrator').child({ component: 'native-trace-capture' })

/**
 * Always-on per-step trace capture for the native runtime (lightweight-agent-
 * runtime spec Phase 1). The runner records one {@link NativeStepRecord} per
 * AI SDK step through the (newly forwarded) object-mode `loop.onStepFinish`
 * hook, then — post-run, best-effort — maps them to `AgentSpan`/`AgentToolCall`
 * rows via the existing idempotent `ingestTrace` service:
 *
 * - each step → one `llm` span (`externalSpanId = <runId>:<seq>`, token usage
 *   + finish reason in `attributes`);
 * - each tool call within a step → one child `tool` span
 *   (`externalSpanId = <runId>:<seq>:<toolIdx>`) carrying its `AgentToolCall`
 *   row (capped/offloaded request/response summaries);
 * - a toolless run (plain `generateObject`, no step callbacks) → one synthetic
 *   `llm` span covering the whole model call, so every native run has a trace.
 *
 * Deterministic span ids keyed off the run id make re-ingest attempts
 * idempotent, and the payload carries NO run-level `status`/`output` fields —
 * the found-run update path can never regress the completed run's state.
 */

export type NativeStepToolCall = Pick<ExtractedToolCall, 'toolName' | 'args' | 'result' | 'error'> & {
  durationMs: number
  toolCallId?: string | null
}

export type NativeStepRecord = {
  modelId: string
  finishReason: string
  usage: { inputTokens: number; outputTokens: number }
  /** Provider-agnostic usage of this model request (cache / reasoning split), when the SDK reported it. */
  usageDetail?: NormalizedUsage | null
  toolCalls: NativeStepToolCall[]
  /** Wall-clock ms when the step's onStepFinish fired. */
  endedAtMs: number
  call?: NativeModelCallRecord
  /** Requested settings the provider dropped for this step (`unsupported` warnings). */
  ignoredSettings?: IgnorableCallSetting[]
  /** Optional runner-assigned step role (e.g. `structured_output_repair`). */
  stepKind?: string
}

export type NativeTraceInputAttachments = {
  count: number
  totalBytes: number
  mediaTypes: readonly string[]
  digests?: readonly string[]
}

export type NativeTraceInput = {
  runId: string
  agentId: string
  steps: NativeStepRecord[]
  /** Wall-clock ms when the model execution started. */
  startedAtMs: number
  /** Wall-clock ms when the model execution settled. */
  endedAtMs: number
  /** Run-level usage fallback for toolless runs (no step callbacks). */
  fallbackUsage?: { inputTokens?: number; outputTokens?: number } | null
  /** Declared model id fallback when no step reported one. */
  fallbackModel?: string | null
  fallbackCall?: NativeModelCallRecord | null
  /** Settings the provider dropped on the toolless call (`unsupported` warnings of the generate result). */
  fallbackIgnoredSettings?: IgnorableCallSetting[]
  /** Run manifest facts; when present the payload carries one `run.manifest` system span. */
  manifest?: RunManifestInput | null
  /** Per-step metadata level; `off` keeps the `gen_ai` usage attributes only. Defaults to `metadata`. */
  captureLevel?: RunManifestCaptureLevel
  /** At `full`, also mask personal data in the offloaded request/response content. */
  redactPii?: boolean
  /** The price schedule the run's cost was computed with; spans price their call with the same version. */
  priceSchedule?: PriceSchedule | null
  /** Non-PII input attachment telemetry stamped on the first LLM span (never filenames or raw bytes). */
  inputAttachments?: NativeTraceInputAttachments | null
}

/**
 * Maps one AI SDK `onStepFinish` event to a {@link NativeStepRecord} through the
 * shared ai-assistant extraction helper, so AI SDK 7 tool inputs
 * (`toolCalls[].input`), outputs (`toolResults[].output`) and `tool-error`
 * content parts land on the trace (legacy `args` / `result` still accepted).
 * A tool call without a measured duration records `0`.
 */
export function buildNativeStepRecord(
  event: unknown,
  endedAtMs: number,
): NativeStepRecord {
  const raw = (event && typeof event === 'object' ? event : {}) as RawStepEvent
  const meta = extractStepMeta(raw)
  const ignoredSettings = extractIgnoredCallSettings((raw as { warnings?: unknown }).warnings)
  const usageDetail = normalizeAiSdkUsage((raw as { usage?: unknown }).usage)
  return {
    modelId: meta.modelId,
    finishReason: meta.finishReason,
    usage: { inputTokens: meta.usage.inputTokens, outputTokens: meta.usage.outputTokens },
    ...(usageDetail ? { usageDetail } : {}),
    toolCalls: extractStepToolCalls(raw).map((toolCall) => ({
      toolName: toolCall.toolName,
      args: toolCall.args,
      result: toolCall.result,
      ...(toolCall.error ? { error: toolCall.error } : {}),
      durationMs: toolCall.durationMs ?? 0,
      ...(toolCall.toolCallId ? { toolCallId: toolCall.toolCallId } : {}),
    })),
    endedAtMs,
    ...(ignoredSettings.length > 0 ? { ignoredSettings } : {}),
  }
}

/**
 * The call settings an AI SDK result reports as dropped: `unsupported` warnings
 * whose `feature` names a call setting (OpenAI reasoning models drop
 * `temperature`/`topP`, Anthropic drops `seed`, …). Anything else is ignored.
 */
export function extractIgnoredCallSettings(warnings: unknown): IgnorableCallSetting[] {
  if (!Array.isArray(warnings)) return []
  const ignored = new Set<IgnorableCallSetting>()
  for (const warning of warnings) {
    if (!warning || typeof warning !== 'object') continue
    const { type, feature } = warning as { type?: unknown; feature?: unknown }
    if (type !== 'unsupported' || typeof feature !== 'string') continue
    const setting = IGNORABLE_CALL_SETTINGS.find((candidate) => candidate === feature)
    if (setting) ignored.add(setting)
  }
  return [...ignored]
}

/** Escape hatch: `OM_AGENT_TRACE_CAPTURE=off` disables native span capture. */
export function isNativeTraceCaptureEnabled(): boolean {
  return (process.env.OM_AGENT_TRACE_CAPTURE ?? 'on').toLowerCase() !== 'off'
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString()
}

function resolveModelId(input: NativeTraceInput): string | null {
  const fromSteps = input.steps.find((step) => step.modelId && step.modelId !== 'unknown')?.modelId
  return fromSteps ?? input.fallbackModel ?? null
}

type SpanAttributes = Record<string, unknown>

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function assignNumber(target: SpanAttributes, key: string, value: unknown): void {
  if (isFiniteNumber(value)) target[key] = value
}

function assignText(target: SpanAttributes, key: string, value: string | null | undefined): void {
  if (typeof value === 'string' && value.length > 0) target[key] = value
}

function capStopSequences(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  return values
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .slice(0, STOP_SEQUENCES_MAX_COUNT)
    .map((value) => value.slice(0, STOP_SEQUENCE_MAX_CHARS))
}

function buildRequestParameterAttributes(
  call: NativeModelCallRecord,
  ignoredSettings: readonly IgnorableCallSetting[] = [],
): SpanAttributes {
  const ignored = new Set<string>(ignoredSettings)
  const settings = Object.fromEntries(
    Object.entries(call.callSettings).filter(([key]) => !ignored.has(key)),
  ) as NativeModelCallRecord['callSettings']
  const params: SpanAttributes = {}
  assignNumber(params, GEN_AI_ATTRIBUTES.requestTemperature, settings.temperature)
  assignNumber(params, GEN_AI_ATTRIBUTES.requestTopP, settings.topP)
  assignNumber(params, GEN_AI_ATTRIBUTES.requestTopK, settings.topK)
  assignNumber(params, GEN_AI_ATTRIBUTES.requestMaxTokens, settings.maxOutputTokens)
  assignNumber(params, GEN_AI_ATTRIBUTES.requestSeed, settings.seed)
  assignNumber(params, GEN_AI_ATTRIBUTES.requestPresencePenalty, settings.presencePenalty)
  assignNumber(params, GEN_AI_ATTRIBUTES.requestFrequencyPenalty, settings.frequencyPenalty)
  const stopSequences = capStopSequences(settings.stopSequences)
  if (stopSequences.length > 0) params[GEN_AI_ATTRIBUTES.requestStopSequences] = stopSequences
  if (Object.keys(params).length === 0) params[OM_LLM_ATTRIBUTES.paramsDefaults] = true
  const dropped = ignoredSettings.filter((key) => call.callSettings[key] !== undefined)
  if (dropped.length > 0) params[OM_LLM_ATTRIBUTES.paramsIgnored] = dropped
  return params
}

function contentOutcomeFor(call: NativeModelCallRecord, captureLevel: RunManifestCaptureLevel) {
  return captureLevel === 'full' ? call.contentOutcome ?? null : null
}

function buildCallMetadataAttributes(
  call: NativeModelCallRecord,
  captureLevel: RunManifestCaptureLevel,
  fallbackUsage: { inputTokens?: number; outputTokens?: number } | null | undefined,
  ignoredSettings: readonly IgnorableCallSetting[],
  priceSchedule: PriceSchedule | null = null,
): SpanAttributes {
  const attributes: SpanAttributes = {
    [GEN_AI_ATTRIBUTES.operationName]: GEN_AI_OPERATIONS.chat,
    [GEN_AI_ATTRIBUTES.outputType]: GEN_AI_OUTPUT_TYPES.json,
  }
  assignText(attributes, GEN_AI_ATTRIBUTES.providerName, call.provider)
  assignText(attributes, GEN_AI_ATTRIBUTES.requestModel, call.requestModel)
  assignText(attributes, GEN_AI_ATTRIBUTES.responseModel, call.responseModel)
  assignText(attributes, GEN_AI_ATTRIBUTES.responseId, call.responseId)
  Object.assign(attributes, buildRequestParameterAttributes(call, ignoredSettings))
  const inputTokens = isFiniteNumber(call.usage.inputTokens) ? call.usage.inputTokens : fallbackUsage?.inputTokens
  const outputTokens = isFiniteNumber(call.usage.outputTokens) ? call.usage.outputTokens : fallbackUsage?.outputTokens
  assignNumber(attributes, GEN_AI_ATTRIBUTES.usageInputTokens, inputTokens)
  assignNumber(attributes, GEN_AI_ATTRIBUTES.usageOutputTokens, outputTokens)
  assignNumber(attributes, GEN_AI_ATTRIBUTES.usageCacheReadInputTokens, call.usage.cachedInputTokens)
  assignNumber(attributes, GEN_AI_ATTRIBUTES.usageReasoningOutputTokens, call.usage.reasoningTokens)
  if (call.finishReason) attributes[GEN_AI_ATTRIBUTES.responseFinishReasons] = [call.finishReason]
  assignNumber(attributes, OM_LLM_ATTRIBUTES.latencyMs, call.latencyMs)
  const schedule =
    priceSchedule ?? resolveStaticPriceSchedule({ model: call.responseModel ?? call.requestModel, provider: call.provider })
  const callUsage = normalizeAiSdkUsage({
    inputTokens,
    outputTokens,
    cachedInputTokens: call.usage.cachedInputTokens,
    reasoningTokens: call.usage.reasoningTokens,
  })
  const cost = schedule && callUsage ? computeCost(callUsage, schedule) : null
  if (cost) {
    attributes[OM_LLM_ATTRIBUTES.costMicros] = cost.totalMicros
    attributes[OM_LLM_ATTRIBUTES.costCurrency] = cost.currency
    attributes[OM_LLM_ATTRIBUTES.costPricingSource] = cost.source
  } else {
    attributes[OM_LLM_ATTRIBUTES.costPricingSource] = 'unknown'
  }
  assignText(attributes, OM_LLM_ATTRIBUTES.promptSystemSha256, call.systemSha256)
  assignText(attributes, OM_LLM_ATTRIBUTES.toolsSha256, call.toolsSha256)
  assignNumber(attributes, OM_LLM_ATTRIBUTES.toolsCount, call.toolCount)
  assignNumber(attributes, OM_LLM_ATTRIBUTES.messagesCount, call.messageCount)
  assignText(attributes, OM_LLM_ATTRIBUTES.contentRequestSha256, call.requestSha256)
  assignNumber(attributes, OM_LLM_ATTRIBUTES.contentRequestBytes, call.requestBytes)
  assignText(attributes, OM_LLM_ATTRIBUTES.contentResponseSha256, call.responseSha256)
  assignNumber(attributes, OM_LLM_ATTRIBUTES.contentResponseBytes, call.responseBytes)
  const outcome = contentOutcomeFor(call, captureLevel)
  assignText(attributes, OM_LLM_ATTRIBUTES.contentRequestKey, outcome?.requestKey)
  assignText(attributes, OM_LLM_ATTRIBUTES.contentResponseKey, outcome?.responseKey)
  attributes[OM_LLM_ATTRIBUTES.contentStatus] = outcome?.status ?? 'disabled'
  if (outcome && outcome.redactions.length > 0) attributes[OM_LLM_ATTRIBUTES.contentRedactions] = outcome.redactions
  attributes[OM_LLM_ATTRIBUTES.captureFidelity] = call.fidelity
  return attributes
}

const CONTENT_REFERENCE_KEYS: readonly string[] = [
  OM_LLM_ATTRIBUTES.contentRequestKey,
  OM_LLM_ATTRIBUTES.contentRequestSha256,
  OM_LLM_ATTRIBUTES.contentRequestBytes,
  OM_LLM_ATTRIBUTES.contentResponseKey,
  OM_LLM_ATTRIBUTES.contentResponseSha256,
  OM_LLM_ATTRIBUTES.contentResponseBytes,
  OM_LLM_ATTRIBUTES.contentStatus,
]

function fitsSpanAttributeCap(attributes: SpanAttributes): boolean {
  return JSON.stringify(attributes).length <= SUMMARY_CHAR_LIMIT
}

function withoutKey(attributes: SpanAttributes, key: string): SpanAttributes {
  return Object.fromEntries(Object.entries(attributes).filter(([entryKey]) => entryKey !== key))
}

function pickContentReferences(attributes: SpanAttributes): SpanAttributes {
  return Object.fromEntries(Object.entries(attributes).filter(([key]) => CONTENT_REFERENCE_KEYS.includes(key)))
}

/**
 * Llm span attributes for one model call: the `gen_ai` usage keys always, plus the
 * gen_ai / om metadata keys when a call record exists and the capture level is
 * not `off`. The result fits the ingest attribute cap — stop sequences are
 * dropped first, then the content redaction counts, then the metadata keys.
 * Offloaded content keys and the content status are never dropped: the trace
 * cannot lose its pointer to stored content.
 */
function buildInputAttachmentSpanAttributes(
  inputAttachments: NativeTraceInputAttachments | null | undefined,
): { core: SpanAttributes; digests: SpanAttributes } {
  if (!inputAttachments || inputAttachments.count <= 0) {
    return { core: {}, digests: {} }
  }
  const mediaTypes = Array.from(new Set(inputAttachments.mediaTypes)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const core: SpanAttributes = {
    [OM_LLM_ATTRIBUTES.inputAttachmentsCount]: inputAttachments.count,
    [OM_LLM_ATTRIBUTES.inputAttachmentsTotalBytes]: inputAttachments.totalBytes,
    [OM_LLM_ATTRIBUTES.inputAttachmentsMediaTypes]: mediaTypes,
  }
  const digestsList = (inputAttachments.digests ?? []).filter((d) => typeof d === 'string' && d.length > 0)
  const digests: SpanAttributes =
    digestsList.length > 0 ? { [OM_LLM_ATTRIBUTES.inputAttachmentsDigests]: digestsList } : {}
  return { core, digests }
}

function attachInputAttachmentsWithinCap(
  base: SpanAttributes | null,
  inputAttachments: NativeTraceInputAttachments | null | undefined,
): SpanAttributes | null {
  const { core, digests } = buildInputAttachmentSpanAttributes(inputAttachments)
  if (Object.keys(core).length === 0) return base
  const withAll = { ...(base ?? {}), ...core, ...digests }
  if (fitsSpanAttributeCap(withAll)) return withAll
  // Drop digests first on overflow so count, total_bytes, and media_types survive within SUMMARY_CHAR_LIMIT.
  const withoutDigests = { ...(base ?? {}), ...core }
  if (fitsSpanAttributeCap(withoutDigests)) return withoutDigests
  // If still over cap (e.g., dense call metadata), keep count + total_bytes.
  const minimal = {
    ...(base ?? {}),
    [OM_LLM_ATTRIBUTES.inputAttachmentsCount]: core[OM_LLM_ATTRIBUTES.inputAttachmentsCount],
    [OM_LLM_ATTRIBUTES.inputAttachmentsTotalBytes]: core[OM_LLM_ATTRIBUTES.inputAttachmentsTotalBytes],
  }
  return fitsSpanAttributeCap(minimal) ? minimal : base
}

function buildLlmSpanAttributes(
  usage: SpanAttributes | null,
  call: NativeModelCallRecord | null | undefined,
  captureLevel: RunManifestCaptureLevel,
  fallbackUsage?: { inputTokens?: number; outputTokens?: number } | null,
  ignoredSettings: readonly IgnorableCallSetting[] = [],
  priceSchedule: PriceSchedule | null = null,
  stepKind?: string,
  inputAttachments?: NativeTraceInputAttachments | null,
): SpanAttributes | null {
  if (captureLevel === 'off') return usage
  const stepKindAttr: SpanAttributes = stepKind ? { [OM_LLM_ATTRIBUTES.stepKind]: stepKind } : {}
  if (!call) {
    const base = stepKind ? { ...(usage ?? {}), ...stepKindAttr } : usage
    return attachInputAttachmentsWithinCap(base, inputAttachments)
  }
  const metadata = buildCallMetadataAttributes(call, captureLevel, fallbackUsage, ignoredSettings, priceSchedule)
  const { core: attCore, digests: attDigests } = buildInputAttachmentSpanAttributes(inputAttachments)
  const combined = { ...(usage ?? {}), ...metadata, ...stepKindAttr, ...attCore, ...attDigests }
  if (fitsSpanAttributeCap(combined)) return combined
  // Drop attachment digests first on overflow.
  const withoutDigests = withoutKey(combined, OM_LLM_ATTRIBUTES.inputAttachmentsDigests)
  if (fitsSpanAttributeCap(withoutDigests)) return withoutDigests
  const withoutStopSequences = withoutKey(withoutDigests, GEN_AI_ATTRIBUTES.requestStopSequences)
  if (fitsSpanAttributeCap(withoutStopSequences)) return withoutStopSequences
  const withoutRedactions = withoutKey(withoutStopSequences, OM_LLM_ATTRIBUTES.contentRedactions)
  if (fitsSpanAttributeCap(withoutRedactions)) return withoutRedactions
  const fallbackBase = !contentOutcomeFor(call, captureLevel)
    ? (stepKind ? { ...(usage ?? {}), ...stepKindAttr } : usage)
    : { ...(usage ?? {}), ...stepKindAttr, ...pickContentReferences(withoutRedactions) }
  return attachInputAttachmentsWithinCap(fallbackBase, inputAttachments)
}

/**
 * Pure mapping from the runner's step records to the `ingestTrace` payload.
 * Spans-only at the run level (no status/output) per spec decision H2.
 */
export function buildNativeTracePayload(input: NativeTraceInput): TraceIngest {
  const captureLevel = input.captureLevel ?? 'metadata'
  const spans: TraceSpanIngest[] = []
  let sequence = 0
  let cursorMs = input.startedAtMs

  for (let stepIndex = 0; stepIndex < input.steps.length; stepIndex += 1) {
    const step = input.steps[stepIndex]
    const stepSpanId = `${input.runId}:${stepIndex}`
    const stepStartMs = Math.min(cursorMs, step.endedAtMs)
    spans.push({
      externalSpanId: stepSpanId,
      sequence: sequence++,
      name: step.modelId && step.modelId !== 'unknown' ? `llm:${step.modelId}` : 'llm',
      kind: 'llm',
      startedAt: isoAt(stepStartMs),
      endedAt: isoAt(step.endedAtMs),
      durationMs: Math.max(0, step.endedAtMs - stepStartMs),
      status: 'ok',
      attributes: buildLlmSpanAttributes(
        buildLlmUsageAttributes(step.usage, step.finishReason),
        step.call,
        captureLevel,
        step.usage,
        step.ignoredSettings,
        input.priceSchedule ?? null,
        step.stepKind,
        stepIndex === 0 ? input.inputAttachments : null,
      ),
    })
    for (let toolIndex = 0; toolIndex < step.toolCalls.length; toolIndex += 1) {
      const toolCall = step.toolCalls[toolIndex]
      const toolDurationMs = Math.max(0, toolCall.durationMs)
      const toolEndMs = Math.min(step.endedAtMs, stepStartMs + toolDurationMs)
      spans.push({
        externalSpanId: `${stepSpanId}:${toolIndex}`,
        parentExternalSpanId: stepSpanId,
        sequence: sequence++,
        name: toolCall.toolName,
        kind: 'tool',
        startedAt: isoAt(stepStartMs),
        endedAt: isoAt(toolEndMs),
        durationMs: toolDurationMs,
        status: toolCall.error ? 'error' : 'ok',
        ...(toolCall.toolCallId ? { attributes: { [GEN_AI_ATTRIBUTES.toolCallId]: toolCall.toolCallId } } : {}),
        toolCalls: [
          {
            toolName: toolCall.toolName,
            requestSummary: toolCall.args,
            responseSummary: toolCall.result,
            status: toolCall.error ? 'error' : 'ok',
            latencyMs: toolDurationMs,
            ...(toolCall.error ? { errorMessage: toolCall.error.message } : {}),
          },
        ],
      })
    }
    cursorMs = step.endedAtMs
  }

  if (spans.length === 0) {
    const syntheticAttributes = buildLlmSpanAttributes(
      input.fallbackUsage
        ? buildLlmUsageAttributes({
            inputTokens: input.fallbackUsage.inputTokens ?? 0,
            outputTokens: input.fallbackUsage.outputTokens ?? 0,
          })
        : null,
      input.fallbackCall,
      captureLevel,
      input.fallbackUsage,
      input.fallbackIgnoredSettings,
      input.priceSchedule ?? null,
      undefined,
      input.inputAttachments,
    )
    spans.push({
      externalSpanId: `${input.runId}:0`,
      sequence: 0,
      name: resolveModelId(input) ? `llm:${resolveModelId(input)}` : 'llm',
      kind: 'llm',
      startedAt: isoAt(input.startedAtMs),
      endedAt: isoAt(input.endedAtMs),
      durationMs: Math.max(0, input.endedAtMs - input.startedAtMs),
      status: 'ok',
      ...(syntheticAttributes ? { attributes: syntheticAttributes } : {}),
    })
  }

  if (input.manifest) {
    spans.push(
      buildRunManifestSpan({
        runId: input.runId,
        manifest: input.manifest,
        sequence: spans.length,
        recordedAtMs: input.startedAtMs,
      }),
    )
  }

  const stepUsage = input.steps.reduce(
    (acc, step) => ({
      inputTokens: acc.inputTokens + step.usage.inputTokens,
      outputTokens: acc.outputTokens + step.usage.outputTokens,
    }),
    { inputTokens: 0, outputTokens: 0 },
  )
  const inputTokens =
    input.steps.length > 0 ? stepUsage.inputTokens : (input.fallbackUsage?.inputTokens ?? null)
  const outputTokens =
    input.steps.length > 0 ? stepUsage.outputTokens : (input.fallbackUsage?.outputTokens ?? null)
  const modelId = resolveModelId(input)

  return {
    runtime: 'native',
    externalRunId: input.runId,
    agentId: input.agentId,
    ...(modelId ? { model: modelId } : {}),
    ...(inputTokens != null ? { inputTokens } : {}),
    ...(outputTokens != null ? { outputTokens } : {}),
    latencyMs: Math.max(0, input.endedAtMs - input.startedAtMs),
    spans,
  }
}

type MinimalContainer = {
  resolve<T = unknown>(name: string): T
  hasRegistration?: (name: string) => boolean
}

function collectCalls(input: NativeTraceInput): NativeModelCallRecord[] {
  const calls = input.steps
    .map((step) => step.call)
    .filter((call): call is NativeModelCallRecord => call !== undefined)
  if (input.fallbackCall) calls.push(input.fallbackCall)
  return calls
}

/**
 * Offloads retained model-call content at the `full` capture level and returns
 * the trace input with every call stripped of its content (carrying the
 * offload outcome instead), so the payload builder never sees raw content.
 */
export async function offloadNativeTraceContent(
  container: MinimalContainer,
  scope: { tenantId: string; organizationId: string },
  input: NativeTraceInput,
): Promise<NativeTraceInput> {
  const calls = collectCalls(input)
  if (calls.length === 0) return input
  const replaced =
    input.captureLevel === 'full'
      ? await offloadModelCallContent(container, scope, calls, { redactPii: input.redactPii === true })
      : calls.map(withoutContent)
  const replacements = new Map(calls.map((call, index) => [call, replaced[index]]))
  return {
    ...input,
    steps: input.steps.map((step) => (step.call ? { ...step, call: replacements.get(step.call) ?? step.call } : step)),
    fallbackCall: input.fallbackCall ? replacements.get(input.fallbackCall) ?? input.fallbackCall : input.fallbackCall,
  }
}

/**
 * Post-run, best-effort persistence of a native run's trace. Never throws —
 * a capture failure logs and the run outcome is unaffected (the run row was
 * already settled through the audited Command path).
 */
export async function captureNativeRunTrace(
  container: MinimalContainer,
  scope: { tenantId: string; organizationId: string },
  input: NativeTraceInput,
): Promise<void> {
  if (!isNativeTraceCaptureEnabled()) return
  try {
    const em = (container.resolve('em') as EntityManager).fork()
    const prepared = await offloadNativeTraceContent(container, scope, input)
    const result = await withRuntimeAuditWrite(() =>
      ingestTrace(em, scope, buildNativeTracePayload(prepared), {
        offloadArtifactResult: createArtifactResultOffloader(container, scope),
        resolveCostCurrency: createCostCurrencyResolver(container),
        trustSpanContentKeys: true,
      }),
    )
    await invalidateAgentRunCache(
      container as Parameters<typeof invalidateAgentRunCache>[0],
      { id: result.runId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      'agent_orchestrator.trace.capture',
    )
    // Parity with the `trace.ingest` command (used by the external/HMAC path):
    // score the run online (deterministic assertions + the golden-match plane) on
    // the same EM, then enqueue the sampled async `llm_judge` tier when enabled
    // (eval replays are skipped inside the helper). Best-effort: wrapped by the
    // outer try (and inside the helper) so neither evaluation nor enqueue can fail the run.
    await withRuntimeAuditWrite(() => evaluateRun(em, scope, result.runId))
    await enqueueSampledLiveJudge(em, scope, result.runId, input.agentId)
  } catch (err) {
    logger.warn('native trace capture failed for run', {
      runId: input.runId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
