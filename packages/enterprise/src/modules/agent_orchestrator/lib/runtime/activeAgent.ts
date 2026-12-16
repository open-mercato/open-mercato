import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AgentRun, type AgentRunSource } from '../../data/entities'
import type { AgentRunSessionStore } from './agentRunSessionStore'
import { getCurrentRunAgentId, getCurrentRunId, getCurrentRunSource } from './runContext'

const logger = createLogger('agent_orchestrator').child({ component: 'active-agent' })

export type ActiveAgentRunContext = {
  agentId: string
  runId?: string
  source?: AgentRunSource
}

function resolveSessionEm(container: AwilixContainer): EntityManager | null {
  try {
    const candidate = container.resolve('em') as EntityManager | undefined | null
    return candidate && typeof candidate.fork === 'function' ? candidate : null
  } catch {
    return null
  }
}

async function resolveRunSourceFromDb(
  container: AwilixContainer,
  runId: string,
  scope?: { tenantId?: string | null; organizationId?: string | null },
): Promise<AgentRunSource | undefined> {
  if (!scope?.tenantId || !scope?.organizationId) return undefined
  const em = resolveSessionEm(container)
  if (!em) return undefined
  try {
    const row = await findOneWithDecryption(
      em.fork(),
      AgentRun,
      { id: runId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      { fields: ['id', 'source'] },
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
    return row?.source === 'eval' || row?.source === 'runtime' ? row.source : undefined
  } catch (error) {
    logger.warn('could not resolve the active run source from agent_runs', {
      runId,
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'active_agent_run_source_resolve_failed',
    })
    return undefined
  }
}

/**
 * Resolve the active agent run context (agent id, run id, and run source)
 * server-side — never from model-supplied arguments.
 *
 * Native runs execute the tool loop inside `withRunContext`, so every field is
 * read from the async run context bound by the runner. OpenCode runs reach MCP
 * tools in the separate `mcp:serve-http` process where that context is empty;
 * there the run's session token (`McpToolContext.sessionId`) correlates through
 * `agentRunSessionStore`, and the parent `AgentRun`'s `source` is read from the
 * tenant-scoped row so eval sub-runs never leak into production SLA metrics.
 */
export async function resolveActiveAgentRunContext(
  container: AwilixContainer,
  sessionToken: string | null | undefined,
  scope?: { tenantId?: string | null; organizationId?: string | null },
): Promise<ActiveAgentRunContext | null> {
  const inProcessAgentId = getCurrentRunAgentId()
  if (inProcessAgentId) {
    const runId = getCurrentRunId()
    const source = getCurrentRunSource()
    return {
      agentId: inProcessAgentId,
      ...(runId ? { runId } : {}),
      ...(source ? { source } : {}),
    }
  }
  if (!sessionToken) return null
  try {
    const store = container.resolve('agentRunSessionStore') as AgentRunSessionStore
    const agentId = await store.resolveActiveAgentId(sessionToken)
    if (!agentId) return null
    let runId: string | undefined
    try {
      runId = (await store.resolveActiveRunId(sessionToken)) ?? undefined
    } catch (error) {
      logger.warn('could not resolve the active run id from the run session store', {
        error: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, {
        module: 'agent_orchestrator',
        code: 'active_agent_run_id_resolve_failed',
      })
      runId = undefined
    }
    const source = runId ? await resolveRunSourceFromDb(container, runId, scope) : undefined
    return {
      agentId,
      ...(runId ? { runId } : {}),
      ...(source ? { source } : {}),
    }
  } catch (error) {
    logger.warn('could not resolve the active agent from the run session store', {
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'active_agent_resolve_failed',
    })
    return null
  }
}

/**
 * Resolve the agent whose run a tool call belongs to, server-side — never from
 * model-supplied arguments.
 *
 * Native runs execute the tool loop inside `withRunContext`, so the agent id is
 * read from the async run context the runner bound. OpenCode runs reach the tool
 * through the separate MCP process, where that context is empty; there the run's
 * session token (`McpToolContext.sessionId`) is correlated through the
 * `agentRunSessionStore`. Returns null when neither source names an active run.
 */
export async function resolveActiveAgentId(
  container: AwilixContainer,
  sessionToken: string | null | undefined,
): Promise<string | null> {
  const inProcess = getCurrentRunAgentId()
  if (inProcess) return inProcess
  if (!sessionToken) return null
  try {
    const store = container.resolve('agentRunSessionStore') as AgentRunSessionStore
    return await store.resolveActiveAgentId(sessionToken)
  } catch (error) {
    logger.warn('could not resolve the active agent from the run session store', {
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'agent_orchestrator',
      code: 'active_agent_resolve_failed',
    })
    return null
  }
}
