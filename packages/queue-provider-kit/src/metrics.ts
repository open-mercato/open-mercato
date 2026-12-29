import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  hasTelemetryJobObserver,
  hasTelemetryMetricConsumer,
  recordTelemetryJobExecution,
  recordTelemetryMetric,
} from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('queue')

export type QueueJobExecutionOutcome = 'ok' | 'failed'

export type RecordJobExecutionInput = {
  queueName: string
  attemptNumber: number
  availableAtMs?: number
  startedAtMs?: number
  durationMs: number
  outcome: QueueJobExecutionOutcome
  /** Observability-only tenant UUID from `metadata._tenant` (never emitted to OTel metric labels). */
  tenantId?: string | null
}

export function parseTimestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * Record queue wait-time, job-duration, and retry metrics through the shared
 * telemetry bridge, and forward job execution details (including optional
 * observability-only `tenantId`) exclusively to the registered job observer.
 *
 * Cheap no-op when neither a metric consumer nor a job observer is active,
 * clamps negative waits/durations to `0`, and swallows telemetry sink errors so
 * queue execution is never disrupted.
 */
export function recordJobExecution(input: RecordJobExecutionInput): void {
  const { queueName, attemptNumber, availableAtMs, startedAtMs, durationMs, outcome, tenantId } = input
  if (typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer()) {
    try {
      if (
        typeof availableAtMs === 'number' &&
        Number.isFinite(availableAtMs) &&
        typeof startedAtMs === 'number' &&
        Number.isFinite(startedAtMs)
      ) {
        const waitSeconds = Math.max(0, startedAtMs - availableAtMs) / 1000
        recordTelemetryMetric({
          kind: 'histogram',
          name: 'om.queue.wait_time',
          value: waitSeconds,
          labels: { 'queue.name': queueName },
          unit: 's',
        })
      }

      if (typeof durationMs === 'number' && Number.isFinite(durationMs)) {
        const durationSeconds = Math.max(0, durationMs) / 1000
        recordTelemetryMetric({
          kind: 'histogram',
          name: 'om.queue.job.duration',
          value: durationSeconds,
          labels: { 'queue.name': queueName, outcome },
          unit: 's',
        })
      }

      if (typeof attemptNumber === 'number' && Number.isFinite(attemptNumber) && attemptNumber > 1) {
        recordTelemetryMetric({
          kind: 'counter',
          name: 'om.queue.job.retries',
          value: 1,
          labels: { 'queue.name': queueName },
          unit: '{job}',
        })
      }
    } catch (error) {
      // Do not call reportError here: re-entering the telemetry sink after a
      // metric recording failure can cascade or recurse.
      logger.warn('Failed to record queue execution metrics to telemetry', {
        queueName,
        err: error instanceof Error ? error : new Error(String(error)),
      })
    }
  }

  if (typeof hasTelemetryJobObserver === 'function' && hasTelemetryJobObserver()) {
    const normalizedDurationMs =
      typeof durationMs === 'number' && Number.isFinite(durationMs)
        ? Math.max(0, durationMs)
        : 0
    recordTelemetryJobExecution({
      queueName,
      attemptNumber,
      durationMs: normalizedDurationMs,
      outcome,
      tenantId: tenantId ?? null,
    })
  }
}

/**
 * Record that a job exhausted all retry attempts on `queueName`.
 *
 * Cheap no-op when telemetry is off (`recordTelemetryMetric` returns `false`),
 * and swallows telemetry sink errors with a warning so queue failure handling
 * is never disrupted.
 */
export function recordJobExhausted(queueName: string): void {
  try {
    recordTelemetryMetric({
      kind: 'counter',
      name: 'om.queue.job.exhausted',
      value: 1,
      labels: { 'queue.name': queueName },
      unit: '{job}',
    })
  } catch (error) {
    // Do not call reportError here: re-entering the telemetry sink after a
    // metric recording failure can cascade or recurse.
    logger.warn('Failed to record queue exhausted metric to telemetry', {
      queueName,
      err: error instanceof Error ? error : new Error(String(error)),
    })
  }
}
