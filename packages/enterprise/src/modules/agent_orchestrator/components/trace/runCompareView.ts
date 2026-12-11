import { z } from 'zod'
import { findRunManifestView, type RunManifestView } from '../../lib/trace/runManifestView'
import { readLlmSpanMetadata } from '../../lib/trace/genAiAttributes'
import { formatCostMinor, formatDurationMs, type RunView, type SpanView } from '../types'
import { formatCostMicros } from './llmStepRows'
import type { LlmContentFetchState, LlmContentKind } from './llmStepContent'

export const RUN_COPY_SCHEMA = 'om.agent_run_trace.v1'
export const COMPARE_CANDIDATE_PAGE_SIZE = 25
export const CONTENT_FETCH_CONCURRENCY = 4

const uuidSchema = z.string().uuid()

const contentSideStatusSchema = z.enum([
  'ok',
  'expired',
  'unavailable',
  'encryption_unavailable',
  'not_captured',
  'forbidden',
])
export type CompareContentStatus = z.infer<typeof contentSideStatusSchema>

const outputSourceSchema = z.enum(['artifact', 'inline', 'none'])
export type CompareOutputSource = z.infer<typeof outputSourceSchema>

const fieldDiffSchema = z.object({ key: z.string(), left: z.unknown(), right: z.unknown() })
const textDiffSchema = z.object({
  changed: z.boolean(),
  truncated: z.boolean(),
  lines: z.array(z.object({ op: z.enum(['equal', 'added', 'removed']), text: z.string() })),
})
const jsonDiffSchema = z.object({
  changed: z.boolean(),
  truncated: z.boolean(),
  entries: z.array(
    z.object({
      path: z.string(),
      op: z.enum(['added', 'removed', 'changed']),
      left: z.unknown().optional(),
      right: z.unknown().optional(),
    }),
  ),
})

const guardrailSummarySchema = z.object({
  pass: z.number(),
  warn: z.number(),
  block: z.number(),
  total: z.number(),
})

const runMetricsSchema = z.object({
  durationMs: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cachedInputTokens: z.number().nullable(),
  reasoningTokens: z.number().nullable(),
  totalTokens: z.number().nullable(),
  costMinor: z.number().nullable(),
  costMicros: z.number().nullable(),
  currency: z.string().nullable(),
  llmSteps: z.number(),
  toolCalls: z.number(),
  guardrails: guardrailSummarySchema,
})

const runMetricsDeltaSchema = z.object({
  durationMs: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cachedInputTokens: z.number().nullable(),
  reasoningTokens: z.number().nullable(),
  totalTokens: z.number().nullable(),
  costMinor: z.number().nullable(),
  costMicros: z.number().nullable(),
  llmSteps: z.number(),
  toolCalls: z.number(),
  guardrails: guardrailSummarySchema,
})

const compareSideSchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  status: z.string(),
  model: z.string().nullable(),
  runtime: z.string().nullable(),
  step: z.number(),
  llmStepCount: z.number(),
  spanId: z.string().nullable(),
  spanName: z.string().nullable(),
  content: z.object({
    request: contentSideStatusSchema,
    response: contentSideStatusSchema,
  }),
  outputSource: outputSourceSchema,
})

const requestDiffSchema = z.object({
  systemPrompt: textDiffSchema,
  messages: jsonDiffSchema,
  tools: jsonDiffSchema,
})

const responseDiffSchema = z.object({
  text: textDiffSchema,
  toolCalls: jsonDiffSchema,
  object: jsonDiffSchema.optional(),
  finishReason: fieldDiffSchema.nullable(),
})

export const runCompareResultSchema = z.object({
  step: z.number(),
  content: z.enum(['included', 'forbidden']),
  left: compareSideSchema,
  right: compareSideSchema,
  metrics: z.object({
    left: runMetricsSchema,
    right: runMetricsSchema,
    delta: runMetricsDeltaSchema,
  }),
  diff: z.object({
    manifest: z.array(fieldDiffSchema),
    params: z.array(fieldDiffSchema),
    output: jsonDiffSchema,
    request: requestDiffSchema.optional(),
    response: responseDiffSchema.optional(),
  }),
})

export type RunCompareResult = z.infer<typeof runCompareResultSchema>
export type RunCompareSide = z.infer<typeof compareSideSchema>
export type CompareFieldDiff = z.infer<typeof fieldDiffSchema>
export type CompareTextDiff = z.infer<typeof textDiffSchema>
export type CompareJsonDiff = z.infer<typeof jsonDiffSchema>
export type CompareRequestDiff = z.infer<typeof requestDiffSchema>
export type CompareResponseDiff = z.infer<typeof responseDiffSchema>
export type CompareGuardrailSummary = z.infer<typeof guardrailSummarySchema>
export type CompareRunMetrics = z.infer<typeof runMetricsSchema>
export type CompareRunMetricsDelta = z.infer<typeof runMetricsDeltaSchema>

export function parseRunCompareResult(payload: unknown): RunCompareResult | null {
  const parsed = runCompareResultSchema.safeParse(payload)
  return parsed.success ? parsed.data : null
}

export type CompareCandidate = { id: string; createdAt: string | null; status: string | null; label: string }

export type CompareSubject = Pick<RunView, 'id' | 'agentId' | 'createdAt' | 'rerunOfRunId'>

function timeOf(value: string | null | undefined): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function parseRunUuid(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parsed = uuidSchema.safeParse(trimmed)
  return parsed.success ? parsed.data.toLowerCase() : null
}

export function buildCompareCandidatesUrl(subject: CompareSubject): string {
  const params = new URLSearchParams({
    agentId: subject.agentId,
    sortField: 'createdAt',
    sortDir: 'desc',
    pageSize: String(COMPARE_CANDIDATE_PAGE_SIZE),
  })
  return `/api/agent_orchestrator/runs?${params.toString()}`
}

export function buildCompareUrl(runId: string, otherRunId: string, step: number): string {
  const params = new URLSearchParams({ with: otherRunId, step: String(step) })
  return `/api/agent_orchestrator/runs/${encodeURIComponent(runId)}/compare?${params.toString()}`
}

export function candidateLabel(run: Pick<RunView, 'id' | 'externalRunId'>): string {
  return run.externalRunId ?? `RUN-${run.id.slice(0, 8)}`
}

export function recentRunCandidates(subject: CompareSubject, runs: readonly RunView[]): CompareCandidate[] {
  return runs
    .filter((run) => run.id !== subject.id && run.agentId === subject.agentId)
    .sort((first, second) => (timeOf(second.createdAt) ?? 0) - (timeOf(first.createdAt) ?? 0))
    .map((run) => ({ id: run.id, createdAt: run.createdAt, status: run.status, label: candidateLabel(run) }))
}

export function previousRunCandidates(subject: CompareSubject, runs: readonly RunView[]): CompareCandidate[] {
  const subjectTime = timeOf(subject.createdAt)
  return recentRunCandidates(subject, runs).filter((candidate) => {
    if (subjectTime === null) return true
    const runTime = timeOf(candidate.createdAt)
    return runTime !== null && runTime < subjectTime
  })
}

export function pickDefaultCompareTarget(
  subject: CompareSubject,
  candidates: readonly CompareCandidate[],
): string | null {
  if (subject.rerunOfRunId && subject.rerunOfRunId !== subject.id) return subject.rerunOfRunId
  const subjectTime = timeOf(subject.createdAt)
  if (subjectTime !== null) {
    const latestEarlier = candidates.find((candidate) => {
      const candidateTime = timeOf(candidate.createdAt)
      return candidateTime !== null && candidateTime < subjectTime
    })
    if (latestEarlier) return latestEarlier.id
  }
  return candidates[0]?.id ?? null
}

export function countLlmSteps(spans: readonly SpanView[]): number {
  return spans.filter((span) => span.kind === 'llm').length
}

export function formatSignedCountDelta(delta: number | null, locale?: string): string | null {
  if (delta === null || !Number.isFinite(delta)) return null
  if (delta === 0) return '0'
  const formatted = new Intl.NumberFormat(locale).format(Math.abs(delta))
  return delta > 0 ? `+${formatted}` : `-${formatted}`
}

export function formatSignedDurationDelta(deltaMs: number | null): string | null {
  if (deltaMs === null || !Number.isFinite(deltaMs)) return null
  if (deltaMs === 0) return '0 ms'
  const magnitude = formatDurationMs(Math.abs(deltaMs)) ?? `${Math.abs(deltaMs)} ms`
  return deltaMs > 0 ? `+${magnitude}` : `-${magnitude}`
}

export function formatMetricsCost(metrics: CompareRunMetrics, locale?: string): string | null {
  if (metrics.costMicros !== null) {
    return formatCostMicros(metrics.costMicros, metrics.currency ?? 'USD', locale)
  }
  return formatCostMinor(metrics.costMinor, metrics.currency)
}

export function formatSignedCostDelta(
  left: CompareRunMetrics,
  right: CompareRunMetrics,
  delta: CompareRunMetricsDelta,
  locale?: string,
): string | null {
  const currency = left.currency ?? right.currency ?? 'USD'
  if (delta.costMicros !== null) {
    if (delta.costMicros === 0) return formatCostMicros(0, currency, locale)
    const sign = delta.costMicros > 0 ? '+' : '-'
    return `${sign}${formatCostMicros(Math.abs(delta.costMicros), currency, locale)}`
  }
  if (delta.costMinor !== null) {
    if (delta.costMinor === 0) return formatCostMinor(0, currency)
    const sign = delta.costMinor > 0 ? '+' : '-'
    return `${sign}${formatCostMinor(Math.abs(delta.costMinor), currency)}`
  }
  return null
}

export type RunMetadataCopy = {
  schema: typeof RUN_COPY_SCHEMA
  run: RunView
  manifest: RunManifestView | null
  spans: SpanView[]
}

export type CopiedContentSide = { status: LlmContentFetchState['status'] | 'not_captured'; payload?: unknown }

export type CopiedLlmContent = {
  spanId: string
  step: number
  request: CopiedContentSide
  response: CopiedContentSide
}

export type RunContentCopy = RunMetadataCopy & { content: CopiedLlmContent[] }

export function buildRunMetadataCopy(run: RunView, spans: readonly SpanView[]): RunMetadataCopy {
  return { schema: RUN_COPY_SCHEMA, run, manifest: findRunManifestView(spans), spans: [...spans] }
}

export type LlmContentKeys = { spanId: string; step: number; request: string | null; response: string | null }

export function listLlmContentKeys(spans: readonly SpanView[]): LlmContentKeys[] {
  return spans
    .filter((span) => span.kind === 'llm')
    .sort((first, second) => first.sequence - second.sequence)
    .map((span, index) => {
      const metadata = readLlmSpanMetadata(span.attributes)
      return {
        spanId: span.id,
        step: index + 1,
        request: metadata.contentRequestKey ?? null,
        response: metadata.contentResponseKey ?? null,
      }
    })
}

export async function mapWithConcurrency<Input, Output>(
  items: readonly Input[],
  limit: number,
  worker: (item: Input) => Promise<Output>,
): Promise<Output[]> {
  const results = new Array<Output>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current])
    }
  })
  await Promise.all(runners)
  return results
}

export type ArtifactFetcher = (kind: LlmContentKind, key: string) => Promise<LlmContentFetchState>

function toCopiedSide(state: LlmContentFetchState): CopiedContentSide {
  return state.status === 'ok' ? { status: 'ok', payload: state.payload } : { status: state.status }
}

async function readSide(fetcher: ArtifactFetcher, kind: LlmContentKind, key: string | null): Promise<CopiedContentSide> {
  if (!key) return { status: 'not_captured' }
  try {
    return toCopiedSide(await fetcher(kind, key))
  } catch {
    return { status: 'error' }
  }
}

export async function collectRunContent(
  spans: readonly SpanView[],
  fetcher: ArtifactFetcher,
  concurrency: number = CONTENT_FETCH_CONCURRENCY,
): Promise<CopiedLlmContent[]> {
  const keys = listLlmContentKeys(spans)
  const tasks = keys.flatMap((entry) => [
    { entry, kind: 'llm_request' as const, key: entry.request },
    { entry, kind: 'llm_response' as const, key: entry.response },
  ])
  const sides = await mapWithConcurrency(tasks, concurrency, (task) => readSide(fetcher, task.kind, task.key))
  return keys.map((entry, index) => ({
    spanId: entry.spanId,
    step: entry.step,
    request: sides[index * 2],
    response: sides[index * 2 + 1],
  }))
}

export function formatDiffValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
