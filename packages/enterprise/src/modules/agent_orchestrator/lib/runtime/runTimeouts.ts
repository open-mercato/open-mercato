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
