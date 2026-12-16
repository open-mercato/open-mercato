import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  AgentRun,
  AgentSpan,
  AgentToolCall,
  type AgentRunStatus,
  type AgentSpanKind,
  type AgentSpanStatus,
  type AgentToolCallStatus,
} from '../../data/entities'
import { traceIngestSchema, type TraceIngest, type TraceSpanIngest } from '../../data/validators'
import {
  ARTIFACT_REFS,
  type ArtifactEncryptionRef,
  type ArtifactResultOffloader,
} from './artifactStore'
import { computeRunCost } from '../pricing/runCost'
import { normalizeTotalsUsage } from '../pricing/usageNormalizer'
import { redactSecrets } from './redactToolSummary'
import { hasGenAiVocabularyKey, normalizeGenAiAttributes } from './genAiAttributes'
import type { RunManifestCapture } from './runManifest'
import type {
  NativeModelCallContent,
  NativeModelCallContentOutcome,
} from '../runtime/nativeModelCallRecorder'
import {
  buildIngestContentAttributes,
  buildIngestLlmContent,
  buildIngestLlmMetadataAttributes,
  buildIngestManifestSpan,
  fitIngestLlmAttributes,
  mergeIngestLlmAttributes,
  withoutServerContentKeys,
} from './ingestLlmAttributes'
import { costMicrosToColumns, type CostCurrencyResolver } from '../pricing/costMoney'

export type IngestScope = { tenantId: string; organizationId: string }

export type IngestTraceOptions = {
  /**
   * Resolves the tenant currency for the estimated run cost (`MoneyColumns`).
   * Absent → the cost is kept only in the breakdown and `cost_minor`.
   */
  resolveCostCurrency?: CostCurrencyResolver
  /** Authorization check for the row selected by the upsert, before any writes. */
  assertRunScope?: (run: AgentRun | null) => Promise<void>
  /**
   * When supplied, payloads exceeding the inline cap are offloaded to encrypted
   * storage and the returned key is stamped on the row's artifact-key column
   * (F1); a payload that was not offloaded gets the reason stamped as
   * `offloadStatus` on its truncated inline summary so the trace UI can explain
   * the missing full payload. Absent (unit tests, storage-less callers) → capped
   * inline only. Injected rather than resolved here so `ingestTrace` stays pure
   * over the EntityManager.
   */
  offloadArtifactResult?: ArtifactResultOffloader
  /**
   * The capture resolved for the ingested run. Decides whether span `llm`
   * request/response bodies are offloaded (`full`) or dropped, and is written
   * as `om.capture` on a `run.manifest` span. Absent → bodies are dropped and
   * the manifest carries no `om.capture`.
   */
  capture?: RunManifestCapture
  /**
   * Offloads the `llm` bodies of freshly appended spans at `full`, returning
   * one outcome per entry. Absent at `full` → `storage_unavailable`.
   */
  offloadLlmContent?: (
    contents: NativeModelCallContent[],
  ) => Promise<Array<NativeModelCallContentOutcome | null>>
  /**
   * Keep server-owned `om.content.*` keys present on span attributes. Only the
   * in-process native capture, which stamps keys it uploaded itself, sets it;
   * external adapter payloads always have them stripped.
   */
  trustSpanContentKeys?: boolean
}

export type IngestTraceResult = {
  runId: string
  created: boolean
  spansAppended: number
  toolCallsAppended: number
}

/**
 * Inline-summary size cap. Payloads at or below this serialized length are
 * stored verbatim on the row; larger ones are truncated to a redacted preview
 * and (when an offloader is supplied — F1) offloaded in full to encrypted
 * storage with the key stamped on the row's artifact-key column. Attribute /
 * context payloads with no artifact-key column stay capped inline only.
 */
export const SUMMARY_CHAR_LIMIT = 4000

function capSummary(value: unknown): unknown {
  if (value === undefined || value === null) return value ?? null
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    return { _unserializable: true }
  }
  if (serialized.length <= SUMMARY_CHAR_LIMIT) return value
  return { _truncated: true, preview: serialized.slice(0, SUMMARY_CHAR_LIMIT) }
}

/**
 * External adapters MAY send `gen_ai.*` / `om.*` keys directly on llm spans;
 * those spans get the same type-checked shape the native runner writes. Spans
 * carrying no vocabulary key and non-llm spans are stored exactly as sent.
 */
function normalizeLlmSpanAttributes(span: TraceSpanIngest): unknown {
  if (span.kind !== 'llm' || !hasGenAiVocabularyKey(span.attributes)) return span.attributes
  return normalizeGenAiAttributes(span.attributes)
}

type LlmContentOutcomes = Map<TraceSpanIngest, NativeModelCallContentOutcome | null>

async function offloadFreshLlmContent(
  spans: TraceSpanIngest[],
  options: IngestTraceOptions,
): Promise<LlmContentOutcomes> {
  const outcomes: LlmContentOutcomes = new Map()
  if (options.capture?.level !== 'full' || !options.offloadLlmContent) return outcomes
  const pending: Array<{ span: TraceSpanIngest; content: NativeModelCallContent }> = []
  for (const span of spans) {
    const content = span.llm && span.kind === 'llm' ? buildIngestLlmContent(span.llm) : null
    if (content) pending.push({ span, content })
  }
  if (pending.length === 0) return outcomes
  try {
    const results = await options.offloadLlmContent(pending.map((entry) => entry.content))
    pending.forEach((entry, index) => outcomes.set(entry.span, results[index] ?? null))
  } catch {
    return outcomes
  }
  return outcomes
}

function buildSpanAttributes(
  span: TraceSpanIngest,
  options: IngestTraceOptions,
  outcomes: LlmContentOutcomes,
): unknown {
  if (!span.llm || span.kind !== 'llm') {
    const normalized = normalizeLlmSpanAttributes(span)
    return capSummary(options.trustSpanContentKeys ? normalized : withoutServerContentKeys(normalized))
  }
  const merged = mergeIngestLlmAttributes(
    span.attributes,
    buildIngestLlmMetadataAttributes(span.llm),
    buildIngestContentAttributes(span.llm, options.capture?.level ?? 'metadata', outcomes.get(span) ?? null),
  )
  return capSummary(fitIngestLlmAttributes(normalizeGenAiAttributes(merged), SUMMARY_CHAR_LIMIT))
}

function resolveManifestPlacement(spans: TraceSpanIngest[]): { sequence: number; recordedAt: string } {
  if (spans.length === 0) return { sequence: 0, recordedAt: new Date().toISOString() }
  const sequence = Math.max(...spans.map((span) => span.sequence)) + 1
  const recordedAt = spans
    .map((span) => span.startedAt)
    .reduce((earliest, current) => (Date.parse(current) < Date.parse(earliest) ? current : earliest))
  return { sequence, recordedAt }
}

/**
 * Cap a keyed payload inline, offloading the full value to encrypted storage
 * when it exceeds the cap and an offloader is available. Returns the inline
 * summary to persist plus the artifact key (or null when not offloaded). When
 * the offloader reports why nothing was stored, the summary carries it as
 * `offloadStatus` (`encryption_unavailable` | `storage_unavailable`).
 */
async function offloadOrCap(
  value: unknown,
  ref: ArtifactEncryptionRef,
  offload: ArtifactResultOffloader | undefined,
): Promise<{ summary: unknown; key: string | null }> {
  if (value === undefined || value === null) return { summary: value ?? null, key: null }
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    return { summary: { _unserializable: true }, key: null }
  }
  if (serialized.length <= SUMMARY_CHAR_LIMIT) return { summary: value, key: null }
  const result = offload ? await offload(ref, value) : null
  const key = result?.status === 'stored' ? result.key : null
  return {
    summary: {
      _truncated: true,
      offloaded: key != null,
      ...(result && result.status !== 'stored' ? { offloadStatus: result.status } : {}),
      preview: serialized.slice(0, SUMMARY_CHAR_LIMIT),
    },
    key,
  }
}

/**
 * Upsert one agent run and append its spans/tool-calls. Idempotent on
 * `(runtime, externalRunId)` within the tenant: re-ingesting the same trace
 * updates run-level fields but appends each span/tool-call exactly once (spans
 * dedupe on `(agentRunId, externalSpanId)`; a span's tool-calls are written only
 * when that span is first created). Out-of-order spans are tolerated — parents
 * are linked by `externalSpanId` after all spans for the run are persisted.
 *
 * Tenant/org scope is supplied by the verified caller, never the payload.
 * Pure over the EntityManager (no command bus / request scope) so it is unit-
 * testable and reusable by the online eval path.
 */
export async function ingestTrace(
  em: EntityManager,
  scope: IngestScope,
  rawPayload: unknown,
  options: IngestTraceOptions = {},
): Promise<IngestTraceResult> {
  const payload: TraceIngest = traceIngestSchema.parse(rawPayload)
  const { tenantId, organizationId } = scope
  const offload: ArtifactResultOffloader | undefined = options.offloadArtifactResult

  // 1. Upsert the run, then flush so its id is available and run-level scalar
  //    changes are committed before any subsequent find (avoids the MikroORM
  //    mutate→find→flush footgun).
  let run = await findOneWithDecryption(
    em,
    AgentRun,
    {
      tenantId,
      organizationId,
      runtime: payload.runtime,
      externalRunId: payload.externalRunId,
      deletedAt: null,
    },
    undefined,
    { tenantId, organizationId },
  )
  await options.assertRunScope?.(run)
  const created = !run
  if (!run) {
    run = em.create(AgentRun, {
      tenantId,
      organizationId,
      agentId: payload.agentId,
      runtime: payload.runtime,
      externalRunId: payload.externalRunId,
      status: (payload.status ?? 'running') as AgentRunStatus,
      // `agent_runs.input` is NOT NULL (the MVP runtime always supplies it). A
      // trace ingested from an external runtime may omit it, so fall back to an
      // empty object rather than inserting null and tripping a not-null violation.
      input: payload.input ?? {},
      invokerKind: 'integration',
    })
    em.persist(run)
  }
  applyRunFields(run, payload)
  applyManifestRunFields(run, payload.manifest)
  if (run.captureLevel == null && options.capture) run.captureLevel = options.capture.level
  // Estimated cost, null-only (data-honesty spec §3.2): when the envelope (or a
  // prior ingest) supplied tokens + a model but no cost — the OpenCode/external
  // path — compute the estimate from the static pricing table. Never overwrite
  // a non-null cost (the native runner stamps it at completion).
  if (run.costMinor == null && run.cost == null && run.model && (run.inputTokens != null || run.outputTokens != null)) {
    const usage = normalizeTotalsUsage(run.inputTokens, run.outputTokens)
    const cost = usage
      ? await computeRunCost(em, {
          model: run.model,
          tenantId: run.tenantId,
          organizationId: run.organizationId ?? organizationId ?? null,
          requests: [usage],
        })
      : null
    if (cost && cost.costMicros != null) {
      run.costMinor = cost.costMinor
      run.cost = await costMicrosToColumns(options.resolveCostCurrency, { tenantId, organizationId }, cost.costMicros, cost.currency)
      run.currency = cost.currency
      run.pricingVersionId = cost.pricingVersionId
      run.usageDetail = cost.usageDetail as unknown as Record<string, unknown>
      run.costBreakdown = cost.costBreakdown as unknown as Record<string, unknown>
    }
  }
  if (payload.output !== undefined) {
    const { summary, key } = await offloadOrCap(payload.output, ARTIFACT_REFS.runOutput, offload)
    run.output = summary
    run.outputArtifactKey = key
  }
  await em.flush()

  // 2. Append new spans (dedupe by externalSpanId), flush to assign ids.
  const existingSpans = await em.find(AgentSpan, { agentRunId: run.id })
  const spansByExternal = new Map<string, AgentSpan>(existingSpans.map((s) => [s.externalSpanId, s]))
  const freshSpans: Array<{ span: AgentSpan; payloadSpan: TraceSpanIngest }> = []
  const payloadSpans = [...(payload.spans ?? [])]
  if (payload.manifest) {
    payloadSpans.push(
      buildIngestManifestSpan({
        runId: run.id,
        agentId: payload.agentId,
        manifest: payload.manifest,
        capture: options.capture ?? null,
        ...resolveManifestPlacement(payload.spans ?? []),
      }),
    )
  }
  const seenExternalIds = new Set(spansByExternal.keys())
  const freshPayloadSpans = payloadSpans.filter((spanPayload) => {
    if (seenExternalIds.has(spanPayload.externalSpanId)) return false
    seenExternalIds.add(spanPayload.externalSpanId)
    return true
  })
  const llmContentOutcomes = await offloadFreshLlmContent(freshPayloadSpans, options)
  for (const spanPayload of payloadSpans) {
    if (spansByExternal.has(spanPayload.externalSpanId)) continue
    const span = em.create(AgentSpan, {
      tenantId,
      organizationId,
      agentRunId: run.id,
      externalSpanId: spanPayload.externalSpanId,
      sequence: spanPayload.sequence,
      name: spanPayload.name,
      kind: spanPayload.kind as AgentSpanKind,
      startedAt: new Date(spanPayload.startedAt),
      endedAt: spanPayload.endedAt ? new Date(spanPayload.endedAt) : null,
      durationMs: spanPayload.durationMs ?? null,
      status: (spanPayload.status ?? 'ok') as AgentSpanStatus,
      attributes: buildSpanAttributes(spanPayload, options, llmContentOutcomes),
    })
    em.persist(span)
    spansByExternal.set(spanPayload.externalSpanId, span)
    freshSpans.push({ span, payloadSpan: spanPayload })
  }
  await em.flush()

  // 3. Resolve parent links for every span in the payload (old + new) now that
  //    all are persisted, then append tool-calls for freshly-created spans only.
  for (const spanPayload of payload.spans ?? []) {
    if (!spanPayload.parentExternalSpanId) continue
    const span = spansByExternal.get(spanPayload.externalSpanId)
    const parent = spansByExternal.get(spanPayload.parentExternalSpanId)
    if (span && parent && span.parentSpanId !== parent.id) span.parentSpanId = parent.id
  }
  // Forensic completion timestamp, null-only: the ingest envelope carries no
  // run-level end time, so derive it from the newest span end. Set only when
  // the run is terminal and `completed_at` is still null — never overwrite the
  // command-stamped value (it is the flag-proof "Finished" fact).
  if (!run.completedAt && run.status !== 'running') {
    let newestEnd: Date | null = null
    for (const span of spansByExternal.values()) {
      if (span.endedAt && (!newestEnd || span.endedAt > newestEnd)) newestEnd = span.endedAt
    }
    if (newestEnd) run.completedAt = newestEnd
  }

  let toolCallsAppended = 0
  for (const { span, payloadSpan } of freshSpans) {
    for (const toolCall of payloadSpan.toolCalls ?? []) {
      // Scrub before offload/persist, so the secret reaches neither the row nor
      // the artifact store — the model is told to pass `_sessionToken` on every
      // call, and a trace row outlives that token's TTL.
      const request = await offloadOrCap(
        redactSecrets(toolCall.requestSummary),
        ARTIFACT_REFS.toolRequest,
        offload,
      )
      const response = await offloadOrCap(
        redactSecrets(toolCall.responseSummary),
        ARTIFACT_REFS.toolResponse,
        offload,
      )
      em.persist(
        em.create(AgentToolCall, {
          tenantId,
          organizationId,
          spanId: span.id,
          agentRunId: run.id,
          toolName: toolCall.toolName,
          requestSummary: request.summary,
          requestArtifactKey: request.key,
          responseSummary: response.summary,
          responseArtifactKey: response.key,
          status: (toolCall.status ?? 'ok') as AgentToolCallStatus,
          latencyMs: toolCall.latencyMs ?? null,
          errorMessage: toolCall.errorMessage ?? null,
        }),
      )
      toolCallsAppended += 1
    }
  }
  await em.flush()

  return { runId: run.id, created, spansAppended: freshSpans.length, toolCallsAppended }
}

const MAX_CORRELATION_ID_LENGTH = 128

/**
 * Run-level facts the adapter reported in its manifest, written onto the run
 * columns. Fill-only: a value already stamped (by the runtime or an earlier
 * ingest batch) is never overwritten.
 */
function applyManifestRunFields(run: AgentRun, manifest: TraceIngest['manifest']): void {
  if (!manifest) return
  if (!run.definitionHash && manifest.definitionHash) {
    run.definitionHash = manifest.definitionHash.startsWith('sha256:')
      ? manifest.definitionHash
      : `sha256:${manifest.definitionHash}`
  }
  if (!run.correlationId && manifest.correlationId && manifest.correlationId.length <= MAX_CORRELATION_ID_LENGTH) {
    run.correlationId = manifest.correlationId
  }
}

function applyRunFields(run: AgentRun, payload: TraceIngest): void {
  if (payload.status) run.status = payload.status as AgentRunStatus
  if (payload.agentVersion !== undefined) run.agentVersion = payload.agentVersion
  if (payload.model !== undefined) run.model = payload.model
  if (payload.workflowInstanceId !== undefined) run.workflowInstanceId = payload.workflowInstanceId ?? null
  if (payload.stepId !== undefined) run.stepId = payload.stepId ?? null
  if (payload.proposalId !== undefined) run.proposalId = payload.proposalId ?? null
  if (payload.confidence !== undefined) run.confidence = payload.confidence
  if (payload.inputTokens !== undefined) run.inputTokens = payload.inputTokens
  if (payload.outputTokens !== undefined) run.outputTokens = payload.outputTokens
  if (payload.costMinor !== undefined) run.costMinor = payload.costMinor
  if (payload.currency !== undefined) run.currency = payload.currency
  if (payload.latencyMs !== undefined) run.latencyMs = payload.latencyMs
  if (payload.contextRouting !== undefined) run.contextRouting = capSummary(payload.contextRouting)
  // `output` is handled asynchronously in `ingestTrace` (offload path); see below.
  run.updatedAt = new Date()
}
