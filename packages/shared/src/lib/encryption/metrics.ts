import { createLogger } from '../logger'
import {
  getTelemetryRuntime,
  recordTelemetryMetric,
  type TelemetryMetricPoint,
} from '../telemetry/runtime'

const logger = createLogger('shared').child({ component: 'encryption' })

/** @internal */
export const ENCRYPTION_DEK_CACHE_METRIC = 'om.encryption.dek_cache'

/** @internal */
export const ENCRYPTION_DECRYPT_DURATION_METRIC = 'om.encryption.decrypt.duration'

/** @internal */
export type DekCacheLayer = 'service' | 'derived'

/** @internal */
export type DekCacheOutcome = 'hit' | 'miss' | 'coalesced'

const METRIC_FAILURE_GUARD_KEY = Symbol.for('@open-mercato/shared/encryption-metric-failure-guard')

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

/** @internal */
export function isEncryptionMetricsActive(): boolean {
  return typeof getTelemetryRuntime()?.recordMetric === 'function'
}

/** @internal */
export function recordDekCacheMetric(cache: DekCacheLayer, outcome: DekCacheOutcome): void {
  if (!isEncryptionMetricsActive()) return
  recordEncryptionMetric({
    kind: 'counter',
    name: ENCRYPTION_DEK_CACHE_METRIC,
    value: 1,
    labels: { cache, outcome },
    unit: '{lookup}',
  })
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
