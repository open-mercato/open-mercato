import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AiAgentCallSettings } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { AgentEvalCase, AgentEvalSuiteRun } from '../../data/entities'
import type { EvalSetSnapshot } from '../../data/validators'
import { replaySuiteRun } from './evalReplayService'
import type { EvalSetFile } from './evalSetFile'
import type { EvalModelFixtureOptions } from './modelFixtures'
import type { EvalToolFixtureOptions } from './toolFixtures'
import type {
  CompleteEvalRunCommandInput,
  CompleteEvalRunCommandResult,
  StartEvalRunCommandInput,
  StartEvalRunCommandResult,
} from '../../commands/evalRuns'

export type EvalGateInput = {
  agentDefinitionId: string
  /** Stamped onto the suite run; the caller owns release identity. */
  releaseId?: string | null
  /**
   * Pins the dataset snapshot. Omitted ⇒ the run is ADVISORY: without a pinned
   * dataset a verdict is not reproducible, so it must not read as a gate result.
   */
  evalSetVersion?: string | null
  /**
   * Pins a frozen manifest instead of a label: `latest` freezes the current
   * dataset, `sha256:<hex>` replays a stored one. The suite run's
   * `evalSetVersion` becomes the manifest hash; cannot be combined with
   * `evalSetVersion`.
   */
  snapshot?: EvalSetSnapshot
  /**
   * Runs an eval-set FILE instead of the database cases. The file is frozen into
   * a `source: 'file'` manifest and the suite run is pinned to its hash; cannot
   * be combined with `snapshot` or `evalSetVersion`.
   */
  cases?: EvalSetFile
  /** Overrides automatic baseline selection (previous completed run for this agent). */
  baselineSuiteRunId?: string | null
  repeatCount?: number
  scope: { tenantId: string; organizationId: string }
  /** `'ci'` or a userId, recorded on the suite run. */
  triggeredBy?: string | null
  /**
   * Eval-run model settings. Merged over the agent's `modelSettings` key by key
   * for every case run, and recorded on the suite run as `call_settings`.
   */
  callSettings?: AiAgentCallSettings
  /**
   * Optional per-suite minimum pass score threshold (0..1). Omitted/null leaves
   * threshold gating disabled so existing callers keep their own policy.
   */
  minPassScore?: number | null
  /**
   * Opt-in: lets `llm_judge` assertions with `severity: 'gate'` participate in
   * case pass/fail, suite `passScore`, and baseline `safetyRegressions`.
   * Defaults to `false` so CI gates stay deterministic unless explicitly opted in.
   */
  allowJudgeGate?: boolean
  /**
   * In-process tool record/replay for every case run (CLI `--record`/`--replay`).
   * The resulting tool mode is stored in the suite run's `tool_summary`.
   */
  modelFixtures?: EvalModelFixtureOptions
  toolFixtures?: EvalToolFixtureOptions
}

export type EvalGateResult = {
  suiteRunId: string
  passScore: number | null
  /** Assertion keys that regressed vs the baseline. Non-empty ⇒ the caller MUST block. */
  safetyRegressions: string[]
  outcome: 'passed' | 'failed' | 'advisory'
  caseRunCount: number
  errorCount: number
  baselineSuiteRunId: string | null
}

/**
 * The eval plane's single entry point for a regression gate.
 *
 * `EvalGateRunner` (lifecycle spec) calls this and compares `passScore` against
 * its own `evalGate.requiredPassScore`. The division of labour is deliberate:
 * this function owns *what the evidence says*, the caller owns *what policy to
 * apply on top*. It therefore applies NO absolute threshold of its own —
 * hardcoding one here would make every configured `requiredPassScore` below it
 * dead, and would fail a 99%-passing suite.
 *
 * **`outcome` is authoritative.** A caller MUST NOT promote on `'failed'`; its
 * own threshold may only narrow the verdict further, never widen it.
 *
 * Defaults to `judgeMayGate: false` so stochastic judge verdicts are reported
 * without moving a CI promotion decision unless the caller opts in with
 * `allowJudgeGate: true`.
 */
export async function runEvalGate(
  container: AwilixContainer,
  input: EvalGateInput,
): Promise<EvalGateResult> {
  const em = (container.resolve('em') as EntityManager).fork()
  const commandBus = container.resolve('commandBus') as CommandBus
  const scope = input.scope
  const triggeredBy = input.triggeredBy ?? 'ci'

  // Only APPROVED cases form the regression set — a draft has not been reviewed,
  // so its expected value cannot serve as a baseline for blocking a release.
  const cases = input.snapshot || input.cases
    ? null
    : await em.find(AgentEvalCase, {
        ...scope,
        agentDefinitionId: input.agentDefinitionId,
        status: 'approved',
        deletedAt: null,
      })
  if (cases && !cases.length) {
    throw new Error(
      `[internal] no approved eval cases for agent "${input.agentDefinitionId}" — nothing to gate on`,
    )
  }

  const commandCtx: CommandRuntimeContext = {
    container,
    auth: { sub: triggeredBy, tenantId: scope.tenantId, orgId: scope.organizationId } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    request: undefined,
  }

  const { result: started } = await commandBus.execute<StartEvalRunCommandInput, StartEvalRunCommandResult>(
    'agent_orchestrator.evalRuns.start',
    {
      input: {
        ...scope,
        agentDefinitionId: input.agentDefinitionId,
        ...(cases ? { evalCaseIds: cases.map((entry) => entry.id) } : {}),
        ...(input.snapshot ? { snapshot: input.snapshot } : {}),
        ...(input.cases ? { evalSet: input.cases } : {}),
        repeatCount: input.repeatCount ?? 1,
        trigger: 'ci',
        // CI stays deterministic unless the caller opts in via `allowJudgeGate: true`.
        judgeMayGate: input.allowJudgeGate === true,
        releaseId: input.releaseId ?? null,
        evalSetVersion: input.evalSetVersion ?? null,
        triggeredBy,
        ...(input.minPassScore !== undefined ? { minPassScore: input.minPassScore } : {}),
        ...(input.callSettings ? { callSettings: input.callSettings } : {}),
      },
      ctx: commandCtx,
    },
  )

  // An explicit baseline overrides automatic selection, so a caller can pin the
  // comparison to the currently-active release rather than to whatever ran last.
  if (input.baselineSuiteRunId) {
    const suiteRun = await em.findOne(AgentEvalSuiteRun, { id: started.suiteRunId, ...scope })
    if (suiteRun) {
      suiteRun.baselineSuiteRunId = input.baselineSuiteRunId
      await em.flush()
    }
  }

  await replaySuiteRun(
    container,
    started.suiteRunId,
    scope,
    triggeredBy,
    { ...(input.toolFixtures ? { toolFixtures: input.toolFixtures } : {}), ...(input.modelFixtures ? { modelFixtures: input.modelFixtures } : {}) },
  )

  const { result: completed } = await commandBus.execute<
    CompleteEvalRunCommandInput,
    CompleteEvalRunCommandResult
  >('agent_orchestrator.evalRuns.complete', {
    input: { ...scope, suiteRunId: started.suiteRunId },
    ctx: commandCtx,
  })

  // The error count is the committed value from the completing command — never a
  // re-read defaulted to 0. A count the gate cannot see is an unmeasured gate, so
  // it fails closed instead of passing the fixture-replay check on a phantom 0.
  if (typeof completed.errorCount !== 'number') {
    throw new Error(`[internal] eval suite run ${started.suiteRunId} completed without an error count`)
  }

  return {
    suiteRunId: started.suiteRunId,
    passScore: completed.passScore,
    safetyRegressions: completed.safetyRegressions ?? [],
    outcome: (completed.outcome ?? 'advisory') as EvalGateResult['outcome'],
    caseRunCount: started.caseRunCount,
    errorCount: completed.errorCount,
    baselineSuiteRunId: completed.baselineSuiteRunId ?? null,
  }
}
