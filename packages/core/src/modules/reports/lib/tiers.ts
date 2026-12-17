import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'

/**
 * Execution tiers (spec `2026-12-02-reports-execution-tiers-and-preview`).
 * The route picks the tier, never the definition:
 * - `interactive`: builder preview, record embeds, dashboard tile first paint
 * - `run`: Run button, dashboard refresh, drill-down, Count all
 * - `async`: background runs (escalations, exports, schedules, materialisation refresh)
 */
export type ExecutionTier = 'interactive' | 'run' | 'async'

export const EXECUTION_TIERS: readonly ExecutionTier[] = ['interactive', 'run', 'async']

export type TierConfig = {
  interactiveTimeoutMs: number
  runTimeoutMs: number
  asyncTimeoutMs: number
  interactiveMaxScan: number
  runMaxScan: number
  seqScanWarnRows: number
  previewSampleRows: number
  tenantConcurrency: number
  userInteractiveConcurrency: number
  busyWaitMs: number
}

function readPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const parsed = parseNumberWithDefault(env[key], fallback, { integer: true })
  return parsed > 0 ? parsed : fallback
}

export function readTierConfig(env: NodeJS.ProcessEnv = process.env): TierConfig {
  return {
    interactiveTimeoutMs: readPositiveInt(env, 'OM_REPORTS_INTERACTIVE_TIMEOUT_MS', 3_000),
    runTimeoutMs: readPositiveInt(env, 'OM_REPORTS_RUN_TIMEOUT_MS', 15_000),
    asyncTimeoutMs: readPositiveInt(env, 'OM_REPORTS_ASYNC_TIMEOUT_MS', 600_000),
    interactiveMaxScan: readPositiveInt(env, 'OM_REPORTS_INTERACTIVE_MAX_SCAN', 2_000_000),
    runMaxScan: readPositiveInt(env, 'OM_REPORTS_RUN_MAX_SCAN', 20_000_000),
    seqScanWarnRows: readPositiveInt(env, 'OM_REPORTS_SEQSCAN_WARN_ROWS', 5_000_000),
    previewSampleRows: readPositiveInt(env, 'OM_REPORTS_PREVIEW_SAMPLE_ROWS', 50_000),
    tenantConcurrency: readPositiveInt(env, 'OM_REPORTS_TENANT_CONCURRENCY', 4),
    userInteractiveConcurrency: readPositiveInt(env, 'OM_REPORTS_USER_INTERACTIVE_CONCURRENCY', 2),
    busyWaitMs: readPositiveInt(env, 'OM_REPORTS_BUSY_WAIT_MS', 2_000),
  }
}

/** `statement_timeout` for a tier. */
export function tierTimeoutMs(tier: ExecutionTier, config: TierConfig = readTierConfig()): number {
  if (tier === 'interactive') return config.interactiveTimeoutMs
  if (tier === 'run') return config.runTimeoutMs
  return config.asyncTimeoutMs
}

/** Planner estimate the cost guard reads (`EXPLAIN` of the statement about to run). */
export type CostEstimate = {
  /** Rows the plan reads from its scan nodes (sum over leaf scans). */
  scanRows: number
  seqScans: { table: string; rows: number }[]
}

export type CostGuardDecision =
  | { ok: true; estimateRows: number }
  | { ok: false; reason: 'scan_rows' | 'seq_scan'; estimateRows: number; table?: string }

/**
 * Pre-emptive escalation before an `interactive` or `run` statement starts.
 * `async` is never guarded: its budget is the statement timeout.
 *
 * A sequential scan reads its whole table whatever the filter keeps, so it is
 * charged at the table size: `interactive` escalates above
 * `OM_REPORTS_SEQSCAN_WARN_ROWS`, `run` above its own scan budget
 * (`OM_REPORTS_RUN_MAX_SCAN`, never below the warn threshold). A flat 5M
 * threshold on `run` escalated sub-second aggregates over a 5M-row table to
 * async (PERF-05).
 */
export function evaluateCostGuard(
  estimate: CostEstimate,
  tier: ExecutionTier,
  config: TierConfig = readTierConfig(),
): CostGuardDecision {
  const estimateRows = Math.max(0, Math.round(estimate.scanRows))
  if (tier === 'async') return { ok: true, estimateRows }
  const maxScan = tier === 'interactive' ? config.interactiveMaxScan : config.runMaxScan
  if (estimateRows > maxScan) return { ok: false, reason: 'scan_rows', estimateRows }
  const seqScanLimit = tier === 'interactive' ? config.seqScanWarnRows : Math.max(config.seqScanWarnRows, config.runMaxScan)
  const heavySeqScan = estimate.seqScans.find((scan) => scan.rows > seqScanLimit)
  if (heavySeqScan) return { ok: false, reason: 'seq_scan', estimateRows, table: heavySeqScan.table }
  return { ok: true, estimateRows }
}
