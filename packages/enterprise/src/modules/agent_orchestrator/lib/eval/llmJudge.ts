import { generateObject } from 'ai'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createModelFactory } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/model-factory'
import { AgentRun, AgentEvalAssertion, AgentEvalResult } from '../../data/entities'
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

export const judgeVerdictSchema = z.object({
  /** `null` means the judge skipped — excluded from aggregation, never a failure. */
  passed: z.boolean().nullable(),
  score: z.number().min(0).max(1).nullable(),
  feedback: z.string().default(''),
})
export type JudgeVerdict = z.infer<typeof judgeVerdictSchema>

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

/**
 * The production judge: resolve a model via the shared factory and score with the
 * Vercel AI SDK in object mode. Throws if no provider is configured — the worker
 * treats that as best-effort (llm_judge is warn-only and never blocks production).
 */
export function createModelJudge(container: AwilixContainer): JudgeFn {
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
    const scores: Array<number | null> = []
    let lastReasoning = ''
    for (let sample = 0; sample < rubric.samples; sample += 1) {
      const { object } = await generateObject({
        model: resolution.model as Parameters<typeof generateObject>[0]['model'],
        ...(resolution.download ? { experimental_download: resolution.download } : {}),
        schema,
        prompt,
        temperature: rubric.temperature,
        ...(rubric.seed !== undefined ? { seed: rubric.seed + sample } : {}),
      })
      const verdict = object as Record<string, unknown>
      if (typeof verdict.reasoning === 'string') lastReasoning = verdict.reasoning
      scores.push(scoreVerdict(rubric, verdict))
    }

    const score = aggregateScores(rubric, scores)
    // A judge that skipped every sample yields no verdict — recorded as SKIPPED
    // rather than as a failure.
    if (score === null) return { passed: null, score: null, feedback: lastReasoning }
    return { passed: meetsThreshold(rubric, score), score, feedback: lastReasoning }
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

  let judged = 0
  let skipped = 0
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
        evidence: { feedback: verdict.feedback },
      }),
    )
    linkage?.onVerdict?.({
      assertionId: assertion.id,
      assertionKey: assertion.key,
      severity: effectiveSeverity,
      passed: verdict.passed,
      score: verdict.score,
    })
    judged += 1
  }
  await withRuntimeAuditWrite(() => em.flush())

  return { judged, skipped }
}
