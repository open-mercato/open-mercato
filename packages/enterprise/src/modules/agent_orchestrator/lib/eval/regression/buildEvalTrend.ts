import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentEvalSuiteRun } from '../../../data/entities'
import type { EvalScope } from '../evalReplayService'
import { readEvalSetPointer } from '../manifest'
import { loadSuiteAgentVersions } from './suiteAgentVersions'
import {
  computeEvalTrend,
  datasetKeyOf,
  summarizeEvalTrendVersions,
  type EvalTrend,
  type EvalTrendPoint,
  type EvalTrendRunInput,
  type EvalTrendVersion,
} from './trendSummary'

export {
  computeEvalTrend,
  datasetKeyOf,
  summarizeEvalTrendVersions,
  type EvalTrend,
  type EvalTrendPoint,
  type EvalTrendRunInput,
  type EvalTrendVersion,
}

export const EVAL_TREND_LIMIT_DEFAULT = 30
export const EVAL_TREND_LIMIT_MAX = 100

export type BuildEvalTrendOptions = {
  evalSetVersion?: string | null
  limit?: number
}

/** Loads the newest `limit` completed suite runs of one agent and builds their trend. */
export async function buildEvalTrend(
  em: EntityManager,
  scope: EvalScope,
  agentDefinitionId: string,
  options: BuildEvalTrendOptions = {},
): Promise<EvalTrend> {
  const limit = Math.min(Math.max(options.limit ?? EVAL_TREND_LIMIT_DEFAULT, 1), EVAL_TREND_LIMIT_MAX)
  const where: Record<string, unknown> = { ...scope, agentDefinitionId, status: 'completed' }
  if (options.evalSetVersion) where.evalSetVersion = options.evalSetVersion
  const suiteRuns = await findWithDecryption(
    em,
    AgentEvalSuiteRun,
    where,
    { orderBy: { createdAt: 'DESC' }, limit },
    scope,
  )
  const versions = await loadSuiteAgentVersions(em, scope, suiteRuns.map((run) => run.id))
  return computeEvalTrend(
    agentDefinitionId,
    suiteRuns.map((run) => ({
      suiteRunId: run.id,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt ?? null,
      trigger: run.trigger,
      outcome: run.outcome ?? null,
      passScore: run.passScore ?? null,
      scoreVariance: run.scoreVariance ?? null,
      caseCount: run.caseCount,
      errorCount: run.errorCount,
      evalSetVersion: run.evalSetVersion ?? null,
      manifestHash: readEvalSetPointer(run.summary)?.version ?? null,
      agentVersions: versions.get(run.id) ?? [],
      safetyRegressionCount: Array.isArray(run.safetyRegressions) ? run.safetyRegressions.length : 0,
    })),
  )
}
