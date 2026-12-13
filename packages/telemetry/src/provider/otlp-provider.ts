/**
 * The ONLY file in this package that imports `@opentelemetry/*`. Loaded via
 * dynamic `import()` from `init.ts` (so the heavy SDK never loads when telemetry
 * is off), and the OTEL packages live in `optionalDependencies`.
 *
 * Serves any OTLP backend — the endpoint + headers come from the standard
 * `OTEL_EXPORTER_OTLP_*` env vars, read by the exporters directly.
 */
import {
  trace,
  metrics,
  context,
  isSpanContextValid,
  defaultTextMapGetter,
  defaultTextMapSetter,
  ROOT_CONTEXT,
  SpanStatusCode,
  SpanKind as OtelSpanKind,
  type Link,
  type Span as OtelApiSpan,
  type SpanOptions as OtelSpanOptions,
  type TextMapPropagator,
  type Counter,
  type Histogram,
  type Gauge,
  type MetricOptions,
} from '@opentelemetry/api'
import { W3CTraceContextPropagator, getBooleanFromEnv, getNumberFromEnv } from '@opentelemetry/core'
import { logs, SeverityNumber } from '@opentelemetry/api-logs'
import { NodeSDK } from '@opentelemetry/sdk-node'
import type { Instrumentation } from '@opentelemetry/instrumentation'
import {
  detectResources,
  envDetector,
  hostDetector,
  processDetector,
  resourceFromAttributes,
} from '@opentelemetry/resources'
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions'
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-node'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { BatchLogRecordProcessor, LoggerProvider, type LogRecordProcessor } from '@opentelemetry/sdk-logs'
import { MeterProvider, PeriodicExportingMetricReader, type IMetricReader } from '@opentelemetry/sdk-metrics'
import { PgInstrumentation, type PgInstrumentationConfig } from '@opentelemetry/instrumentation-pg'
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici'

import { PG_STATEMENT_MAX_SCAN_BYTES, REDACTED_SQL_STATEMENT, sanitizeSqlStatement } from './sanitize-sql'
import type {
  Attributes,
  AttributeValue,
  LogLevel,
  LogRecord,
  MetricPoint,
  Span,
  SpanKind,
  SpanOptions,
  TelemetryProvider,
  TelemetrySignal,
  TraceCarrier,
  TraceContext,
} from '../types'
import { readTelemetryEnv } from '../env'
import { BACKUP_TRACEPARENT_HEADER, BACKUP_TRACESTATE_HEADER } from '../trace-headers'
import { redactAttributes, redactPii } from '../facade/redact'
import { serializeError } from '../facade/serialize'
import { runSpan } from './run-span'
import { createRedactingSpanProcessor } from './redacting-span-processor'
import { createLogger } from '@open-mercato/shared/lib/logger'

const TRACER_NAME = 'open-mercato'
const logger = createLogger('telemetry')

/**
 * Queue/event trace propagation rides a dedicated W3C propagator on the payload
 * `_trace` carrier — deliberately NOT the global propagator below.
 */
const queuePropagator = new W3CTraceContextPropagator()

const W3C_TRACEPARENT = 'traceparent'
const W3C_TRACESTATE = 'tracestate'
// Backup headers that mirror the W3C context but a proxy/LB won't rewrite.
const BACKUP_TRACEPARENT = BACKUP_TRACEPARENT_HEADER
const BACKUP_TRACESTATE = BACKUP_TRACESTATE_HEADER

/**
 * Global propagator: standard W3C plus a backup copy
 * (`x-original-traceparent`), with explicit inbound trust.
 *
 * The problem: a load balancer (e.g. GCP's) reads the inbound `traceparent`,
 * creates its own span, and **rewrites** `traceparent` to point at that span —
 * which our backend never sees. With plain W3C extraction every request becomes a
 * child of that unexported span: no request is a root, and root-span / trace-group
 * views come up empty.
 *
 * The fix (the industry "backup header" pattern): on inject we also write
 * `x-original-traceparent`, which the LB leaves untouched. A backup header is
 * still caller-controlled at an HTTP boundary, so its mere
 * presence is not proof that one of our services created it. Extraction ignores
 * both standard and backup headers by default.
 *
 * `TELEMETRY_TRUST_INBOUND_TRACE=true` enables both extraction paths for a
 * deployment behind a trusted upstream. Our dedicated queue/event carrier is
 * unaffected — it uses `queuePropagator` directly, not this global one.
 */
const backupHeaderPropagator: TextMapPropagator = {
  inject(ctx, carrier, setter) {
    // Inject into a plain temp carrier so we can mirror the values regardless of
    // the real carrier's setter shape, then copy both standard + backup headers.
    const tmp: Record<string, string> = {}
    queuePropagator.inject(ctx, tmp, defaultTextMapSetter)
    for (const [key, value] of Object.entries(tmp)) setter.set(carrier, key, value)
    if (tmp[W3C_TRACEPARENT]) setter.set(carrier, BACKUP_TRACEPARENT, tmp[W3C_TRACEPARENT])
    if (tmp[W3C_TRACESTATE]) setter.set(carrier, BACKUP_TRACESTATE, tmp[W3C_TRACESTATE])
  },
  extract(ctx, carrier, getter) {
    // Both the standard and backup headers are caller-controlled at an HTTP
    // boundary. Trust neither unless the deployment explicitly opts in.
    if (!readTelemetryEnv().trustInboundTrace) return ctx
    const first = (value: string | string[] | undefined): string | undefined =>
      Array.isArray(value) ? value[0] : value
    const backupTraceparent = first(getter.get(carrier, BACKUP_TRACEPARENT))
    if (backupTraceparent) {
      const backupCarrier: Record<string, string> = { [W3C_TRACEPARENT]: backupTraceparent }
      const backupTracestate = first(getter.get(carrier, BACKUP_TRACESTATE))
      if (backupTracestate) backupCarrier[W3C_TRACESTATE] = backupTracestate
      return queuePropagator.extract(ctx, backupCarrier, defaultTextMapGetter)
    }
    return queuePropagator.extract(ctx, carrier, getter)
  },
  fields: () => [...queuePropagator.fields(), BACKUP_TRACEPARENT, BACKUP_TRACESTATE],
}

function cleanAttributesOptional(attributes?: Attributes): Record<string, AttributeValue> | undefined {
  if (!attributes) return undefined
  let hasOwn = false
  for (const key in attributes) {
    if (Object.prototype.hasOwnProperty.call(attributes, key)) {
      hasOwn = true
      break
    }
  }
  if (!hasOwn) return undefined
  const redacted = redactAttributes(attributes)
  let out: Record<string, AttributeValue> | undefined
  for (const [key, value] of Object.entries(redacted)) {
    if (value !== undefined) {
      if (!out) out = {}
      out[key] = value
    }
  }
  return out
}

function cleanAttributes(attributes?: Attributes): Record<string, AttributeValue> {
  return cleanAttributesOptional(attributes) ?? {}
}

const SPAN_KIND: Record<SpanKind, OtelSpanKind> = {
  internal: OtelSpanKind.INTERNAL,
  server: OtelSpanKind.SERVER,
  client: OtelSpanKind.CLIENT,
  producer: OtelSpanKind.PRODUCER,
  consumer: OtelSpanKind.CONSUMER,
}

/**
 * Resolve `links` carriers to span contexts. Extraction runs against
 * `ROOT_CONTEXT`, never the active one — otherwise an empty carrier would
 * silently link a span to its own ambient parent instead of yielding no link.
 */
function spanLinks(carriers?: TraceCarrier[]): Link[] | undefined {
  if (!carriers?.length) return undefined
  const links: Link[] = []
  for (const carrier of carriers) {
    const linked = trace.getSpanContext(queuePropagator.extract(ROOT_CONTEXT, carrier, defaultTextMapGetter))
    if (linked && isSpanContextValid(linked)) links.push({ context: linked })
  }
  return links.length ? links : undefined
}

/**
 * Translate the vendor-neutral options to OTEL's. `root: true` makes OTEL drop
 * the parent from the context it samples against, so the span starts a new trace
 * and the `ParentBasedSampler` falls through to its ratio-based root sampler.
 */
function toOtelSpanOptions(options: SpanOptions): OtelSpanOptions {
  return {
    kind: options.kind ? SPAN_KIND[options.kind] : undefined,
    attributes: cleanAttributesOptional(options.attributes),
    root: options.root,
    links: spanLinks(options.links),
  }
}

const SEVERITY: Record<LogLevel, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
}

/** Adapts an OTEL span to the vendor-neutral `Span` interface. */
class OtelSpan implements Span {
  constructor(private readonly span: OtelApiSpan) {}
  setAttribute(key: string, value: AttributeValue): void {
    const redacted = cleanAttributes({ [key]: value })[key]
    if (redacted !== undefined) this.span.setAttribute(key, redacted)
  }
  setAttributes(attributes: Attributes): void {
    const cleaned = cleanAttributesOptional(attributes)
    if (cleaned) this.span.setAttributes(cleaned)
  }
  updateName(name: string): void {
    this.span.updateName(name)
  }
  recordException(error: unknown): void {
    // Redact message + stack before they leave the process (Privacy): the auto
    // record-on-throw path (run-span) and reportError both pass raw errors here.
    this.span.recordException(serializeError(error))
  }
  setStatus(status: 'ok' | 'error', message?: string): void {
    this.span.setStatus({
      code: status === 'error' ? SpanStatusCode.ERROR : SpanStatusCode.OK,
      message: message ? redactPii(message) : undefined,
    })
  }
  end(): void {
    this.span.end()
  }
}

/**
 * Test seam: override the SDK's exporters/instrumentations so tests can use
 * in-memory exporters (deterministic, no network) instead of the OTLP defaults.
 * Production passes nothing — the OTLP defaults apply.
 */
export type OtlpProviderOptions = {
  spanProcessors?: SpanProcessor[]
  logRecordProcessors?: LogRecordProcessor[]
  metricReaders?: IMetricReader[]
  instrumentations?: Instrumentation[]
}

/**
 * Statement attribute keys written by `@opentelemetry/instrumentation-pg`:
 * `db.query.text` (stable semconv, 0.73+) and `db.statement` (older releases).
 */
export const PG_STATEMENT_ATTRIBUTE_KEYS = ['db.query.text', 'db.statement'] as const
export { PG_STATEMENT_MAX_SCAN_BYTES }

/**
 * PII guard (telemetry spec Privacy / R12). The single source of truth for pg
 * instrumentation config. Two layers, both asserted by regression tests:
 *
 * - `enhancedDatabaseReporting: false` keeps the bound parameter VALUES array
 *   off the span. This must never be flipped on.
 * - `requestHook` rewrites the statement text with every literal replaced by
 *   `?`, collapses `IN`/`ARRAY`/`VALUES` lists for stable statement grouping,
 *   and bounds scanning at `PG_STATEMENT_MAX_SCAN_BYTES`. MikroORM inlines
 *   parameters into the SQL before it reaches `pg`, so without this the
 *   statement itself carries record content and ids. When the text cannot be
 *   tokenized the hook fails closed with a fixed marker. Spans the sampler
 *   dropped are skipped: they never export, so sanitizing them is wasted work.
 *
 * `ignoreConnectSpans: true` drops the `pg-pool.connect` / `pg.connect` spans,
 * which roughly doubled the span count. Pool wait time is already reported by
 * the `om.db.pool.wait_time` metric.
 */
export const PG_INSTRUMENTATION_OPTIONS = {
  enhancedDatabaseReporting: false,
  ignoreConnectSpans: true,
  requestHook: (span, { query }) => {
    if (!span.isRecording()) return
    if (typeof query.text !== 'string' || query.text.length === 0) return
    const statement =
      sanitizeSqlStatement(query.text, {
        collapseLists: true,
        maxScanBytes: PG_STATEMENT_MAX_SCAN_BYTES,
      }) ?? REDACTED_SQL_STATEMENT
    for (const key of PG_STATEMENT_ATTRIBUTE_KEYS) span.setAttribute(key, statement)
  },
} as const satisfies PgInstrumentationConfig

/**
 * Bucket boundaries for every histogram recorded in seconds. Without explicit
 * advice the SDK falls back to millisecond-scaled defaults (0, 5, 10 … 10000),
 * which puts every realistic latency in the first bucket and leaves percentiles
 * uncomputable. A superset of the semconv HTTP-duration advice, plus a 1 ms
 * bucket for sub-millisecond pool acquisitions and 30/60/300 s buckets for
 * multi-minute queue waits and background jobs.
 */
export const SECONDS_HISTOGRAM_BUCKETS: readonly number[] = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 300,
]

function histogramOptions(unit: string | undefined): MetricOptions | undefined {
  if (unit !== 's') return unit ? { unit } : undefined
  return { unit, advice: { explicitBucketBoundaries: [...SECONDS_HISTOGRAM_BUCKETS] } }
}

/**
 * Performance-test switch (`PERF_OTEL_VARIANT`, perf/apm-variants branch only)
 * that isolates which part of the OTel SDK setup carries the fixed per-request
 * cost (issue #12354). Unset keeps the `main` behaviour.
 *
 * - `default`: unchanged SDK setup.
 * - `no-connect`: same as `default` since `main` started dropping the
 *   `pg.connect` / `pg-pool.connect` spans in `PG_INSTRUMENTATION_OPTIONS`.
 * - `no-pg`: undici instrumentation only.
 * - `metrics-only`: removes tracing only — no tracer provider, context
 *   manager, propagator, span processors or instrumentations. Metrics and the
 *   OTLP log pipeline stay as in `default` (a `MeterProvider` and a
 *   `LoggerProvider` with the same reader/processors, both set globally the
 *   way `NodeSDK` does). Metrics that only the instrumentations emit
 *   (`db.client.*` from pg, `http.client.request.duration` from undici) are
 *   therefore absent; OM's own `om.*` and `http.server.request.duration` remain.
 */
export const PERF_OTEL_VARIANTS = ['default', 'no-connect', 'no-pg', 'metrics-only'] as const
export type PerfOtelVariant = (typeof PERF_OTEL_VARIANTS)[number]

export type PerfOtelVariantResolution = {
  variant: PerfOtelVariant
  configured: boolean
  invalid: boolean
}

function isPerfOtelVariant(value: string): value is PerfOtelVariant {
  return (PERF_OTEL_VARIANTS as readonly string[]).includes(value)
}

export function resolvePerfOtelVariant(raw: string | undefined): PerfOtelVariantResolution {
  const normalized = raw?.trim().toLowerCase() ?? ''
  if (!normalized) return { variant: 'default', configured: false, invalid: false }
  if (isPerfOtelVariant(normalized)) return { variant: normalized, configured: true, invalid: false }
  return { variant: 'default', configured: true, invalid: true }
}

export function createVariantInstrumentations(variant: PerfOtelVariant): Instrumentation[] {
  switch (variant) {
    case 'no-connect':
      return [
        new PgInstrumentation({ ...PG_INSTRUMENTATION_OPTIONS, ignoreConnectSpans: true }),
        new UndiciInstrumentation(),
      ]
    case 'no-pg':
      return [new UndiciInstrumentation()]
    case 'metrics-only':
      return []
    case 'default':
      return [new PgInstrumentation(PG_INSTRUMENTATION_OPTIONS), new UndiciInstrumentation()]
  }
}

function announcePerfOtelVariant(raw: string | undefined, resolution: PerfOtelVariantResolution): void {
  if (resolution.invalid) {
    logger.warn('Unknown PERF_OTEL_VARIANT; falling back to default', {
      value: raw,
      allowed: PERF_OTEL_VARIANTS.join('|'),
    })
  }
  if (resolution.configured) logger.info('OTel perf variant active', { variant: resolution.variant })
}

type MetricsOnlyProviders = {
  meterProvider: MeterProvider
  loggerProvider: LoggerProvider
}

function readPositiveEnvNumber(name: string): number | undefined {
  const value = getNumberFromEnv(name)
  return value !== undefined && value > 0 ? value : undefined
}

function startMetricsOnlyProviders(
  serviceName: string,
  metricReaders: IMetricReader[],
  logRecordProcessors: LogRecordProcessor[],
): MetricsOnlyProviders {
  const resource = resourceFromAttributes({ [ATTR_SERVICE_NAME]: serviceName }).merge(
    detectResources({ detectors: [envDetector, processDetector, hostDetector] }),
  )
  const sdkMetricsEnabled = getBooleanFromEnv('OTEL_NODE_EXPERIMENTAL_SDK_METRICS')
  const meterProvider = new MeterProvider({ resource, readers: metricReaders, sdkMetricsEnabled })
  metrics.setGlobalMeterProvider(meterProvider)
  const loggerProvider = new LoggerProvider({
    logRecordLimits: {
      attributeCountLimit: readPositiveEnvNumber('OTEL_LOGRECORD_ATTRIBUTE_COUNT_LIMIT')
        ?? readPositiveEnvNumber('OTEL_ATTRIBUTE_COUNT_LIMIT'),
      attributeValueLengthLimit: readPositiveEnvNumber('OTEL_LOGRECORD_ATTRIBUTE_VALUE_LENGTH_LIMIT')
        ?? readPositiveEnvNumber('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT'),
    },
    resource,
    processors: logRecordProcessors,
    meterProvider: sdkMetricsEnabled ? meterProvider : undefined,
  })
  logs.setGlobalLoggerProvider(loggerProvider)
  return { meterProvider, loggerProvider }
}

const MAX_METRIC_LABEL_CACHE_SIZE = 512
const MAX_CACHED_METRIC_LABEL_KEYS = 8
const MAX_CACHED_METRIC_LABEL_VALUE_LENGTH = 128

export class OtlpProvider implements TelemetryProvider {
  /** The configured backend name (signoz | newrelic | otlp) — all OTLP, vendor differs only by endpoint. */
  readonly name: string
  readonly supports: readonly TelemetrySignal[] = ['traces', 'metrics', 'logs', 'errors']

  private sdk: NodeSDK | undefined
  private metricsOnly: MetricsOnlyProviders | undefined
  private readonly counters = new Map<string, Counter>()
  private readonly histograms = new Map<string, Histogram>()
  private readonly gauges = new Map<string, Gauge>()
  private readonly metricLabelCache = new Map<string, Record<string, AttributeValue>>()

  constructor(private readonly options: OtlpProviderOptions = {}, name = 'otlp') {
    this.name = name
  }

  async start(): Promise<void> {
    if (this.sdk || this.metricsOnly) return
    const env = readTelemetryEnv()
    const rawVariant = process.env.PERF_OTEL_VARIANT
    const resolution = resolvePerfOtelVariant(rawVariant)
    announcePerfOtelVariant(rawVariant, resolution)

    const metricReaders = this.options.metricReaders ?? [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis: env.metricExportIntervalMs,
        exportTimeoutMillis: env.metricExportTimeoutMs,
      }),
    ]

    const logRecordProcessors = this.options.logRecordProcessors ?? [
      new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }),
    ]

    if (resolution.variant === 'metrics-only') {
      this.metricsOnly = startMetricsOnlyProviders(env.serviceName, metricReaders, logRecordProcessors)
      return
    }

    this.sdk = new NodeSDK({
      resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: env.serviceName }),
      // Global propagation roots requests by default. Both standard and backup
      // inbound headers are honored only when TELEMETRY_TRUST_INBOUND_TRACE is
      // explicitly enabled behind trusted infrastructure.
      textMapPropagator: backupHeaderPropagator,
      // Parent-based so child spans follow the trace's sampling decision; root
      // spans sample at the configured ratio.
      sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(env.samplingRatio) }),
      spanProcessors: (this.options.spanProcessors ?? [new BatchSpanProcessor(new OTLPTraceExporter())])
        .map(createRedactingSpanProcessor),
      logRecordProcessors,
      metricReaders,
      instrumentations: this.options.instrumentations ?? createVariantInstrumentations(resolution.variant),
    })
    this.sdk.start()
  }

  async shutdown(): Promise<void> {
    if (this.metricsOnly) {
      const { meterProvider, loggerProvider } = this.metricsOnly
      this.metricsOnly = undefined
      await Promise.all([loggerProvider.shutdown(), meterProvider.shutdown()])
      this.clearMetricCaches()
    }
    if (!this.sdk) return
    await this.sdk.shutdown()
    this.sdk = undefined
    this.clearMetricCaches()
  }

  private clearMetricCaches(): void {
    this.counters.clear()
    this.histograms.clear()
    this.gauges.clear()
    this.metricLabelCache.clear()
  }

  runInSpan<T>(name: string, options: SpanOptions, fn: (span: Span) => T): T {
    const tracer = trace.getTracer(TRACER_NAME)
    return tracer.startActiveSpan(name, toOtelSpanOptions(options), (otelSpan) =>
      runSpan(new OtelSpan(otelSpan), fn),
    )
  }

  activeSpan(): Span | undefined {
    const active = trace.getActiveSpan()
    return active ? new OtelSpan(active) : undefined
  }

  activeTraceContext(): TraceContext | undefined {
    const ctx = trace.getActiveSpan()?.spanContext()
    if (!ctx || !isSpanContextValid(ctx)) return undefined
    return { traceId: ctx.traceId, spanId: ctx.spanId }
  }

  inject(carrier: TraceCarrier): void {
    queuePropagator.inject(context.active(), carrier, defaultTextMapSetter)
  }

  runInRemoteSpan<T>(carrier: TraceCarrier, name: string, options: SpanOptions, fn: (span: Span) => T): T {
    const parent = queuePropagator.extract(context.active(), carrier, defaultTextMapGetter)
    const tracer = trace.getTracer(TRACER_NAME)
    return context.with(parent, () =>
      tracer.startActiveSpan(name, toOtelSpanOptions(options), (otelSpan) =>
        runSpan(new OtelSpan(otelSpan), fn),
      ),
    )
  }

  emitLog(record: LogRecord): void {
    const attributes: Record<string, AttributeValue> = cleanAttributes(record.attributes)
    if (record.error) {
      attributes['exception.type'] = redactPii(record.error.name)
      attributes['exception.message'] = redactPii(record.error.message)
      if (record.error.stack) attributes['exception.stacktrace'] = redactPii(record.error.stack)
    }
    logs.getLogger(TRACER_NAME).emit({
      severityNumber: SEVERITY[record.level],
      severityText: record.level,
      body: redactPii(record.message),
      attributes,
    })
  }

  recordMetric(point: MetricPoint): void {
    const labels = this.cleanMetricLabels(point.labels)
    if (point.kind === 'counter') {
      this.getCounter(point.name, point.unit).add(point.value, labels)
    } else if (point.kind === 'histogram') {
      this.getHistogram(point.name, point.unit).record(point.value, labels)
    } else {
      this.getGauge(point.name, point.unit).record(point.value, labels)
    }
  }

  private cleanMetricLabels(labels?: Attributes): Record<string, AttributeValue> | undefined {
    if (!labels) return undefined
    let entryCount = 0
    let cacheable = true
    let cacheKey = ''
    for (const key in labels) {
      if (!Object.prototype.hasOwnProperty.call(labels, key)) continue
      const value = labels[key]
      entryCount += 1
      if (entryCount > MAX_CACHED_METRIC_LABEL_KEYS || value === undefined) {
        cacheable = false
        break
      }
      if (typeof value === 'string') {
        if (value.length > MAX_CACHED_METRIC_LABEL_VALUE_LENGTH) {
          cacheable = false
          break
        }
        cacheKey += `${key.length}:${key}=s${value.length}:${value};`
      } else if (typeof value === 'number') {
        cacheKey += `${key.length}:${key}=n:${value};`
      } else if (typeof value === 'boolean') {
        cacheKey += `${key.length}:${key}=b:${value ? '1' : '0'};`
      } else {
        cacheable = false
        break
      }
    }
    if (entryCount === 0) return undefined
    if (cacheable) {
      const cached = this.metricLabelCache.get(cacheKey)
      if (cached) return cached
    }
    const cleaned = cleanAttributesOptional(labels)
    if (cacheable && cleaned && this.metricLabelCache.size < MAX_METRIC_LABEL_CACHE_SIZE) {
      // Never retain raw PII or secret values in cache keys: cache only clean, unmodified label bags.
      let unmodified = true
      for (const key in labels) {
        if (!Object.prototype.hasOwnProperty.call(labels, key)) continue
        if (!Object.is(cleaned[key], labels[key])) {
          unmodified = false
          break
        }
      }
      if (unmodified) {
        this.metricLabelCache.set(cacheKey, Object.freeze(cleaned))
      }
    }
    return cleaned
  }

  private getCounter(name: string, unit: string | undefined): Counter {
    let instrument = this.counters.get(name)
    if (!instrument) {
      instrument = metrics.getMeter(TRACER_NAME).createCounter(name, unit ? { unit } : undefined)
      this.counters.set(name, instrument)
    }
    return instrument
  }

  private getHistogram(name: string, unit: string | undefined): Histogram {
    let instrument = this.histograms.get(name)
    if (!instrument) {
      instrument = metrics.getMeter(TRACER_NAME).createHistogram(name, histogramOptions(unit))
      this.histograms.set(name, instrument)
    }
    return instrument
  }

  private getGauge(name: string, unit: string | undefined): Gauge {
    let instrument = this.gauges.get(name)
    if (!instrument) {
      instrument = metrics.getMeter(TRACER_NAME).createGauge(name, unit ? { unit } : undefined)
      this.gauges.set(name, instrument)
    }
    return instrument
  }
}
