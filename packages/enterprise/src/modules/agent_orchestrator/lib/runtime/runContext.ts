import { AsyncLocalStorage } from 'node:async_hooks'
import type { AgentRunSource } from '../../data/entities'
import type { IntegrityToolCall } from '../guardrails/integrity/types'
import type { AgentInvoker } from './persistence'
import type { RunWebAccess } from './runWebAccess'

/**
 * Async-scoped binding of the currently-executing in-process agent run id, used
 * to wire the `agent_runs.parent_run_id` nested trace (Phase 4) for the
 * IN-PROCESS `delegate_agent` path WITHOUT threading a new field through the
 * cross-package AI tool-execution plumbing (`runAiAgentObject` → tool ctx).
 *
 * The in-process runner runs the agent body inside `withRunContext(runId, …)`.
 * When that agent calls the read-only `delegate_agent` tool, the tool handler
 * runs in the SAME async context, so `getCurrentRunId()` returns the parent run's
 * id; the handler passes it as `ctx.parentRunId` to the nested `agentRuntime.run`,
 * which stamps it onto the nested AgentRun.
 */
export type RunToolCallSink = (toolCall: IntegrityToolCall) => void

type RunContext = {
  runId: string
  agentId?: string
  source?: AgentRunSource
  invoker?: AgentInvoker
  toolCallSink?: RunToolCallSink
  abortSignal?: AbortSignal
  webAccess?: RunWebAccess
}

const runIdStorage = new AsyncLocalStorage<RunContext>()

/**
 * Run `fn` with the current in-process agent run bound.
 *
 * `source` rides along for the same reason `runId` does: a nested
 * `delegate_agent` call builds a fresh `AgentRunCtx` and would otherwise lose the
 * eval tag, so an eval replay's sub-agent runs would be stamped `runtime` and
 * counted in the agent's PRODUCTION metric rollups.
 *
 * `invoker` rides along so a nested `delegate_agent` run is invoke-checked
 * against the PARENT run's invoker, never laundered through the tool caller.
 *
 * `toolCallSink` lets a nested in-process run forward its tool calls to the
 * parent run (the `tool_consulted` rule's `includeSubRuns`).
 *
 * `agentId` lets the agent's own read-only tools (`load_skill`,
 * `run_skill_script`, web search) resolve the ACTIVE agent server-side on the
 * native path. It is set by the runner, never by the model.
 *
 * `webAccess` is the record the web tools decide on. A nested run reuses its
 * parent's object, so the whole run tree shares one answer.
 */
export function withRunContext<T>(
  runId: string,
  fn: () => Promise<T>,
  source?: AgentRunSource,
  invoker?: AgentInvoker,
  toolCallSink?: RunToolCallSink,
  agentId?: string,
  abortSignal?: AbortSignal,
  webAccess?: RunWebAccess,
): Promise<T> {
  return runIdStorage.run(
    {
      runId,
      source,
      invoker,
      ...(toolCallSink ? { toolCallSink } : {}),
      ...(agentId ? { agentId } : {}),
      ...(abortSignal ? { abortSignal } : {}),
      ...(webAccess ? { webAccess } : {}),
    },
    fn,
  )
}

/** The agent executing the current in-process run, or undefined outside a run context. */
export function getCurrentRunAgentId(): string | undefined {
  return runIdStorage.getStore()?.agentId
}

/** The current in-process agent run id, or undefined outside a run context. */
export function getCurrentRunId(): string | undefined {
  return runIdStorage.getStore()?.runId
}

/** The current run's origin, so nested delegations can inherit the eval/draft tag. */
export function getCurrentRunSource(): AgentRunSource | undefined {
  return runIdStorage.getStore()?.source
}

/** The current run's invoker, so a nested delegation is checked against it. */
export function getCurrentRunInvoker(): AgentInvoker | undefined {
  return runIdStorage.getStore()?.invoker
}

/** The current run's tool-call sink, so a nested run can forward its tool calls. */
export function getCurrentRunToolCallSink(): RunToolCallSink | undefined {
  return runIdStorage.getStore()?.toolCallSink
}

/** What the current run tree has read so far, or undefined outside a run context. */
export function getCurrentRunWebAccess(): RunWebAccess | undefined {
  return runIdStorage.getStore()?.webAccess
}

/** The current run's abort signal, so nested delegations inherit parent cancellation. */
export function getCurrentRunAbortSignal(): AbortSignal | undefined {
  return runIdStorage.getStore()?.abortSignal
}
