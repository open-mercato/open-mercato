export {
  getTelemetryRuntime,
  hasTelemetryHttpObserver,
  hasTelemetryJobObserver,
  hasTelemetryMetricObserver,
  recordTelemetryHttpDuration,
  recordTelemetryJobExecution,
  recordTelemetryMetric,
  registerTelemetryErrorReporter,
  registerTelemetryRuntime,
  resetTelemetryObserversForTests,
  resetTelemetryRuntime,
  startWorkerTelemetryObservers,
  withTelemetryTracingSuppressed,
} from '@open-mercato/shared/lib/telemetry/runtime'
export { resetDeferredShutdownForTests } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
