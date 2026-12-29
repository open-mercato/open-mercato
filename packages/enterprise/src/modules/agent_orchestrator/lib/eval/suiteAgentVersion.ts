import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentEvalCaseRun, AgentRun, type AgentEvalSuiteRun } from '../../data/entities'
import type { EvalScope } from './evalReplayService'

/**
 * The agent version a suite run measured, resolved once when the suite completes
 * and stamped on `agent_eval_suite_runs.agent_version`: the version of its most
 * recent versioned agent run. Reads only plain columns of the caller's tenant
 * and organization; null when no case run produced a versioned agent run.
 */
export async function resolveSuiteAgentVersion(
  em: EntityManager,
  scope: EvalScope,
  suiteRunId: string,
): Promise<string | null> {
  const caseRuns = await em.find(
    AgentEvalCaseRun,
    { ...scope, suiteRunId, agentRunId: { $ne: null } },
    { fields: ['id', 'agentRunId'] },
  )
  const agentRunIds = [...new Set(caseRuns.flatMap((caseRun) => (caseRun.agentRunId ? [caseRun.agentRunId] : [])))]
  if (!agentRunIds.length) return null
  const [latest] = await em.find(
    AgentRun,
    { ...scope, id: { $in: agentRunIds }, agentVersion: { $ne: null } },
    { fields: ['id', 'agentVersion', 'createdAt'], orderBy: { createdAt: 'DESC' }, limit: 1 },
  )
  return latest?.agentVersion ?? null
}

/** The `agentVersions` list the trend and compare contracts expose, read from the stamped column. */
export function suiteAgentVersions(run: Pick<AgentEvalSuiteRun, 'agentVersion'>): string[] {
  return run.agentVersion ? [run.agentVersion] : []
}
