import { estimateReportCost, withSoftTimeout, type ExecutionInput, type ExecutionResult } from './execute'
import { acquireReportSlot } from './concurrency'
import { evaluateCostGuard, readTierConfig, tierTimeoutMs, type CostEstimate, type ExecutionTier, type TierConfig } from './tiers'
import { ReportTimeoutError } from './sql/errors'

export type TieredRunOutcome =
  | { status: 'ok'; result: ExecutionResult; mode: 'full' | 'sample'; estimateRows: number | null }
  /** `interactive`: over budget even as a sample. The UI offers "Run in background". */
  | { status: 'too_heavy'; reason: TooHeavyReason; estimateRows: number | null }
  /** `run`: over budget; the caller dispatches an async run (202). */
  | { status: 'escalate'; reason: TooHeavyReason; estimateRows: number | null }

export type TooHeavyReason = 'scan_rows' | 'seq_scan' | 'timeout'

export type TieredRunOptions = {
  tier: Exclude<ExecutionTier, 'async'>
  input: ExecutionInput
  /** Runs the statement (route passes the cache-wrapped executor). */
  execute: (input: ExecutionInput) => Promise<ExecutionResult>
  /** Interactive aggregate previews may degrade to sample mode. */
  allowSample?: boolean
  /**
   * Cache-only lookup tried before the concurrency slot and the cost guard:
   * a hit answers at once, so cached tiles never queue behind real queries.
   */
  peek?: (input: ExecutionInput) => Promise<ExecutionResult | null>
  /** Skip the `EXPLAIN` guard (e.g. a materialised read already answered). */
  skipCostGuard?: boolean
  /**
   * Identity of the result (tier + result cache key). Concurrent runs with
   * the same key share one tiered run (slot, cost guard, statement) instead
   * of each queueing for a slot: 20 viewers opening a cold dashboard run
   * each tile once. A shared run that fails is retried as an own run.
   */
  shareKey?: string
  config?: TierConfig
  /** Test seam for the planner estimate. */
  estimate?: (input: ExecutionInput) => Promise<CostEstimate | null>
}

/**
 * Run a report inside a tier's budget (spec 3 §1-§4):
 *   0. answer a result-cache hit (`peek`) without a slot or an `EXPLAIN`
 *   1. take the tenant (and, for `interactive`, user) concurrency slot — `ReportsBusyError` (429) when busy
 *   2. cost guard: `EXPLAIN` the statement and escalate before it starts when over the tier's scan budget
 *   3. run with the tier's `statement_timeout` (soft timeout for flat lists, which run on the QueryEngine)
 *   4. over budget: `interactive` retries aggregates as a sample, then reports `too_heavy`; `run` escalates
 * Never hangs: every path ends within the tier's budget (plus one sample attempt).
 */
export async function runInTier(options: TieredRunOptions): Promise<TieredRunOutcome> {
  const config = options.config ?? readTierConfig()
  const { tier, input } = options
  const timeoutMs = tierTimeoutMs(tier, config)
  const isAggregate = input.definition.type !== 'flat_list'
  const canSample = tier === 'interactive' && options.allowSample === true && isAggregate
  if (options.peek) {
    const hit = await options.peek({ ...input, timeoutMs }).catch(() => null)
    if (hit) return { status: 'ok', result: hit, mode: 'full', estimateRows: null }
    if (canSample) {
      const sample = await options.peek({ ...input, timeoutMs, sampleRows: config.previewSampleRows }).catch(() => null)
      if (sample) return { status: 'ok', result: sample, mode: 'sample', estimateRows: null }
    }
  }
  if (options.shareKey) {
    const shareKey = options.shareKey
    const existing = inFlightTieredRuns.get(shareKey)
    if (existing) {
      const shared = await awaitUnlessAborted(existing, input.signal).catch(() => null)
      if (shared) return shared
    } else {
      // Registered in the same tick as the lookup, so two callers cannot both lead.
      const pending = runTiered(options, config, timeoutMs, isAggregate, canSample)
      inFlightTieredRuns.set(shareKey, pending)
      pending.then(
        () => { if (inFlightTieredRuns.get(shareKey) === pending) inFlightTieredRuns.delete(shareKey) },
        () => { if (inFlightTieredRuns.get(shareKey) === pending) inFlightTieredRuns.delete(shareKey) },
      )
      return pending
    }
  }
  return runTiered(options, config, timeoutMs, isAggregate, canSample)
}

/** Tiered runs in flight in this process, by `shareKey`. */
const inFlightTieredRuns = new Map<string, Promise<TieredRunOutcome>>()

function awaitUnlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err) },
    )
  })
}

async function runTiered(
  options: TieredRunOptions,
  config: TierConfig,
  timeoutMs: number,
  isAggregate: boolean,
  canSample: boolean,
): Promise<TieredRunOutcome> {
  const { tier, input } = options
  const release = await acquireReportSlot({ tier, tenantId: input.tenantId, userId: input.userId, signal: input.signal }, config)
  try {
    let estimateRows: number | null = null
    let sampleFirst = false
    // Flat lists read one keyset page with a capped count: bounded by design, guarded by the soft timeout only.
    if (!options.skipCostGuard && isAggregate) {
      const estimate = await (options.estimate ?? estimateReportCost)({ ...input, timeoutMs })
      if (estimate) {
        const decision = evaluateCostGuard(estimate, tier, config)
        estimateRows = decision.estimateRows
        if (!decision.ok) {
          if (!canSample) return overBudget(tier, decision.reason, estimateRows)
          sampleFirst = true
        }
      }
    }

    const runOnce = async (sampleRows?: number): Promise<ExecutionResult> => {
      const attempt = { ...input, timeoutMs, ...(sampleRows ? { sampleRows } : {}) }
      const work = options.execute(attempt)
      return isAggregate ? work : withSoftTimeout(work, timeoutMs)
    }

    if (!sampleFirst) {
      try {
        const result = await runOnce()
        return { status: 'ok', result, mode: 'full', estimateRows }
      } catch (err) {
        if (!(err instanceof ReportTimeoutError)) throw err
        if (!canSample) return overBudget(tier, 'timeout', estimateRows)
      }
    }
    try {
      const result = await runOnce(config.previewSampleRows)
      return { status: 'ok', result, mode: 'sample', estimateRows }
    } catch (err) {
      if (err instanceof ReportTimeoutError) return overBudget(tier, 'timeout', estimateRows)
      throw err
    }
  } finally {
    release()
  }
}

function overBudget(tier: TieredRunOptions['tier'], reason: TooHeavyReason, estimateRows: number | null): TieredRunOutcome {
  return tier === 'run' ? { status: 'escalate', reason, estimateRows } : { status: 'too_heavy', reason, estimateRows }
}
