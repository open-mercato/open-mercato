import type { AwilixContainer } from 'awilix'
import type { AgentRunSource } from '../../data/entities'
import { getCurrentRunAgentId, getCurrentRunId, getCurrentRunSource } from './runContext'

export type ActiveAgentRunContext = {
  agentId: string
  runId?: string
  source?: AgentRunSource
}

/**
 * Resolve the active agent run context (agent id, run id, and run source)
 * server-side from the in-process `runContext` AsyncLocalStorage bound by
 * `NativeAgentRunner` — never from model-supplied arguments.
 *
 * Returns `null` outside an active in-process native run (for example over
 * external MCP, even if `sessionToken` is supplied) so native-run-only tools
 * (`delegate_agent`, `load_skill`, `run_skill_script`) fail closed.
 */
export async function resolveActiveAgentRunContext(
  _container: AwilixContainer,
  _sessionToken: string | null | undefined,
  _scope?: { tenantId?: string | null; organizationId?: string | null },
): Promise<ActiveAgentRunContext | null> {
  const inProcessAgentId = getCurrentRunAgentId()
  if (!inProcessAgentId) return null
  const runId = getCurrentRunId()
  const source = getCurrentRunSource()
  return {
    agentId: inProcessAgentId,
    ...(runId ? { runId } : {}),
    ...(source ? { source } : {}),
  }
}

/**
 * Resolve the agent whose run a tool call belongs to, server-side from the
 * in-process `runContext` AsyncLocalStorage — never from model-supplied
 * arguments. Returns `null` outside an active in-process native run.
 */
export async function resolveActiveAgentId(
  _container: AwilixContainer,
  _sessionToken: string | null | undefined,
): Promise<string | null> {
  return getCurrentRunAgentId() ?? null
}
