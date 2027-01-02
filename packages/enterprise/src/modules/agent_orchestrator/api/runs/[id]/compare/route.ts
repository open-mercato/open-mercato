import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  CurrencyNotResolvedError,
  moneyInputSchema,
  resolveCurrency,
  serializeMoney,
  type Currency,
} from '@open-mercato/shared/lib/money'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveRequestOrganizationId } from '../../../../lib/requestOrganization'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentGuardrailCheck, AgentRun, AgentSpan, AgentToolCall } from '../../../../data/entities'
import { ARTIFACT_REFS, readArtifact } from '../../../../lib/trace/artifactStore'
import { readTraceCapturePolicy } from '../../../../lib/trace/capturePolicy'
import {
  readTraceContentArtifact,
  traceContentActorFromAuth,
} from '../../../../lib/trace/contentArtifactAccess'
import { createRunContentViewer, readRunOwnershipFacts, resolveRunContentAccess } from '../../../../lib/access/runContentAccess'
import { contentRedactedSchema, redactRunSpan } from '../../../../lib/access/runContentRedaction'
import { readLlmSpanMetadata, type LlmSpanMetadata } from '../../../../lib/trace/genAiAttributes'
import { findRunManifestView, type RunManifestView } from '../../../../lib/trace/runManifestView'
import {
  collectRunCostCurrencyCodes,
  diffFinalOutput,
  diffManifests,
  diffRequestContent,
  diffRequestParams,
  diffResponseContent,
  diffRunMetrics,
  summarizeRunMetrics,
  type RequestContentDiff,
  type ResponseContentDiff,
  type RunCompareMetrics,
} from '../../../../lib/trace/runCompare'

const logger = createLogger('agent_orchestrator').child({ component: 'run-compare-route' })

/**
 * Side-by-side diff of two agent runs and one model call (`step`, the n-th `llm`
 * span by sequence): run-level metrics & economics delta, run-manifest and request
 * parameters on `trace.view`; the final output JSON-path diff when the caller may
 * view the content of both runs (started them or holds `trace.view_content`); and
 * captured `llm_request` and `llm_response` diffs for `trace.view_content` only. Both runs must be in the caller's tenant and
 * organization (404 otherwise); each run's spans, artifacts and content are read
 * in that run's own scope, and every content read is access-logged.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.trace.view'] },
}

const idSchema = z.string().uuid()

export const querySchema = z.object({
  with: z.string().uuid(),
  step: z.coerce.number().int().min(0).max(10_000).default(0),
})

const errorSchema = z.object({ error: z.string() })

const contentSideStatusSchema = z.enum([
  'ok',
  'expired',
  'unavailable',
  'encryption_unavailable',
  'not_captured',
  'forbidden',
])
type ContentSideStatus = z.infer<typeof contentSideStatusSchema>

const outputSourceSchema = z.enum(['artifact', 'inline', 'none'])
type OutputSource = z.infer<typeof outputSourceSchema>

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
  cost: moneyInputSchema.nullable(),
  llmSteps: z.number(),
  toolCalls: z.number(),
  guardrails: guardrailSummarySchema,
})

const runMetricsDeltaSchema = runMetricsSchema

const stepSummarySchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  status: z.string(),
  model: z.string().nullable(),
  runtime: z.string().nullable(),
  step: z.number(),
  llmStepCount: z.number(),
  spanId: z.string().nullable(),
  spanName: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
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

export const responseSchema = z.object({
  step: z.number(),
  content: z.enum(['included', 'forbidden']),
  contentRedacted: contentRedactedSchema,
  left: stepSummarySchema,
  right: stepSummarySchema,
  metrics: z.object({
    left: runMetricsSchema,
    right: runMetricsSchema,
    delta: runMetricsDeltaSchema,
  }),
  diff: z.object({
    manifest: z.array(fieldDiffSchema),
    params: z.array(fieldDiffSchema),
    output: jsonDiffSchema.nullable(),
    request: requestDiffSchema.optional(),
    response: responseDiffSchema.optional(),
  }),
})

type RouteContext = { params: Promise<{ id: string }> }

type LoadedSide = {
  run: AgentRun
  manifest: RunManifestView | null
  llmSpans: AgentSpan[]
  stepSpan: AgentSpan | null
  stepMetadata: LlmSpanMetadata | null
  metrics: RunCompareMetrics
}

type ContentSide = { status: ContentSideStatus; payload: unknown }
type ContentKind = 'llm_request' | 'llm_response'
type ResolvedOutput = { value: unknown; source: OutputSource }

async function loadRun(
  em: EntityManager,
  auth: Exclude<AuthContext, null> & { tenantId: string },
  organizationId: string | null,
  runId: string,
): Promise<AgentRun | null> {
  return findOneWithDecryption(
    em,
    AgentRun,
    { id: runId, tenantId: auth.tenantId, organizationId: organizationId ?? undefined, deletedAt: null },
    undefined,
    { tenantId: auth.tenantId, organizationId },
  )
}

async function resolveRunCurrencies(
  container: AwilixContainer,
  run: AgentRun,
  llmMetadata: ReadonlyArray<LlmSpanMetadata>,
): Promise<ReadonlyMap<string, Currency>> {
  const codes = collectRunCostCurrencyCodes(run, llmMetadata)
  if (codes.length === 0) return new Map()
  const resolved = await Promise.all(
    codes.map(async (code): Promise<[string, Currency] | null> => {
      try {
        const currency = await resolveCurrency(container, {
          code,
          tenantId: run.tenantId,
          organizationId: run.organizationId,
        })
        return [code, currency]
      } catch (error) {
        if (error instanceof CurrencyNotResolvedError) {
          if (error.cause) {
            logger.warn('Currency lookup failed during run compare', { err: error.cause, code, runId: run.id })
            getTelemetryRuntime()?.reportError(error.cause, {
              module: 'agent_orchestrator',
              code: 'agent_orchestrator.run_compare_currency_lookup_failed',
              attributes: { currencyCode: code, runId: run.id },
            })
          }
          return null
        }
        throw error
      }
    }),
  )
  return new Map(resolved.filter((entry): entry is [string, Currency] => entry !== null))
}

function serializeRunMetrics(metrics: RunCompareMetrics) {
  return {
    ...metrics,
    cost: metrics.cost ? serializeMoney(metrics.cost) : null,
  }
}

async function loadSide(container: AwilixContainer, em: EntityManager, run: AgentRun, step: number): Promise<LoadedSide> {
  const runScope = { tenantId: run.tenantId, organizationId: run.organizationId }
  const [spans, toolCalls, guardrailChecks] = await Promise.all([
    findWithDecryption(
      em,
      AgentSpan,
      { agentRunId: run.id, ...runScope },
      { orderBy: { sequence: 'asc' } },
      runScope,
    ),
    findWithDecryption(
      em,
      AgentToolCall,
      { agentRunId: run.id, ...runScope },
      { fields: ['id'] },
      runScope,
    ),
    findWithDecryption(
      em,
      AgentGuardrailCheck,
      { agentRunId: run.id, ...runScope },
      { fields: ['id', 'result'] },
      runScope,
    ),
  ])
  const llmSpans = spans.filter((span) => span.kind === 'llm')
  const llmMetadata = llmSpans.map((span) => readLlmSpanMetadata(span.attributes))
  const currencies = await resolveRunCurrencies(container, run, llmMetadata)
  const stepSpan = llmSpans[step] ?? null
  return {
    run,
    manifest: findRunManifestView(spans),
    llmSpans,
    stepSpan,
    stepMetadata: llmMetadata[step] ?? null,
    metrics: summarizeRunMetrics({
      run,
      spans,
      llmMetadata,
      currencies,
      toolCallCount: toolCalls.length,
      guardrailChecks,
    }),
  }
}

async function resolveFinalOutput(container: AwilixContainer, side: LoadedSide): Promise<ResolvedOutput> {
  const artifactKey = side.run.outputArtifactKey
  if (artifactKey) {
    const scope = { tenantId: side.run.tenantId, organizationId: side.run.organizationId }
    const result = await readArtifact(container, scope, ARTIFACT_REFS.runOutput, artifactKey)
    if (result.status === 'ok') return { value: result.value, source: 'artifact' }
  }
  if (side.run.output !== null && side.run.output !== undefined) {
    return { value: side.run.output, source: 'inline' }
  }
  return { value: null, source: 'none' }
}

async function readSideContent(
  container: AwilixContainer,
  auth: Exclude<AuthContext, null>,
  side: LoadedSide,
  kind: ContentKind,
  retentionDays: number,
): Promise<ContentSide> {
  const key = kind === 'llm_request' ? side.stepMetadata?.contentRequestKey : side.stepMetadata?.contentResponseKey
  if (!key) {
    const encryptionUnavailable = side.stepMetadata?.contentStatus === 'encryption_unavailable'
    return { status: encryptionUnavailable ? 'encryption_unavailable' : 'not_captured', payload: null }
  }
  const ref = kind === 'llm_request' ? ARTIFACT_REFS.llmRequest : ARTIFACT_REFS.llmResponse
  const result = await readTraceContentArtifact(container, {
    scope: { tenantId: side.run.tenantId, organizationId: side.run.organizationId },
    runId: side.run.id,
    kind,
    ref,
    key,
    retentionDays,
    actor: traceContentActorFromAuth(auth),
  })
  if (result.status === 'ok') return { status: 'ok', payload: result.value }
  return { status: result.status, payload: null }
}

function toStepSummary(
  side: LoadedSide,
  step: number,
  content: { request: ContentSideStatus; response: ContentSideStatus },
  outputSource: OutputSource,
  metadata: LlmSpanMetadata | null,
) {
  return {
    runId: side.run.id,
    agentId: side.run.agentId,
    status: side.run.status,
    model: side.run.model ?? null,
    runtime: side.run.runtime ?? null,
    step,
    llmStepCount: side.llmSpans.length,
    spanId: side.stepSpan?.id ?? null,
    spanName: side.stepSpan?.name ?? null,
    metadata,
    content,
    outputSource,
  }
}

type BothSidesContent = {
  leftRequest: ContentSide
  rightRequest: ContentSide
  leftResponse: ContentSide
  rightResponse: ContentSide
}

async function readBothSidesContent(
  container: AwilixContainer,
  auth: Exclude<AuthContext, null> & { tenantId: string },
  left: LoadedSide,
  right: LoadedSide,
): Promise<BothSidesContent> {
  const { policy } = await readTraceCapturePolicy(container, auth.tenantId)
  const [leftRequest, rightRequest, leftResponse, rightResponse] = await Promise.all([
    readSideContent(container, auth, left, 'llm_request', policy.retentionDays),
    readSideContent(container, auth, right, 'llm_request', policy.retentionDays),
    readSideContent(container, auth, left, 'llm_response', policy.retentionDays),
    readSideContent(container, auth, right, 'llm_response', policy.retentionDays),
  ])
  return { leftRequest, rightRequest, leftResponse, rightResponse }
}

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const scopedAuth = { ...auth, tenantId: auth.tenantId }

  const { id } = await ctx.params
  const parsedId = idSchema.safeParse(id)
  if (!parsedId.success) return NextResponse.json({ error: 'Run not found' }, { status: 404 })

  const url = new URL(req.url)
  const parsedQuery = querySchema.safeParse({
    with: url.searchParams.get('with') ?? undefined,
    step: url.searchParams.get('step') ?? undefined,
  })
  if (!parsedQuery.success) return NextResponse.json({ error: 'Invalid compare request' }, { status: 422 })
  const { with: otherRunId, step } = parsedQuery.data

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  const em = (container.resolve('em') as EntityManager).fork()

  const [leftRun, rightRun] = await Promise.all([
    loadRun(em, scopedAuth, organizationId, parsedId.data),
    loadRun(em, scopedAuth, organizationId, otherRunId),
  ])
  if (!leftRun || !rightRun) return NextResponse.json({ error: 'Run not found' }, { status: 404 })

  const [left, right] = await Promise.all([loadSide(container, em, leftRun, step), loadSide(container, em, rightRun, step)])

  const viewer = createRunContentViewer(container, auth, auth.tenantId)
  const [canViewLeftContent, canViewRightContent, visibleRunIds] = await Promise.all([
    viewer.holdsContentFeature(leftRun.organizationId),
    viewer.holdsContentFeature(rightRun.organizationId),
    resolveRunContentAccess(em, viewer, [readRunOwnershipFacts(leftRun), readRunOwnershipFacts(rightRun)]),
  ])
  const canViewContent = canViewLeftContent && canViewRightContent
  // A diff quotes both sides, so one hidden run hides it.
  const outputVisible = visibleRunIds.has(leftRun.id) && visibleRunIds.has(rightRun.id)
  const publicMetadata = (side: LoadedSide): LlmSpanMetadata | null =>
    side.stepSpan
      ? readLlmSpanMetadata(redactRunSpan(side.stepSpan, visibleRunIds.has(side.run.id)).attributes)
      : null
  const leftMetadata = publicMetadata(left)
  const rightMetadata = publicMetadata(right)
  const hiddenOutput: ResolvedOutput = { value: null, source: 'none' }
  const forbidden: ContentSide = { status: 'forbidden', payload: null }
  const [contentSides, leftOutput, rightOutput] = await Promise.all([
    canViewContent
      ? readBothSidesContent(container, scopedAuth, left, right)
      : Promise.resolve<BothSidesContent>({
          leftRequest: forbidden,
          rightRequest: forbidden,
          leftResponse: forbidden,
          rightResponse: forbidden,
        }),
    outputVisible ? resolveFinalOutput(container, left) : hiddenOutput,
    outputVisible ? resolveFinalOutput(container, right) : hiddenOutput,
  ])

  const requestDiff: RequestContentDiff | undefined =
    contentSides.leftRequest.status === 'ok' && contentSides.rightRequest.status === 'ok'
      ? diffRequestContent(contentSides.leftRequest.payload, contentSides.rightRequest.payload)
      : undefined
  const responseDiff: ResponseContentDiff | undefined =
    contentSides.leftResponse.status === 'ok' && contentSides.rightResponse.status === 'ok'
      ? diffResponseContent(contentSides.leftResponse.payload, contentSides.rightResponse.payload)
      : undefined

  return NextResponse.json({
    step,
    content: canViewContent ? 'included' : 'forbidden',
    contentRedacted: !outputVisible,
    left: toStepSummary(
      left,
      step,
      { request: contentSides.leftRequest.status, response: contentSides.leftResponse.status },
      leftOutput.source,
      leftMetadata,
    ),
    right: toStepSummary(
      right,
      step,
      { request: contentSides.rightRequest.status, response: contentSides.rightResponse.status },
      rightOutput.source,
      rightMetadata,
    ),
    metrics: {
      left: serializeRunMetrics(left.metrics),
      right: serializeRunMetrics(right.metrics),
      delta: serializeRunMetrics(diffRunMetrics(left.metrics, right.metrics)),
    },
    diff: {
      manifest: diffManifests(left, right),
      params: diffRequestParams(leftMetadata, rightMetadata),
      output: outputVisible ? diffFinalOutput(leftOutput.value, rightOutput.value) : null,
      ...(requestDiff ? { request: requestDiff } : {}),
      ...(responseDiff ? { response: responseDiff } : {}),
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Compare two agent runs and one model call side by side',
  methods: {
    GET: {
      summary: 'Diff run metrics, manifest, request parameters, final output and captured request/response content of two runs',
      description:
        '`step` selects the n-th `llm` span (0-based, by sequence) of each run. Under `agent_orchestrator.trace.view`, returns run-level `metrics` (`left`, `right`, `delta` covering duration, tokens, shared Money `cost` `{ amount, currencyCode }` or `null` when unavailable/incomparable, LLM steps, tool calls and guardrails), `diff.manifest` (run facts from the `agent_runs` columns — `definition_hash`, `entry_point`, `channel`, `correlation_id`, `invoker_kind`, `capture_level` — plus `run.manifest` diagnostics) and `diff.params` (`gen_ai.request.*`). When the caller started both runs or holds `agent_orchestrator.trace.view_content`, `diff.output` is the structural JSON-path diff of the final outputs (offloaded S3 output artifacts with fallback to inline `run.output`); otherwise it is null, `contentRedacted` is true and `outputSource` is `none`. With `agent_orchestrator.trace.view_content`, captured `llm_request` and `llm_response` artifacts of each side are read (and access-logged) and, when both sides are available, `diff.request` (`systemPrompt`, `messages`, `tools`) and `diff.response` (`text`, `toolCalls`, optional `object`, `finishReason`) are included; diffs are bounded and flag `truncated`. Without it `content` is `forbidden` and per-side `content.request`/`content.response` report `forbidden`. Each content side status is `ok`, `expired`, `unavailable`, `encryption_unavailable`, `not_captured` or `forbidden`. Both runs must belong to the caller organization (404 otherwise).',
      query: querySchema,
      responses: [{ status: 200, description: 'Run comparison', schema: responseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.trace.view', schema: errorSchema },
        { status: 404, description: 'Either run is not found in the caller scope', schema: errorSchema },
        { status: 422, description: 'Invalid compare request', schema: errorSchema },
      ],
    },
  },
}
