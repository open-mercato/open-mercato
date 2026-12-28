import type { AgentRegistryEntry } from '../sdk/defineAgent'
import type { AgentResult } from '../../data/validators'
import type { AgentRunCtx } from './persistence'

/**
 * External runtime contract (ElevenLabs voice agents spec, Part A).
 *
 * A provider package registers a runner for an `externalRunner` key. An agent
 * declared with `runtime: 'external', externalRunner: '<key>'` is dispatched to
 * that runner by `agentRuntime.run()`. The runner either finishes synchronously
 * (`completed`) or hands the run to the hosted runtime (`pending`); a pending run
 * waits in `waiting_external` until the provider settles it through
 * `agentExternalRunService.complete()` / `fail()`, or the expiry sweeper fails it.
 */

/** The run the runner is asked to start: AO already persisted it, so the runner gets its id. */
export type AgentRunnerStartCtx = AgentRunCtx & {
  runId: string
}

/** A reference to a run handed to the hosted runtime, passed to `cancel()`. */
export type ExternalRunRef = {
  runId: string
  agentId: string
  tenantId: string
  organizationId: string
  externalRunner: string
  externalRunId: string
}

export type AgentRunnerStartResult =
  | { kind: 'completed'; result: AgentResult }
  | { kind: 'pending'; externalRunId: string; expiresAt: Date; progress?: Record<string, unknown> }

export interface AgentRuntimeRunner {
  readonly key: string
  start(entry: AgentRegistryEntry, input: unknown, ctx: AgentRunnerStartCtx): Promise<AgentRunnerStartResult>
  cancel?(run: ExternalRunRef, reason: string): Promise<void>
}

export type AgentRuntimeRunnerRegistry = {
  register(runner: AgentRuntimeRunner): () => void
  get(key: string): AgentRuntimeRunner | undefined
  list(): AgentRuntimeRunner[]
}

const REGISTRY_KEY = Symbol.for('@open-mercato/agent-orchestrator/runtime-runner-registry')
type RegistryGlobals = typeof globalThis & { [REGISTRY_KEY]?: Map<string, AgentRuntimeRunner> }

function runners(): Map<string, AgentRuntimeRunner> {
  const globals = globalThis as RegistryGlobals
  return (globals[REGISTRY_KEY] ??= new Map<string, AgentRuntimeRunner>())
}

const RUNNER_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,49}$/

/**
 * Registers a runner for its `key`. Returns an unregister function that removes
 * THIS runner only (a later registration under the same key is left alone).
 * Registering a second runner under a live key throws: two packages claiming
 * one runtime is a configuration error, not something to resolve silently.
 */
export function registerAgentRuntimeRunner(runner: AgentRuntimeRunner): () => void {
  if (!RUNNER_KEY_PATTERN.test(runner.key)) {
    throw new Error(`[internal] invalid external runner key "${runner.key}"`)
  }
  const map = runners()
  const existing = map.get(runner.key)
  if (existing && existing !== runner) {
    throw new Error(`[internal] external runner "${runner.key}" is already registered`)
  }
  map.set(runner.key, runner)
  return () => {
    if (map.get(runner.key) === runner) map.delete(runner.key)
  }
}

export function getAgentRuntimeRunner(key: string): AgentRuntimeRunner | undefined {
  return runners().get(key)
}

export function listAgentRuntimeRunners(): AgentRuntimeRunner[] {
  return Array.from(runners().values())
}

export const agentRuntimeRunnerRegistry: AgentRuntimeRunnerRegistry = {
  register: registerAgentRuntimeRunner,
  get: getAgentRuntimeRunner,
  list: listAgentRuntimeRunners,
}

export const AGENT_RUNTIME_RUNNER_REGISTRY_DI_KEY = 'agentRuntimeRunnerRegistry'
