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

let metricFailureReported = false

function recordEncryptionMetric(point: TelemetryMetricPoint): void {
  try {
    recordTelemetryMetric(point)
  } catch (err) {
    if (metricFailureReported) return
    metricFailureReported = true
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'telemetry',
        code: 'telemetry.encryption_metric_failed',
        attributes: { metric: point.name },
      })
    } catch {
      // Avoid re-entering error reporting if the telemetry sink itself fails.
    }
    logger.warn('Failed to record tenant encryption telemetry metric', {
      metric: point.name,
      err,
    })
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
  metricFailureReported = false
}
