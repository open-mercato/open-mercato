/**
 * Wall-clock deadlines for one agent run, read lazily per call so deployments
 * and tests can vary the env without a restart. A valid per-run override wins:
 * delegated sub-agent runs use it to bound a hung sub-agent well below the
 * top-level budget.
 */
export const DEFAULT_AGENT_RUN_TIMEOUT_MS = 5 * 60_000

function resolveRunTimeout(envValue: string | undefined, overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) return overrideMs
  const raw = Number.parseInt(envValue ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_AGENT_RUN_TIMEOUT_MS
}

/** Native (in-process) runs: `OM_AGENT_RUN_TIMEOUT_MS`, default 5 minutes. */
export function resolveNativeRunTimeoutMs(overrideMs?: number): number {
  return resolveRunTimeout(process.env.OM_AGENT_RUN_TIMEOUT_MS, overrideMs)
}

/**
 * File-defined (OpenCode) runs: `OM_OPENCODE_RUN_TIMEOUT_MS`, default 5 minutes.
 * Completion is normally signalled by the captured outcome or an SSE busy→idle
 * transition, but a wedged container or a silently-dropped stream can leave both
 * pending forever. This deadline guarantees the run terminates and reaches its
 * `finally` cleanup instead of deferring the session token's revocation to its
 * 120m TTL.
 */
export function resolveOpenCodeRunTimeoutMs(overrideMs?: number): number {
  return resolveRunTimeout(process.env.OM_OPENCODE_RUN_TIMEOUT_MS, overrideMs)
}
