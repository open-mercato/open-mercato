export type TelemetryTraceCarrier = Record<string, string>

export type TelemetrySpanAttributes = Record<string, string | number | boolean | undefined>

export type TelemetryMetricLabels = Record<string, string | number | boolean | undefined>

export type TelemetrySpanKind = 'internal' | 'server' | 'client' | 'producer' | 'consumer'

export type TelemetryMetricPoint = {
  kind: 'counter' | 'histogram' | 'gauge'
  name: string
  value: number
  labels?: TelemetryMetricLabels
  unit?: string
}

export type TelemetryMetricCollector = () => void

/** The subset of the telemetry package's `Span` that bridge consumers need. */
export type TelemetrySpan = {
  setAttributes(attributes: TelemetrySpanAttributes): void
  /**
   * Rename an in-flight span whose identity is only known once it has run.
   * Optional so a bootstrap predating it still satisfies the contract — call it
   * as `span.updateName?.(…)`.
   */
  updateName?(name: string): void
}

export type TelemetrySpanOptions = {
  kind?: TelemetrySpanKind
  attributes?: TelemetrySpanAttributes
  /** Start a new trace so the sampler decides for this span alone. */
  root?: boolean
  /** Causal links to other traces, as W3C carriers. */
  links?: TelemetryTraceCarrier[]
}

export type TelemetryRuntime = {
  /**
   * True only when the active SDK may safely use the process-global W3C
   * propagator for cross-boundary extraction.
   */
  canUseGlobalTracePropagation(): boolean
  captureTraceContext(): TelemetryTraceCarrier
  continueTrace<T>(
    carrier: TelemetryTraceCarrier | undefined,
    name: string,
    fn: () => T,
    options?: { kind?: 'internal' | 'server' | 'client' | 'producer' | 'consumer' },
  ): T
  /**
   * Optional so an older bootstrap that predates span support still satisfies
   * the contract; consumers go through `withTelemetrySpan` and degrade to
   * running `fn` untraced.
   */
  withSpan?<T>(name: string, fn: (span: TelemetrySpan) => T, options?: TelemetrySpanOptions): T
  recordMetric?(point: TelemetryMetricPoint): void
  recordHistogram?(
    name: string,
    value: number,
    labels?: TelemetryMetricLabels,
    unit?: string,
  ): void
  recordHttpDuration(method: string, route: string, status: number, startedAt: number): void
  reportError(
    error: unknown,
    context?: {
      module?: string
      /**
       * Stable, enumerated fingerprint (`module.reason`) the backend groups on.
       * Optional so a bootstrap predating it still satisfies the contract — an
       * older bridge simply ignores the field.
       */
      code?: string
      attributes?: Record<string, string | number | boolean | undefined>
    },
  ): void
  shutdown(): Promise<void>
}

const GLOBAL_KEY = Symbol.for('@open-mercato/shared.telemetryRuntime')
const ENABLED_BACKENDS = new Set(['console', 'signoz', 'newrelic', 'otlp'])

export type TelemetryMetricObserver = (point: TelemetryMetricPoint) => void

type TelemetryRuntimeStore = {
  active?: TelemetryRuntime
  metricObserver?: TelemetryMetricObserver
  metricObserverErrors?: number
  errorReporters?: Set<TelemetryRuntime['reportError']>
  metricCollectors?: Set<TelemetryMetricCollector>
}

function store(): TelemetryRuntimeStore {
  const globalStore = globalThis as unknown as Record<symbol, TelemetryRuntimeStore | undefined>
  let current = globalStore[GLOBAL_KEY]
  if (!current) {
    current = {}
    globalStore[GLOBAL_KEY] = current
  }
  return current
}

/**
 * This check is intentionally owned by shared code so hosts can decide whether
 * to dynamically import the telemetry package without evaluating that package.
 */
export function isTelemetryBackendEnabled(raw?: string): boolean {
  const value = raw ?? (
    typeof process === 'undefined'
      ? undefined
      : process.env.TELEMETRY_BACKEND
  )
  return ENABLED_BACKENDS.has((value ?? '').trim().toLowerCase())
}

export function registerTelemetryRuntime(runtime: TelemetryRuntime): () => void {
  store().active = runtime
  return () => {
    const current = store()
    if (current.active === runtime) current.active = undefined
  }
}

export function getTelemetryRuntime(): TelemetryRuntime | undefined {
  return store().active
}

export function registerTelemetryErrorReporter(reporter: TelemetryRuntime['reportError']): () => void {
  const current = store()
  current.errorReporters ??= new Set()
  current.errorReporters.add(reporter)
  return () => {
    current.errorReporters?.delete(reporter)
  }
}

export function reportTelemetryError(...args: Parameters<TelemetryRuntime['reportError']>): void {
  const runtime = getTelemetryRuntime()
  const reporters = Array.from(store().errorReporters ?? [])
  let runtimeReporter: TelemetryRuntime['reportError'] | undefined
  if (runtime) {
    try {
      runtimeReporter = runtime.reportError
      runtimeReporter?.call(runtime, ...args)
    } catch {
      // Re-reporting a sink failure here would re-enter error dispatch.
    }
  }
  for (const reporter of reporters) {
    if (reporter === runtimeReporter) continue
    try {
      reporter(...args)
    } catch {
      continue
    }
  }
}

/**
 * PoC seam (poc/apm-phase0 branch only): a second, in-process consumer of every
 * `recordTelemetryMetric` point, independent of the OTLP runtime. With nothing
 * registered the cost is one property read.
 */
export function registerTelemetryMetricObserver(observer: TelemetryMetricObserver): () => void {
  const current = store()
  current.metricObserver = observer
  return () => {
    if (current.metricObserver === observer) current.metricObserver = undefined
  }
}

export function readTelemetryMetricObserverErrorCount(): number {
  return store().metricObserverErrors ?? 0
}

export function recordTelemetryMetric(point: TelemetryMetricPoint): boolean {
  const current = store()
  const observer = current.metricObserver
  if (observer) {
    try {
      observer(point)
    } catch {
      current.metricObserverErrors = (current.metricObserverErrors ?? 0) + 1
    }
  }
  const runtime = current.active
  if (!runtime?.recordMetric) return false
  runtime.recordMetric(point)
  return true
}

export function registerTelemetryMetricCollector(collector: TelemetryMetricCollector): () => void {
  const current = store()
  current.metricCollectors ??= new Set()
  current.metricCollectors.add(collector)
  return () => {
    current.metricCollectors?.delete(collector)
  }
}

export function collectTelemetryMetrics(onError?: (error: Error) => void): void {
  const collectors = Array.from(store().metricCollectors ?? [])
  for (const collector of collectors) {
    try {
      collector()
    } catch (error) {
      const failure = error instanceof Error
        ? error
        : new Error('[internal] Telemetry metric collector failed with a non-Error value')
      try {
        getTelemetryRuntime()?.reportError(failure, {
          module: 'telemetry',
          code: 'telemetry.metric_collector_failed',
        })
      } catch {}
      try {
        onError?.(failure)
      } catch (callbackError) {
        try {
          getTelemetryRuntime()?.reportError(callbackError, {
            module: 'telemetry',
            code: 'telemetry.metric_collector_callback_failed',
          })
        } catch {}
      }
    }
  }
}

/** Test-only: clear the process-wide telemetry bridge. */
export function resetTelemetryRuntime(): void {
  store().active = undefined
}

/** Test-only: clear process-wide metric collectors registered by shared owners. */
export function resetTelemetryMetricCollectors(): void {
  store().metricCollectors?.clear()
}

const NOOP_SPAN: TelemetrySpan = { setAttributes() {} }

/**
 * Run `fn` inside a span, from a package that must not depend on
 * `@open-mercato/telemetry`. With telemetry off this is `fn` plus one global
 * lookup — no span object is allocated and the OTEL SDK is never reached.
 *
 * Pass `root: true` for the unit of work a long-lived job should be sampled and
 * rendered by (a batch, a page) so the job is not one trace under one sampling
 * decision, and `links` to keep the causal chain back to what triggered it.
 */
export function withTelemetrySpan<T>(
  name: string,
  fn: (span: TelemetrySpan) => T,
  options?: TelemetrySpanOptions,
): T {
  const runtime = getTelemetryRuntime()
  if (!runtime?.withSpan) return fn(NOOP_SPAN)
  return runtime.withSpan(name, fn, options)
}

/**
 * The active trace as a carrier, for use as a `links` entry. `undefined` when
 * telemetry is off or nothing is active, which `withTelemetrySpan` treats as
 * "no link" rather than an invalid one.
 */
export function captureTelemetryTrace(): TelemetryTraceCarrier | undefined {
  const carrier = getTelemetryRuntime()?.captureTraceContext()
  return carrier && Object.keys(carrier).length > 0 ? carrier : undefined
}
