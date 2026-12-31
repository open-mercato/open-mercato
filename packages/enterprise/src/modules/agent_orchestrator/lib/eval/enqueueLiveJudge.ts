import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentEvalAssertion, AgentRun, type AgentRunSource } from '../../data/entities'
import { AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE, getAgentOrchestratorQueue } from '../queue'
import { resolveEffectiveAssertions } from './assertionResolution'
import { resolveJudgeSampleRate, shouldSampleForJudge } from './sampling'

const logger = createLogger('agent_orchestrator').child({ component: 'live-judge-enqueue' })

export type LiveJudgeScope = {
  tenantId: string
  organizationId: string
}

export type EnqueueSampledLiveJudgeOptions = {
  /** Pre-loaded run source when the caller already fetched `AgentRun` (avoids an extra SELECT). */
  source?: AgentRunSource | null
  /** Optional sample-rate override; defaults to `resolveJudgeSampleRate()`. */
  sampleRate?: number
}

/**
 * Best-effort enqueue for the sampled async `llm_judge` tier (warn-only).
 * Shared by both the trace-ingest command (webhook path) and native
 * post-run trace capture so production runs follow the same sampling and
 * assertion gates regardless of runtime.
 *
 * Non-runtime runs (`AgentRun.source !== 'runtime'`, including `'eval'` replays
 * and `'draft'` dry-runs) are skipped — eval replays invoke `runLlmJudgeForRun`
 * directly with case linkage, and draft dry-runs must never trigger paid judge jobs.
 *
 * Never throws: any query or queue failure is logged and reported to telemetry
 * without failing trace ingestion or native run capture.
 */
export async function enqueueSampledLiveJudge(
  em: EntityManager,
  scope: LiveJudgeScope,
  runId: string,
  agentId: string,
  options?: EnqueueSampledLiveJudgeOptions,
): Promise<boolean> {
  try {
    if (options?.source !== undefined && options.source !== 'runtime') return false

    const sampleRate = options?.sampleRate ?? resolveJudgeSampleRate()
    if (!shouldSampleForJudge(runId, sampleRate)) return false

    if (options?.source === undefined) {
      const run = await em.findOne(
        AgentRun,
        { id: runId, tenantId: scope.tenantId, organizationId: scope.organizationId },
        { fields: ['id', 'source'] },
      )
      if (run?.source !== undefined && run.source !== 'runtime') return false
    }

    const judgeAssertions = await findWithDecryption(
      em,
      AgentEvalAssertion,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        type: 'llm_judge',
        deletedAt: null,
        appliesTo: { $in: [agentId, '*'] },
      },
      undefined,
      scope,
    )
    if (resolveEffectiveAssertions(judgeAssertions, []).length === 0) return false

    const normalizedScope: LiveJudgeScope = {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    }
    await getAgentOrchestratorQueue(AGENT_ORCHESTRATOR_LLM_JUDGE_QUEUE).enqueue({
      runId,
      scope: normalizedScope,
    })
    return true
  } catch (error) {
    logger.warn('failed to enqueue llm_judge job', {
      runId,
      agentId,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.llm_judge_enqueue_failed',
      attributes: { runId, agentId },
    })
    return false
  }
}
