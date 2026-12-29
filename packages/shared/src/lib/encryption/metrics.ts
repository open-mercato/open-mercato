import { createLogger } from '../logger'
import {
  getTelemetryRuntime,
  hasTelemetryMetricConsumer,
  recordTelemetryMetric,
  registerTelemetryMetricCollector,
  type TelemetryMetricCollector,
  type TelemetryMetricPoint,
} from '../telemetry/runtime'

const logger = createLogger('shared').child({ component: 'encryption' })

/** @internal */
export const ENCRYPTION_DEK_CACHE_METRIC = 'om.encryption.dek_cache'

/** @internal */
export const ENCRYPTION_DECRYPT_DURATION_METRIC = 'om.encryption.decrypt.duration'

/** @internal Flush a coalesced DEK cache counter bucket once it reaches this many lookups. */
export const DEK_CACHE_FLUSH_THRESHOLD = 256

/** @internal Deterministic 1-in-N sampling cadence for per-row decrypt duration timing (power of 2). */
export const DECRYPT_DURATION_SAMPLE_EVERY = 16

/** @internal */
export type DekCacheLayer = 'service' | 'derived'

/** @internal */
export type DekCacheOutcome = 'hit' | 'miss' | 'coalesced'

const METRIC_FAILURE_GUARD_KEY = Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')
const ENCRYPTION_METRICS_STATE_KEY = Symbol.for('@open-mercato/shared/encryption-metrics-state')

const DEK_CACHE_SLOTS: readonly {
  readonly labels: Readonly<{ cache: DekCacheLayer; outcome: DekCacheOutcome }>
}[] = [
  { labels: Object.freeze({ cache: 'service', outcome: 'hit' }) },
  { labels: Object.freeze({ cache: 'service', outcome: 'miss' }) },
  { labels: Object.freeze({ cache: 'service', outcome: 'coalesced' }) },
  { labels: Object.freeze({ cache: 'derived', outcome: 'hit' }) },
  { labels: Object.freeze({ cache: 'derived', outcome: 'miss' }) },
  { labels: Object.freeze({ cache: 'derived', outcome: 'coalesced' }) },
]

type EncryptionMetricsState = {
  dekCounts: number[]
  decryptSampleCounter: number
  collectorRegistered: boolean
  collector: TelemetryMetricCollector
}

function dekCacheSlotIndex(cache: DekCacheLayer, outcome: DekCacheOutcome): number {
  const layerOffset = cache === 'service' ? 0 : 3
  const outcomeOffset = outcome === 'hit' ? 0 : outcome === 'miss' ? 1 : 2
  return layerOffset + outcomeOffset
}

function getReportedMetricFailures(): Set<string> {
  const globalState = globalThis as typeof globalThis & {
    [METRIC_FAILURE_GUARD_KEY]?: Set<string>
  }
  let failures = globalState[METRIC_FAILURE_GUARD_KEY]
  if (!failures) {
    failures = new Set<string>()
    globalState[METRIC_FAILURE_GUARD_KEY] = failures
  }
  return failures
}

function getEncryptionMetricsState(): EncryptionMetricsState {
  const globalState = globalThis as typeof globalThis & {
    [ENCRYPTION_METRICS_STATE_KEY]?: EncryptionMetricsState
  }
  let state = globalState[ENCRYPTION_METRICS_STATE_KEY]
  if (!state) {
    state = {
      dekCounts: [0, 0, 0, 0, 0, 0],
      decryptSampleCounter: 0,
      collectorRegistered: false,
      collector: () => flushEncryptionMetrics(),
    }
    globalState[ENCRYPTION_METRICS_STATE_KEY] = state
  }
  return state
}

function recordEncryptionMetric(point: TelemetryMetricPoint): void {
  const reportedMetricFailures = getReportedMetricFailures()
  try {
    recordTelemetryMetric(point)
    if (reportedMetricFailures.size > 0) reportedMetricFailures.delete(point.name)
  } catch (err) {
    if (reportedMetricFailures.has(point.name)) return
    reportedMetricFailures.add(point.name)
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'telemetry',
        code: 'telemetry.encryption_metric_failed',
        attributes: { metric: point.name },
      })
    } catch {
      // Avoid re-entering error reporting if the telemetry sink itself fails.
    }
    try {
      logger.warn('Failed to record tenant encryption telemetry metric', {
        metric: point.name,
        err,
      })
    } catch {
      // Never let a failing log sink break DEK resolution or decryption.
    }
  }
}

function flushDekCacheSlot(state: EncryptionMetricsState, slot: number): void {
  const count = state.dekCounts[slot]
  if (count <= 0) return
  state.dekCounts[slot] = 0
  const meta = DEK_CACHE_SLOTS[slot]
  recordEncryptionMetric({
    kind: 'counter',
    name: ENCRYPTION_DEK_CACHE_METRIC,
    value: count,
    labels: meta.labels,
    unit: '{lookup}',
  })
}

/** @internal */
export function isEncryptionMetricsActive(): boolean {
  return typeof hasTelemetryMetricConsumer === 'function'
    ? hasTelemetryMetricConsumer()
    : typeof getTelemetryRuntime?.()?.recordMetric === 'function'
}

/** @internal */
export function recordDekCacheMetric(cache: DekCacheLayer, outcome: DekCacheOutcome): void {
  if (!isEncryptionMetricsActive()) return
  const state = getEncryptionMetricsState()
  if (!state.collectorRegistered) {
    registerTelemetryMetricCollector(state.collector)
    state.collectorRegistered = true
  }
  const slot = dekCacheSlotIndex(cache, outcome)
  const next = state.dekCounts[slot] + 1
  state.dekCounts[slot] = next
  if (next >= DEK_CACHE_FLUSH_THRESHOLD) {
    flushDekCacheSlot(state, slot)
  }
}

/** @internal Flush buffered DEK cache counter deltas to the active telemetry runtime. */
export function flushEncryptionMetrics(): void {
  if (!isEncryptionMetricsActive()) return
  const state = getEncryptionMetricsState()
  for (let slot = 0; slot < state.dekCounts.length; slot += 1) {
    if (state.dekCounts[slot] > 0) {
      flushDekCacheSlot(state, slot)
    }
  }
}

/** @internal Deterministic 1-in-N sampler for per-row decrypt duration timing. */
export function shouldSampleDecryptDuration(): boolean {
  const state = getEncryptionMetricsState()
  const index = state.decryptSampleCounter
  state.decryptSampleCounter = (index + 1) >>> 0
  return (index & (DECRYPT_DURATION_SAMPLE_EVERY - 1)) === 0
}

/** @internal */
export function recordDecryptDurationMetric(durationSeconds: number): void {
  if (!isEncryptionMetricsActive()) return
  recordEncryptionMetric({
    kind: 'histogram',
    name: ENCRYPTION_DECRYPT_DURATION_METRIC,
    value: Math.max(0, durationSeconds),
    unit: 's',
  })
}

/** @internal Test-only reset for the warn-once metric failure guard. */
export function resetEncryptionMetricsFailureGuardForTests(): void {
  getReportedMetricFailures().clear()
}

/** @internal Test-only reset for buffered DEK counters, sampling state, and failure guard. */
export function resetEncryptionMetricsForTests(): void {
  getReportedMetricFailures().clear()
  const state = getEncryptionMetricsState()
  state.dekCounts.fill(0)
  state.decryptSampleCounter = 0
  state.collectorRegistered = false
}
