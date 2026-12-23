import { createLogger } from '../logger'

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

export type TelemetryMetricObserver = (point: TelemetryMetricPoint) => void

export type TelemetryHttpEvent = {
  readonly method: string
  readonly route: string
  readonly moduleId?: string
  readonly status: number
  readonly durationMs: number
  /** Wall-clock `Date.now()` timestamp when the request started (for OTel & logs). */
  readonly wallStartEpochMs: number
  /** Observability-only tenant UUID (never authorization; never emitted to OTel metric labels). */
  readonly tenantId?: string | null
}

export type TelemetryHttpObserver = (event: TelemetryHttpEvent) => void

export type RecordTelemetryHttpDurationOptions = {
  /** Skip notifying the registered HTTP observer (e.g. `/api/apm/*` self-calls) while still recording OTel HTTP duration. */
  readonly skipApmObserver?: boolean
}

export type TelemetryJobEvent = {
  readonly queueName: string
  readonly attemptNumber: number
  readonly durationMs: number
  readonly outcome: 'ok' | 'failed'
  /** Observability-only tenant UUID from `metadata._tenant` (never authorization; never emitted to OTel metric labels). */
  readonly tenantId?: string | null
}

export type TelemetryJobObserver = (event: TelemetryJobEvent) => void

export type TelemetryRateLimitOutcome =
  | 'limited_429'
  | 'fail_closed_503'
  | 'fail_open_degraded'

export type TelemetryRateLimitSource =
  | 'store'
  | 'admission'
  | 'api_key_verify'
  | 'http_fallback'

export type TelemetryRateLimitClientKindHint =
  | 'ip'
  | 'user'
  | 'api_key'
  | 'tenant'
  | 'fallback'
  | 'unknown'

export type TelemetryRateLimitEvent = {
  readonly outcome: TelemetryRateLimitOutcome
  readonly source: TelemetryRateLimitSource
  /** Policy identifier: `config.keyPrefix` (store), `decision.policyId` (admission), or `'api_key_verification'` / `'custom_429'`. */
  readonly policyKey: string
  /** Strategy or provider ID (e.g. `'memory'`, `'redis'`, `'provider:open-mercato/aws-elasticache'`, `'open-mercato/vercel-firewall'`). */
  readonly providerId?: string
  /** Canonical matched route pattern (e.g. `'/auth/login'`, `'/customers/people'`), never raw URL with entity IDs. */
  readonly route: string
  readonly method: string
  readonly moduleId?: string
  /** Observability-only tenant & org UUIDs (never authorization; never emitted to OTel metric labels). */
  readonly tenantId?: string | null
  readonly organizationId?: string | null
  /** Hint of client subject kind when known at emitter (`'ip' | 'user' | 'api_key' | 'tenant' | 'fallback' | 'unknown'`). */
  readonly clientKindHint?: TelemetryRateLimitClientKindHint
  /** In-process-only raw limiter/subject key for normalization, fast keyed HLL hashing, and flush-time keyed HMAC hashing of surviving offenders; NEVER logged, persisted, or exported to OTel. */
  readonly clientKey?: string | null
  readonly retryAfterSec?: number
  readonly reason?: string
}

export type TelemetryRateLimitObserver = (event: TelemetryRateLimitEvent) => void

export type WorkerTelemetryStarter = (ctx: { role: 'worker' }) => Promise<void> | void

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
  /**
   * Optional tracing-suppression bridge so dual-mode in-process observers can
   * suppress auto-instrumented child spans (e.g. APM DB writes under OTel `pg`)
   * without importing `@opentelemetry/*` outside `@open-mercato/telemetry`.
   */
  withTracingSuppressed?<T>(fn: () => T): T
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
const OBSERVER_WARN_THROTTLE_MS = 30_000

type TelemetryRuntimeStore = {
  active?: TelemetryRuntime
  errorReporters?: Set<TelemetryRuntime['reportError']>
  metricCollectors?: Set<TelemetryMetricCollector>
  metricObserver?: TelemetryMetricObserver
  httpObserver?: TelemetryHttpObserver
  jobObserver?: TelemetryJobObserver
  rateLimitObserver?: TelemetryRateLimitObserver
  workerStarters?: Map<string, WorkerTelemetryStarter>
  workerStartedPromises?: Map<string, Promise<void>>
  warningLoggedAt?: Map<string, number>
}

function logThrottledObserverWarning(
  key: string,
  message: string,
  fields?: Record<string, unknown>,
): void {
  const current = store()
  current.warningLoggedAt ??= new Map()
  const now = Date.now()
  const lastLoggedAt = current.warningLoggedAt.get(key)
  if (lastLoggedAt !== undefined && now - lastLoggedAt < OBSERVER_WARN_THROTTLE_MS) return
  current.warningLoggedAt.set(key, now)
  try {
    // Do not call reportTelemetryError here: observer failures must never recurse into telemetry sinks.
    const baseLogger = createLogger('shared')
    const observerLogger = typeof baseLogger?.child === 'function'
      ? baseLogger.child({ component: 'telemetry' })
      : baseLogger
    observerLogger?.warn?.(message, fields)
  } catch {
    // Logging an observer failure must never disrupt hot-path execution.
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as PromiseLike<unknown>).then === 'function'
  )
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
 * Register the single process-wide metric observer slot (for example, an
 * in-process APM consumer).
 *
 * Collector-pull ownership: pull-based gauges and coalesced counters (DB pool,
 * replica, cache fallback, DEK cache, audit logs) emit only when
 * `collectTelemetryMetrics()` runs. When an OTel runtime is registered,
 * `@open-mercato/telemetry`'s `initTelemetry()` starts `startRuntimeMetrics()`
 * immediately after `registerTelemetryRuntime(...)` (`packages/telemetry/src/init.ts`),
 * which pulls collectors and fans every point into both OTel and this observer.
 * When no OTel runtime is active (APM-only mode), the observer owner MUST drive
 * `collectTelemetryMetrics(onError)` on its own timer and skip each tick
 * whenever `getTelemetryRuntime()` is set, keeping at most one puller active.
 */
export function registerTelemetryMetricObserver(observer: TelemetryMetricObserver): () => void {
  const current = store()
  if (current.metricObserver && current.metricObserver !== observer) {
    logThrottledObserverWarning(
      'metricObserver:overwrite',
      'Replacing existing telemetry metric observer registration',
    )
  }
  current.metricObserver = observer
  return () => {
    const target = store()
    if (target.metricObserver === observer) target.metricObserver = undefined
  }
}

export function hasTelemetryMetricObserver(): boolean {
  return Boolean(store().metricObserver)
}

export function hasTelemetryMetricConsumer(): boolean {
  const current = store()
  return Boolean(current.active?.recordMetric || current.active?.recordHistogram || current.metricObserver)
}

export function recordTelemetryMetric(point: TelemetryMetricPoint): boolean {
  const current = store()
  const runtime = current.active
  const observer = current.metricObserver
  if (!runtime && !observer) return false

  let recordedByRuntime = false
  let hasRuntimeError = false
  let runtimeError: unknown
  if (runtime?.recordMetric) {
    try {
      runtime.recordMetric(point)
      recordedByRuntime = true
    } catch (err) {
      hasRuntimeError = true
      runtimeError = err
    }
  } else if (point.kind === 'histogram' && runtime?.recordHistogram) {
    try {
      runtime.recordHistogram(point.name, point.value, point.labels, point.unit)
      recordedByRuntime = true
    } catch (err) {
      hasRuntimeError = true
      runtimeError = err
    }
  }

  if (observer) {
    try {
      const result: unknown = observer(point)
      if (isThenable(result)) {
        result.then(undefined, (err: unknown) => {
          logThrottledObserverWarning(
            `metricObserver:error:${point.name}`,
            'Telemetry metric observer rejected',
            { metric: point.name, err },
          )
        })
      }
    } catch (err) {
      logThrottledObserverWarning(
        `metricObserver:error:${point.name}`,
        'Telemetry metric observer threw',
        { metric: point.name, err },
      )
    }
  }

  if (hasRuntimeError) throw runtimeError
  return recordedByRuntime || Boolean(observer)
}

export function registerTelemetryHttpObserver(observer: TelemetryHttpObserver): () => void {
  const current = store()
  if (current.httpObserver && current.httpObserver !== observer) {
    logThrottledObserverWarning(
      'httpObserver:overwrite',
      'Replacing existing telemetry HTTP observer registration',
    )
  }
  current.httpObserver = observer
  return () => {
    const target = store()
    if (target.httpObserver === observer) target.httpObserver = undefined
  }
}

export function hasTelemetryHttpObserver(): boolean {
  return Boolean(store().httpObserver)
}

export function recordTelemetryHttpDuration(
  event: TelemetryHttpEvent,
  options?: RecordTelemetryHttpDurationOptions,
): void {
  const current = store()
  const runtime = current.active
  const observer = options?.skipApmObserver === true ? undefined : current.httpObserver
  if (!runtime && !observer) return

  let hasRuntimeError = false
  let runtimeError: unknown
  if (runtime?.recordHttpDuration) {
    try {
      runtime.recordHttpDuration(event.method, event.route, event.status, event.wallStartEpochMs)
    } catch (err) {
      hasRuntimeError = true
      runtimeError = err
    }
  }

  if (observer) {
    try {
      const result: unknown = observer(event)
      if (isThenable(result)) {
        result.then(undefined, (err: unknown) => {
          logThrottledObserverWarning(
            `httpObserver:error:${event.route}`,
            'Telemetry HTTP observer rejected',
            { method: event.method, route: event.route, status: event.status, err },
          )
        })
      }
    } catch (err) {
      logThrottledObserverWarning(
        `httpObserver:error:${event.route}`,
        'Telemetry HTTP observer threw',
        { method: event.method, route: event.route, status: event.status, err },
      )
    }
  }

  if (hasRuntimeError) throw runtimeError
}

export function registerTelemetryJobObserver(observer: TelemetryJobObserver): () => void {
  const current = store()
  if (current.jobObserver && current.jobObserver !== observer) {
    logThrottledObserverWarning(
      'jobObserver:overwrite',
      'Replacing existing telemetry job observer registration',
    )
  }
  current.jobObserver = observer
  return () => {
    const target = store()
    if (target.jobObserver === observer) target.jobObserver = undefined
  }
}

export function hasTelemetryJobObserver(): boolean {
  return Boolean(store().jobObserver)
}

export function recordTelemetryJobExecution(event: TelemetryJobEvent): boolean {
  const observer = store().jobObserver
  if (!observer) return false
  try {
    const result: unknown = observer(event)
    if (isThenable(result)) {
      result.then(undefined, (err: unknown) => {
        logThrottledObserverWarning(
          `jobObserver:error:${event.queueName}`,
          'Telemetry job observer rejected',
          { queueName: event.queueName, outcome: event.outcome, err },
        )
      })
    }
  } catch (err) {
    logThrottledObserverWarning(
      `jobObserver:error:${event.queueName}`,
      'Telemetry job observer threw',
      { queueName: event.queueName, outcome: event.outcome, err },
    )
  }
  return true
}

export function registerTelemetryRateLimitObserver(observer: TelemetryRateLimitObserver): () => void {
  const current = store()
  if (current.rateLimitObserver && current.rateLimitObserver !== observer) {
    logThrottledObserverWarning(
      'rateLimitObserver:overwrite',
      'Replacing existing telemetry rate-limit observer registration',
    )
  }
  current.rateLimitObserver = observer
  return () => {
    const target = store()
    if (target.rateLimitObserver === observer) target.rateLimitObserver = undefined
  }
}

export function hasTelemetryRateLimitObserver(): boolean {
  return Boolean(store().rateLimitObserver)
}

export function recordTelemetryRateLimitEvent(event: TelemetryRateLimitEvent): boolean {
  const current = store()
  const observer = current.rateLimitObserver
  const hasMetricConsumer = Boolean(
    current.active?.recordMetric || current.active?.recordHistogram || current.metricObserver,
  )
  if (!hasMetricConsumer && !observer) return false

  let recordedMetric = false
  if (hasMetricConsumer) {
    try {
      recordedMetric = recordTelemetryMetric({
        kind: 'counter',
        name: 'om.ratelimit.overruns',
        unit: '{overrun}',
        value: 1,
        labels: {
          outcome: event.outcome,
          source: event.source,
        },
      })
    } catch (err) {
      logThrottledObserverWarning(
        `rateLimitMetric:error:${event.source}`,
        'Telemetry rate-limit metric emission failed',
        { outcome: event.outcome, source: event.source, err },
      )
    }
  }

  if (observer) {
    try {
      const result: unknown = observer(event)
      if (isThenable(result)) {
        result.then(undefined, (err: unknown) => {
          logThrottledObserverWarning(
            `rateLimitObserver:error:${event.source}`,
            'Telemetry rate-limit observer rejected',
            { outcome: event.outcome, source: event.source, err },
          )
        })
      }
    } catch (err) {
      logThrottledObserverWarning(
        `rateLimitObserver:error:${event.source}`,
        'Telemetry rate-limit observer threw',
        { outcome: event.outcome, source: event.source, err },
      )
    }
  }

  return recordedMetric || Boolean(observer)
}

export function registerWorkerTelemetryStarter(
  id: string,
  starter: WorkerTelemetryStarter,
): () => void {
  const current = store()
  current.workerStarters ??= new Map()
  const existing = current.workerStarters.get(id)
  if (existing !== undefined && existing !== starter) {
    logThrottledObserverWarning(
      `workerStarter:overwrite:${id}`,
      'Replacing existing worker telemetry starter registration',
      { id },
    )
    current.workerStarters.set(id, starter)
    current.workerStartedPromises?.delete(id)
  } else if (existing === undefined) {
    current.workerStarters.set(id, starter)
  }

  return () => {
    const target = store()
    if (target.workerStarters?.get(id) === starter) {
      target.workerStarters.delete(id)
      target.workerStartedPromises?.delete(id)
    }
  }
}

export async function startWorkerTelemetryObservers(): Promise<void> {
  const current = store()
  const starters = current.workerStarters
  if (!starters || starters.size === 0) return

  current.workerStartedPromises ??= new Map()
  const startedPromises = current.workerStartedPromises
  const pending: Promise<void>[] = []

  for (const [id, starter] of Array.from(starters.entries())) {
    let promise = startedPromises.get(id)
    if (!promise) {
      try {
        promise = Promise.resolve(starter({ role: 'worker' }))
      } catch (err) {
        promise = Promise.reject(err)
      }
      if (starters.get(id) === starter) {
        startedPromises.set(id, promise)
      }
    }
    pending.push(promise)
  }

  await Promise.all(pending)
}

export function withTelemetryTracingSuppressed<T>(fn: () => T): T {
  const runtime = getTelemetryRuntime()
  if (!runtime?.withTracingSuppressed) return fn()
  return runtime.withTracingSuppressed(fn)
}

/** Test-only: clear observer slots, worker starters, started promises, and warning-throttle state. */
export function resetTelemetryObserversForTests(): void {
  const current = store()
  current.metricObserver = undefined
  current.httpObserver = undefined
  current.jobObserver = undefined
  current.rateLimitObserver = undefined
  current.workerStarters?.clear()
  current.workerStartedPromises?.clear()
  current.warningLoggedAt?.clear()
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
