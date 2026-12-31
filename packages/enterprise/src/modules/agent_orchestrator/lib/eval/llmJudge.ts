import { generateObject } from 'ai'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  createMoney,
  CurrencyNotResolvedError,
  divideMoney,
  moneyInputSchema,
  multiplyMoney,
  resolveCurrency,
  serializeMoney,
  snapshotMoney,
  type Money,
} from '@open-mercato/shared/lib/money'
import { createModelFactory } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import { AgentRun, AgentSpan, AgentEvalAssertion, AgentEvalResult } from '../../data/entities'
import {
  aggregateScores,
  buildJudgePrompt,
  buildVerdictSchema,
  meetsThreshold,
  scoreVerdict,
  type JudgeRubric,
} from './judgeRubric'
import { withRuntimeAuditWrite } from '../identity/agentWriteScope'
import { resolveEffectiveAssertions, type EvalCaseAssertionRef } from './assertionResolution'
import { collectRubricRefs, ensureRubricLibrary, resolveJudgeRubric, type JudgeRubricResolution } from './rubrics'
import { normalizeAiSdkUsage } from '../pricing/usageNormalizer'
import { resolvePriceSchedule, resolveStaticPriceSchedule } from '../pricing/priceResolver'
import { computeCost, sumCostBreakdowns } from '../pricing/costCalculator'
import type { CostBreakdown, NormalizedUsage, PriceSchedule } from '../pricing/types'
import { GEN_AI_ATTRIBUTES, GEN_AI_OPERATIONS, OM_EVAL_ATTRIBUTES, OM_LLM_ATTRIBUTES } from '../trace/genAiAttributes'

export const judgeTelemetrySchema = z.object({
  model: z.string(),
  provider: z.string().nullable().optional(),
  samples: z.number().int().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cost: moneyInputSchema.nullable(),
  pricingSource: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative(),
})
export type JudgeTelemetry = Omit<z.infer<typeof judgeTelemetrySchema>, 'cost'> & { cost: Money | null }

export const judgeVerdictSchema = z.object({
  /** `null` means the judge skipped — excluded from aggregation, never a failure. */
  passed: z.boolean().nullable(),
  score: z.number().min(0).max(1).nullable(),
  feedback: z.string().default(''),
  telemetry: judgeTelemetrySchema.optional(),
})
export type JudgeVerdict = Omit<z.infer<typeof judgeVerdictSchema>, 'telemetry'> & { telemetry?: JudgeTelemetry }

export function serializeJudgeVerdict(verdict: JudgeVerdict): z.infer<typeof judgeVerdictSchema> {
  const { telemetry, ...result } = verdict
  if (!telemetry) return result
  return {
    ...result,
    telemetry: {
      ...telemetry,
      cost: telemetry.cost ? serializeMoney(telemetry.cost) : null,
    },
  }
}

async function resolveJudgeCost(
  container: AwilixContainer,
  scope: { tenantId: string; organizationId: string } | undefined,
  breakdown: CostBreakdown | null,
): Promise<Money | null> {
  if (!scope || !breakdown || !Number.isSafeInteger(breakdown.totalMicros)) return null
  try {
    const currency = await resolveCurrency(container, { code: breakdown.currency, ...scope })
    return divideMoney(createMoney(String(breakdown.totalMicros), currency), '1000000', {
      decimalPlaces: 6,
      mode: 'halfEven',
    })
  } catch (error) {
    if (!(error instanceof CurrencyNotResolvedError)) throw error
    getTelemetryRuntime()?.reportError(new Error(error.name), {
      module: 'agent_orchestrator',
      code: 'llm_judge_currency_unresolved',
    })
    return null
  }
}

/**
 * Scores one run output against one assertion rubric. Injectable so the worker is
 * testable without a model. `rubric` is the normalized structured rubric; the
 * legacy free-text form is lifted into a binary rubric by `normalizeJudgeRubric`.
 */
export type JudgeFn = (args: {
  rubric: JudgeRubric
  runOutput: unknown
  expected?: unknown
  runInput?: unknown
}) => Promise<JudgeVerdict>

function tryResolveEntityManager(container: AwilixContainer | null | undefined): EntityManager | null {
  if (!container || typeof container.resolve !== 'function') return null
  try {
    const resolved = container.resolve<EntityManager>('em')
    return resolved && typeof resolved.find === 'function' ? resolved : null
  } catch {
    return null
  }
}

async function resolveJudgePriceSchedule(
  container: AwilixContainer | null | undefined,
  model: string,
  provider: string | null,
  scope?: { tenantId: string; organizationId: string },
): Promise<PriceSchedule | null> {
  const em = tryResolveEntityManager(container)
  if (em) {
    try {
      return await resolvePriceSchedule(em, {
        model,
        provider,
        ...(scope ? { tenantId: scope.tenantId, organizationId: scope.organizationId } : {}),
      })
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'unknown'
      getTelemetryRuntime()?.reportError(new Error(errorName), {
        module: 'agent_orchestrator',
        code: 'llm_judge_price_resolve_failed',
        attributes: { model, provider: provider ?? 'unknown' },
      })
      return resolveStaticPriceSchedule({ model, provider })
    }
  }
  return resolveStaticPriceSchedule({ model, provider })
}

/**
 * The production judge: resolve a model via the shared factory and score with the
 * Vercel AI SDK in object mode. Throws if no provider is configured — the worker
 * treats that as best-effort (llm_judge is warn-only and never blocks production).
 */
export function createModelJudge(
  container: AwilixContainer,
  scope?: { tenantId: string; organizationId: string },
): JudgeFn {
  return async ({ rubric, runOutput, expected, runInput }) => {
    const resolution = createModelFactory(container).resolveModel({
      moduleId: 'agent_orchestrator',
      ...(rubric.model ? { callerOverride: rubric.model } : {}),
    })

    const schema = buildVerdictSchema(rubric)
    const prompt = buildJudgePrompt(rubric, runOutput, expected ?? null, rubric.includeInput ? runInput : undefined)

    // Repeat sampling MEASURES variance rather than assuming it away. Inspect's
    // guidance is temperature 0 AND a seed AND multiple epochs — a seed alone
    // buys no reproducibility guarantee from any provider.
    const startedAt = Date.now()
    const scores: Array<number | null> = []
    const sampleUsages: NormalizedUsage[] = []
    let responseModel = resolution.modelId
    const provider = resolution.providerId ?? null
    let inputTokens = 0
    let outputTokens = 0
    let reasoningTokens = 0
    let cachedInputTokens = 0
    let lastReasoning = ''
    for (let sample = 0; sample < rubric.samples; sample += 1) {
      const result = await generateObject({
        model: resolution.model as Parameters<typeof generateObject>[0]['model'],
        ...(resolution.download ? { experimental_download: resolution.download } : {}),
        schema,
        prompt,
        temperature: rubric.temperature,
        ...(rubric.seed !== undefined ? { seed: rubric.seed + sample } : {}),
      })
      const { object, usage, response } = result ?? {}
      if (typeof response?.modelId === 'string' && response.modelId.trim().length > 0) {
        responseModel = response.modelId.trim()
      }
      const normalized = normalizeAiSdkUsage(usage)
      if (normalized) {
        sampleUsages.push(normalized)
        inputTokens += Math.round(normalized.promptTotal)
        outputTokens += Math.round(normalized.output + normalized.reasoning + normalized.outputAudio)
        reasoningTokens += Math.round(normalized.reasoning)
        cachedInputTokens += Math.round(normalized.cacheRead)
      }
      const verdict = object as Record<string, unknown>
      if (typeof verdict.reasoning === 'string') lastReasoning = verdict.reasoning
      scores.push(scoreVerdict(rubric, verdict))
    }

    const schedule =
      sampleUsages.length > 0
        ? await resolveJudgePriceSchedule(container, responseModel, provider, scope)
        : null
    const breakdowns: CostBreakdown[] = []
    if (schedule) {
      for (const sampleUsage of sampleUsages) {
        const part = computeCost(sampleUsage, schedule)
        if (part) breakdowns.push(part)
      }
    }
    const totalBreakdown =
      breakdowns.length > 0 && breakdowns.length === sampleUsages.length
        ? sumCostBreakdowns(breakdowns)
        : null
    const durationMs = Math.max(0, Date.now() - startedAt)
    const telemetry: JudgeTelemetry = {
      model: responseModel,
      provider,
      samples: rubric.samples,
      inputTokens,
      outputTokens,
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
      cost: await resolveJudgeCost(container, scope, totalBreakdown),
      pricingSource: totalBreakdown ? totalBreakdown.source : null,
      durationMs,
    }

    const score = aggregateScores(rubric, scores)
    // A judge that skipped every sample yields no verdict — recorded as SKIPPED
    // rather than as a failure.
    if (score === null) return { passed: null, score: null, feedback: lastReasoning, telemetry }
    return { passed: meetsThreshold(rubric, score), score, feedback: lastReasoning, telemetry }
  }
}

function rubricFor(agentId: string, assertion: AgentEvalAssertion, config: unknown): JudgeRubricResolution {
  return resolveJudgeRubric(config, { agentId, fallbackText: assertion.description?.trim() || assertion.title })
}

export type RunLlmJudgeResult = { judged: number; skipped: number }

export type JudgeRecordedVerdict = {
  assertionId: string
  assertionKey: string
  severity: 'gate' | 'warn'
  passed: boolean | null
  score: number | null
}

/**
 * Decides whether a judge verdict may gate. A human reads a MANUAL workbench run,
 * so a rubric can decide pass/fail there; CI and online ingest pass `false` so the
 * gate tier stays deterministic and promotion reproducible. One scorer set, one
 * result shape, two policies — not two judge implementations.
 */
export type GatePolicy = { judgeMayGate: boolean }

/**
 * Ties a judge pass to one replayed eval case run. Present only on the eval plane:
 * the results carry `evalCaseRunId` so the suite aggregate sees them, the judge
 * receives the case's `expected`, and the case's assertion refs decide which judge
 * assertions apply. Absent on the online plane, where behaviour is unchanged.
 */
export type FrozenJudgeAssertion = {
  id: string
  key: string
  severity: 'gate' | 'warn'
  rubric: JudgeRubric | null
  /** Recorded as `evidence.reason` when `rubric` is null; defaults to `invalid_config`. */
  skipReason?: 'invalid_config' | 'unknown_rubric'
}

export type JudgeCaseLinkage = {
  evalCaseRunId: string
  expected?: unknown
  assertions?: ReadonlyArray<EvalCaseAssertionRef>
  /**
   * Judge assertions frozen in the suite's eval-set manifest. When present they
   * replace the live `AgentEvalAssertion` rows, so a replay scores against the
   * rubrics the dataset was pinned with rather than whatever is stored today.
   */
  frozenAssertions?: ReadonlyArray<FrozenJudgeAssertion>
  /**
   * Optional callback invoked for each persisted judge verdict with its
   * effective severity (`'gate'` only when `policy.judgeMayGate` is true and
   * the assertion itself is `'gate'`). Used by eval replay to incorporate
   * gating judge verdicts into the case run's final status and score.
   */
  onVerdict?: (verdict: JudgeRecordedVerdict) => void
}

async function liveJudgeTargets(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  agentId: string,
  linkage: JudgeCaseLinkage | undefined,
): Promise<FrozenJudgeAssertion[]> {
  const assertions = await em.find(AgentEvalAssertion, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    type: 'llm_judge',
    deletedAt: null,
    appliesTo: { $in: [agentId, '*'] },
  })
  if (!assertions.length) return []
  const entries = resolveEffectiveAssertions(assertions, linkage?.assertions ?? []).map((entry) => ({
    assertion: entry.assertion,
    config: entry.config,
    configError: Boolean(entry.configError),
  }))
  if (!entries.length) return []
  await ensureRubricLibrary(collectRubricRefs(entries.map((entry) => entry.config)))
  return entries.map(({ assertion, config, configError }): FrozenJudgeAssertion => {
    const base = { id: assertion.id, key: assertion.key, severity: assertion.severity }
    if (configError) return { ...base, rubric: null }
    const resolution = rubricFor(agentId, assertion, config)
    return resolution.ok ? { ...base, rubric: resolution.rubric } : { ...base, rubric: null, skipReason: resolution.reason }
  })
}

function buildJudgeEvidence(verdict: JudgeVerdict): Record<string, unknown> {
  const evidence: Record<string, unknown> = { feedback: verdict.feedback }
  if (verdict.telemetry) {
    evidence.usage = {
      model: verdict.telemetry.model,
      ...(verdict.telemetry.provider ? { provider: verdict.telemetry.provider } : {}),
      samples: verdict.telemetry.samples,
      inputTokens: verdict.telemetry.inputTokens,
      outputTokens: verdict.telemetry.outputTokens,
      ...(verdict.telemetry.reasoningTokens != null ? { reasoningTokens: verdict.telemetry.reasoningTokens } : {}),
      ...(verdict.telemetry.cachedInputTokens != null ? { cachedInputTokens: verdict.telemetry.cachedInputTokens } : {}),
      durationMs: verdict.telemetry.durationMs,
    }
    if (verdict.telemetry.cost) {
      evidence.cost = {
        ...snapshotMoney(verdict.telemetry.cost),
        ...(verdict.telemetry.pricingSource ? { pricingSource: verdict.telemetry.pricingSource } : {}),
      }
    }
  }
  return evidence
}

function buildJudgeSpanAttributes(
  verdict: JudgeVerdict & { telemetry: JudgeTelemetry },
  rubric: JudgeRubric,
  assertionKey: string,
): Record<string, unknown> {
  const { telemetry } = verdict
  const attributes: Record<string, unknown> = {
    [GEN_AI_ATTRIBUTES.operationName]: GEN_AI_OPERATIONS.chat,
    [GEN_AI_ATTRIBUTES.requestModel]: rubric.model ?? telemetry.model,
    [GEN_AI_ATTRIBUTES.responseModel]: telemetry.model,
    [GEN_AI_ATTRIBUTES.usageInputTokens]: telemetry.inputTokens,
    [GEN_AI_ATTRIBUTES.usageOutputTokens]: telemetry.outputTokens,
    [GEN_AI_ATTRIBUTES.evaluationName]: assertionKey,
    [OM_LLM_ATTRIBUTES.stepKind]: 'llm_judge',
    [OM_EVAL_ATTRIBUTES.assertionKey]: assertionKey,
    [OM_EVAL_ATTRIBUTES.samples]: telemetry.samples,
    [OM_LLM_ATTRIBUTES.latencyMs]: telemetry.durationMs,
  }
  if (telemetry.provider) attributes[GEN_AI_ATTRIBUTES.providerName] = telemetry.provider
  if (telemetry.reasoningTokens != null && telemetry.reasoningTokens > 0) {
    attributes[GEN_AI_ATTRIBUTES.usageReasoningOutputTokens] = telemetry.reasoningTokens
  }
  if (telemetry.cachedInputTokens != null && telemetry.cachedInputTokens > 0) {
    attributes[GEN_AI_ATTRIBUTES.usageCacheReadInputTokens] = telemetry.cachedInputTokens
  }
  if (verdict.score != null) {
    attributes[GEN_AI_ATTRIBUTES.evaluationScoreValue] = verdict.score
  }
  if (telemetry.cost) {
    attributes[OM_LLM_ATTRIBUTES.costMicros] = multiplyMoney(telemetry.cost, '1000000').amount.toNumber()
    attributes[OM_LLM_ATTRIBUTES.costCurrency] = telemetry.cost.currency.code
  }
  if (telemetry.pricingSource) {
    attributes[OM_LLM_ATTRIBUTES.costPricingSource] = telemetry.pricingSource
  }
  return attributes
}

/**
 * Run the enabled `llm_judge` assertions for a run and append `warn` results.
 * Idempotent: an assertion that already has a result for this run is skipped, so
 * a re-enqueued/re-ingested run is not double-judged. Always `warn` — these
 * results NEVER affect `run.evalPassed` (the judge tier cannot block production).
 * Pure over the EM + an injectable `judge`, so it is unit-testable without an LLM.
 */
export async function runLlmJudgeForRun(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  runId: string,
  judge: JudgeFn,
  policy: GatePolicy = { judgeMayGate: false },
  linkage?: JudgeCaseLinkage,
): Promise<RunLlmJudgeResult> {
  const run = await findOneWithDecryption(
    em,
    AgentRun,
    { id: runId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (!run) return { judged: 0, skipped: 0 }

  const targets = linkage?.frozenAssertions
    ? [...linkage.frozenAssertions]
    : await liveJudgeTargets(em, scope, run.agentId, linkage)
  if (!targets.length) return { judged: 0, skipped: 0 }
  const caseRunLink = linkage ? { evalCaseRunId: linkage.evalCaseRunId } : {}

  const existing = await em.find(AgentEvalResult, { agentRunId: run.id, tenantId: scope.tenantId, organizationId: scope.organizationId })
  const alreadyJudged = new Set(existing.map((result) => result.assertionId))

  let spanState: { nextSequence: number; externalIds: Set<string> } | null = null
  const ensureSpanState = async () => {
    if (spanState) return spanState
    const existingSpans = await em.find(
      AgentSpan,
      { agentRunId: run.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
      { fields: ['sequence', 'externalSpanId'] },
    )
    let maxSequence = -1
    const externalIds = new Set<string>()
    for (const span of existingSpans) {
      if (typeof span.sequence === 'number' && Number.isFinite(span.sequence) && span.sequence > maxSequence) {
        maxSequence = span.sequence
      }
      if (typeof span.externalSpanId === 'string' && span.externalSpanId.length > 0) {
        externalIds.add(span.externalSpanId)
      }
    }
    spanState = { nextSequence: maxSequence + 1, externalIds }
    return spanState
  }

  let judged = 0
  let skipped = 0
  let hasPendingFlush = false
  for (const assertion of targets) {
    if (alreadyJudged.has(assertion.id)) {
      skipped += 1
      continue
    }
    const rubric = assertion.rubric
    if (!rubric) {
      // An unusable rubric is a config fault, recorded as SKIPPED so it stays
      // visible without ever counting as a failed assertion.
      em.persist(
        em.create(AgentEvalResult, {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          agentRunId: run.id,
          ...caseRunLink,
          assertionId: assertion.id,
          assertionKey: assertion.key,
          passed: null,
          score: null,
          severity: 'warn',
          evidence: { reason: assertion.skipReason ?? 'invalid_config' },
        }),
      )
      hasPendingFlush = true
      skipped += 1
      continue
    }

    const verdict = await judge({
      rubric,
      runOutput: run.output,
      ...(linkage ? { expected: linkage.expected ?? null } : {}),
      ...(rubric.includeInput ? { runInput: run.input } : {}),
    })
    // Only a plane that lets judges gate may record a judge result as `gate`.
    // Online ingest and default CI never do, so a stochastic verdict can never
    // move `AgentRun.evalPassed` or a promotion decision unless explicitly opted in.
    const effectiveSeverity: 'gate' | 'warn' =
      policy.judgeMayGate && assertion.severity === 'gate' ? 'gate' : 'warn'
    em.persist(
      em.create(AgentEvalResult, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        agentRunId: run.id,
        ...caseRunLink,
        assertionId: assertion.id,
        assertionKey: assertion.key,
        passed: verdict.passed,
        score: verdict.score,
        severity: effectiveSeverity,
        evidence: buildJudgeEvidence(verdict),
      }),
    )
    if (verdict.telemetry) {
      const state = await ensureSpanState()
      const externalSpanId = `llm_judge:${run.id}:${assertion.id}`
      if (!state.externalIds.has(externalSpanId)) {
        state.externalIds.add(externalSpanId)
        const endedAt = new Date()
        const startedAt = new Date(endedAt.getTime() - verdict.telemetry.durationMs)
        em.persist(
          em.create(AgentSpan, {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            agentRunId: run.id,
            externalSpanId,
            sequence: state.nextSequence++,
            name: 'eval.llm_judge',
            kind: 'system',
            status: 'ok',
            startedAt,
            endedAt,
            durationMs: verdict.telemetry.durationMs,
            attributes: buildJudgeSpanAttributes({ ...verdict, telemetry: verdict.telemetry }, rubric, assertion.key),
          }),
        )
      }
    }
    // Flush each judged assertion inside the runtime audit write scope BEFORE
    // reporting the verdict to callers: if a subsequent judge throws, no dirty
    // AgentEvalResult/AgentSpan remains pending on the EM and callers only see
    // verdicts that actually committed.
    await withRuntimeAuditWrite(() => em.flush())
    hasPendingFlush = false
    linkage?.onVerdict?.({
      assertionId: assertion.id,
      assertionKey: assertion.key,
      severity: effectiveSeverity,
      passed: verdict.passed,
      score: verdict.score,
    })
    judged += 1
  }
  if (hasPendingFlush) {
    await withRuntimeAuditWrite(() => em.flush())
  }

  return { judged, skipped }
}
