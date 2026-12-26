/**
 * Agent object runner port — the contract for running one structured-output
 * (object-mode) AI agent call without importing the AI runtime.
 *
 * The implementation is registered by `@open-mercato/ai-assistant` under
 * {@link AI_AGENT_OBJECT_RUNNER}. Consumers resolve it soft-optionally through
 * {@link resolveOptionalAgentObjectRunner} and translate thrown errors with
 * {@link mapAgentObjectRunnerError}.
 *
 * The input deliberately carries no tool, trace or model/provider options: a
 * caller of this port cannot widen the agent, persist a run trace or pick a
 * model. Those stay decided by the implementation and the tenant's settings.
 *
 * @see .ai/specs/2026-12-18-crm-email-thread-summary.md
 */

import type { AwilixContainer } from 'awilix'
import type { ZodType } from 'zod'
import { tryResolve, type SoftResolver } from '../di/tryResolve'

export const AI_AGENT_OBJECT_RUNNER = 'aiAgentObjectRunner'

export type AgentObjectRunnerAuthContext = {
  tenantId: string | null
  organizationId: string | null
  userId: string
  features: string[]
  isSuperAdmin: boolean
}

export type AgentObjectRunnerInput<TOutput> = {
  agentId: string
  input: string
  schemaName: string
  outputSchema: ZodType<TOutput>
  /** The caller's request container; tenant AI settings are read through it. */
  container: AwilixContainer
  authContext: AgentObjectRunnerAuthContext
  abortSignal?: AbortSignal
}

export type AgentObjectRunner = {
  runObject<TOutput>(input: AgentObjectRunnerInput<TOutput>): Promise<{ object: TOutput }>
}

/**
 * Returns `null` only when no runner is registered. An error thrown while
 * constructing a registered runner propagates.
 */
export function resolveOptionalAgentObjectRunner(container: SoftResolver): AgentObjectRunner | null {
  return tryResolve<AgentObjectRunner>(container, AI_AGENT_OBJECT_RUNNER) ?? null
}

export type AgentObjectRefusal = 'unavailable' | 'forbidden' | 'failed'

const UNAVAILABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'no_provider_configured',
  'api_key_missing',
  'agent_unknown',
  'execution_mode_not_supported',
])

const FORBIDDEN_ERROR_CODES: ReadonlySet<string> = new Set(['agent_features_denied'])

const INTERRUPTED_ERROR_NAMES: ReadonlySet<string> = new Set(['AbortError', 'TimeoutError'])

function readStringProperty(source: unknown, property: 'code' | 'name'): string | null {
  if (typeof source !== 'object' || source === null) return null
  const value: unknown = Reflect.get(source, property)
  return typeof value === 'string' ? value : null
}

/**
 * The single mapping from a runner error to a refusal. Keyed by `error.code`
 * and `error.name` strings only, so callers need no runtime class import.
 * Aborts, timeouts, schema failures and anything unrecognised are `failed`.
 */
export function mapAgentObjectRunnerError(error: unknown): AgentObjectRefusal {
  const name = readStringProperty(error, 'name')
  if (name !== null && INTERRUPTED_ERROR_NAMES.has(name)) return 'failed'
  const code = readStringProperty(error, 'code')
  if (code === null) return 'failed'
  if (FORBIDDEN_ERROR_CODES.has(code)) return 'forbidden'
  if (UNAVAILABLE_ERROR_CODES.has(code)) return 'unavailable'
  return 'failed'
}
