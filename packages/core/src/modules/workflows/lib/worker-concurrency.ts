/**
 * Shared env-var resolution and validation for workflow queue workers and producers.
 */

export const MAX_WORKFLOW_WORKER_CONCURRENCY = 20
export const DEFAULT_WORKFLOW_ACTIVITIES_CONCURRENCY = 5
export const DEFAULT_WORKFLOW_INVOKE_AGENT_CONCURRENCY = 5

/**
 * Parse a positive integer worker concurrency from an environment variable.
 * Rejects missing, blank, non-numeric, decimal, zero, and negative values
 * (returning `fallback`), and caps at `MAX_WORKFLOW_WORKER_CONCURRENCY` (20)
 * per `@open-mercato/queue` worker guidelines.
 */
export function parsePositiveWorkerConcurrency(
  raw: string | undefined,
  fallback: number,
): number {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return fallback
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback
  return Math.min(MAX_WORKFLOW_WORKER_CONCURRENCY, parsed)
}

/**
 * Resolve concurrency for the `workflow-activities` queue.
 *
 * Canonical env var: `WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY` (default 5).
 * Legacy fallback: `WORKFLOW_WORKER_CONCURRENCY` when canonical is unset or blank.
 */
export function resolveWorkflowActivitiesConcurrency(
  env: Record<string, string | undefined> = process.env,
): number {
  const canonical = env.WORKERS_WORKFLOW_ACTIVITIES_CONCURRENCY?.trim()
  if (canonical) {
    return parsePositiveWorkerConcurrency(canonical, DEFAULT_WORKFLOW_ACTIVITIES_CONCURRENCY)
  }
  const legacy = env.WORKFLOW_WORKER_CONCURRENCY?.trim()
  if (legacy) {
    return parsePositiveWorkerConcurrency(legacy, DEFAULT_WORKFLOW_ACTIVITIES_CONCURRENCY)
  }
  return DEFAULT_WORKFLOW_ACTIVITIES_CONCURRENCY
}

/**
 * Resolve concurrency for the dedicated `workflow-invoke-agent` queue.
 *
 * Canonical env var: `WORKERS_WORKFLOW_INVOKE_AGENT_CONCURRENCY` (default 5).
 */
export function resolveWorkflowInvokeAgentConcurrency(
  env: Record<string, string | undefined> = process.env,
): number {
  return parsePositiveWorkerConcurrency(
    env.WORKERS_WORKFLOW_INVOKE_AGENT_CONCURRENCY,
    DEFAULT_WORKFLOW_INVOKE_AGENT_CONCURRENCY,
  )
}
