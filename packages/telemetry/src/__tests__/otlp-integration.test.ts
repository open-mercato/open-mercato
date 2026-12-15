/**
 * The real OtlpProvider wired to in-memory OTEL exporters (no network,
 * deterministic). Proves the OTEL-specific behaviour our design relies on:
 * span shape, the delegation/nesting model, cross-boundary trace propagation
 * (same traceId), root-per-request, log correlation, and metrics.
 */
import { SpanStatusCode, propagation, trace, context, defaultTextMapSetter, ROOT_CONTEXT } from '@opentelemetry/api'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs'
import {
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
  AggregationTemporality,
  DataPointType,
  type Histogram,
} from '@opentelemetry/sdk-metrics'

import { OtlpProvider, SECONDS_HISTOGRAM_BUCKETS } from '../provider/otlp-provider'
import { createBackupHeaderPropagator } from '../browser/propagator'
import {
  createLogger,
  resetLoggerExtension,
  resetLoggerRegistry,
} from '@open-mercato/shared/lib/logger'
import { recordCrudConflict } from '@open-mercato/shared/lib/crud/conflict-metrics'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { setActiveProvider, resetActiveProvider } from '../provider/registry'
import { resetTelemetryEnvCache } from '../env'
import { registerTelemetryLogger } from '../facade/logger-bridge'
import * as redactModule from '../facade/redact'
import { withSpan, captureTraceContext, continueTrace, reportError, counter, histogram } from '../index'

const spanExporter = new InMemorySpanExporter()
const logExporter = new InMemoryLogRecordExporter()
const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
const metricReader = new PeriodicExportingMetricReader({ exporter: metricExporter })

let provider: OtlpProvider
let disposeLogger: (() => void) | undefined
const logger = createLogger('telemetry-test')

function parentSpanId(span: ReadableSpan): string | undefined {
  const s = span as { parentSpanContext?: { spanId?: string }; parentSpanId?: string }
  return s.parentSpanContext?.spanId ?? s.parentSpanId
}

beforeAll(async () => {
  process.env.TELEMETRY_BACKEND = 'otlp'
  resetTelemetryEnvCache()
  provider = new OtlpProvider({
    spanProcessors: [new SimpleSpanProcessor(spanExporter)],
    logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    metricReaders: [metricReader],
    instrumentations: [], // pure facade behaviour — pg/undici patching is OTEL's own code
  })
  await provider.start()
  setActiveProvider(provider)
  disposeLogger = registerTelemetryLogger(provider)
  // The first span after NodeSDK.start() can be dropped while the global tracer
  // provider finishes installing — warm it up, settle a tick, then reset.
  withSpan('warmup', () => undefined)
  await new Promise((resolve) => setTimeout(resolve, 10))
  spanExporter.reset()
})

afterEach(() => {
  spanExporter.reset()
  logExporter.reset()
  metricExporter.reset()
  delete process.env.TELEMETRY_TRUST_INBOUND_TRACE
  resetTelemetryEnvCache()
})

afterAll(async () => {
  await provider.shutdown()
  disposeLogger?.()
  resetLoggerExtension()
  resetLoggerRegistry()
  resetActiveProvider()
  delete process.env.TELEMETRY_BACKEND
  resetTelemetryEnvCache()
})

describe('OtlpProvider (in-memory exporters)', () => {
  it('records span name, attributes (dropping undefined), and ok status', () => {
    withSpan('op', (s) => s.setAttribute('x', 1), { attributes: { a: 'b', skip: undefined } })
    const span = spanExporter.getFinishedSpans().find((s) => s.name === 'op')
    expect(span).toBeDefined()
    expect(span?.attributes.a).toBe('b')
    expect(span?.attributes.x).toBe(1)
    expect(span?.attributes).not.toHaveProperty('skip')
    expect(span?.status.code).toBe(SpanStatusCode.UNSET)
  })

  it('records exceptions + error status on a span', () => {
    withSpan('boom', (s) => {
      s.recordException(new Error('kaboom'))
      s.setStatus('error', 'failed')
    })
    const span = spanExporter.getFinishedSpans().find((s) => s.name === 'boom')
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.events.some((e) => e.name === 'exception')).toBe(true)
  })

  it('nests child spans under the parent (delegation model)', () => {
    withSpan('parent', () => withSpan('child', () => undefined))
    const spans = spanExporter.getFinishedSpans()
    const parent = spans.find((s) => s.name === 'parent')
    const child = spans.find((s) => s.name === 'child')
    expect(parent && child).toBeTruthy()
    expect(child?.spanContext().traceId).toBe(parent?.spanContext().traceId)
    expect(parentSpanId(child as ReadableSpan)).toBe(parent?.spanContext().spanId)
  })

  it('root: true starts a NEW trace instead of nesting under the active one', () => {
    withSpan('long-job', () => withSpan('batch', () => undefined, { root: true }))
    const spans = spanExporter.getFinishedSpans()
    const job = spans.find((s) => s.name === 'long-job')
    const batch = spans.find((s) => s.name === 'batch')
    expect(job && batch).toBeTruthy()
    expect(batch?.spanContext().traceId).not.toBe(job?.spanContext().traceId)
    expect(parentSpanId(batch as ReadableSpan)).toBeUndefined()
  })

  it('links a rooted span back to the trace that caused it', () => {
    let carrier: Record<string, string> = {}
    withSpan('run', () => {
      carrier = captureTraceContext()
    })
    const run = spanExporter.getFinishedSpans().find((s) => s.name === 'run')

    withSpan('linked-batch', () => undefined, { root: true, links: [carrier] })
    const batch = spanExporter.getFinishedSpans().find((s) => s.name === 'linked-batch')

    expect(batch?.spanContext().traceId).not.toBe(run?.spanContext().traceId)
    expect(batch?.links).toHaveLength(1)
    expect(batch?.links[0]?.context.traceId).toBe(run?.spanContext().traceId)
    expect(batch?.links[0]?.context.spanId).toBe(run?.spanContext().spanId)
  })

  it('drops empty and malformed link carriers instead of emitting invalid links', () => {
    withSpan('unlinked', () => undefined, {
      root: true,
      links: [{}, { traceparent: 'not-a-traceparent' }],
    })
    const span = spanExporter.getFinishedSpans().find((s) => s.name === 'unlinked')
    expect(span?.links).toHaveLength(0)
  })

  it('does not link a rooted span to its ambient parent when the carrier is empty', () => {
    // Extraction must run against ROOT_CONTEXT: an empty carrier means "no
    // link", never "link to whatever happens to be active here".
    withSpan('ambient', () => withSpan('rooted', () => undefined, { root: true, links: [{}] }))
    const rooted = spanExporter.getFinishedSpans().find((s) => s.name === 'rooted')
    expect(rooted?.links).toHaveLength(0)
  })

  it('inject() writes a valid W3C traceparent inside an active span', () => {
    let carrier: Record<string, string> = {}
    withSpan('producer', () => {
      carrier = captureTraceContext()
    })
    expect(carrier.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/)
  })

  it('propagates trace context across a boundary: consumer shares the producer traceId', () => {
    let carrier: Record<string, string> = {}
    withSpan('producer', () => {
      carrier = captureTraceContext()
    })
    const producer = spanExporter.getFinishedSpans().find((s) => s.name === 'producer')
    const producerTraceId = producer?.spanContext().traceId ?? ''
    const producerSpanId = producer?.spanContext().spanId ?? ''

    continueTrace(carrier, 'consumer', () => undefined)
    const consumer = spanExporter.getFinishedSpans().find((s) => s.name === 'consumer')

    expect(producerTraceId).toMatch(/^[0-9a-f]{32}$/)
    expect(consumer?.spanContext().traceId).toBe(producerTraceId)
    expect(parentSpanId(consumer as ReadableSpan)).toBe(producerSpanId)
  })

  it('roots per request: the global propagator drops inbound HTTP context while the queue carrier still propagates', () => {
    // A carrier as if a load balancer injected an upstream traceparent.
    let carrier: Record<string, string> = {}
    withSpan('upstream', () => {
      carrier = captureTraceContext()
    })
    const upstreamTraceId = carrier.traceparent.split('-')[1]

    // Incoming HTTP uses the GLOBAL propagator — it must IGNORE the inbound
    // context so the request span becomes a fresh root (not a child of the LB).
    const extracted = propagation.extract(ROOT_CONTEXT, carrier)
    expect(trace.getSpanContext(extracted)).toBeUndefined()

    // Queue path uses the dedicated propagator — it must STILL honor the carrier.
    continueTrace(carrier, 'consumer', () => undefined)
    const consumer = spanExporter.getFinishedSpans().find((s) => s.name === 'consumer')
    expect(consumer?.spanContext().traceId).toBe(upstreamTraceId)
  })

  it('global inject writes a backup x-original-traceparent that mirrors traceparent', () => {
    const carrier: Record<string, string> = {}
    withSpan('producer', () => {
      propagation.inject(context.active(), carrier)
    })
    expect(carrier.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/)
    expect(carrier['x-original-traceparent']).toBe(carrier.traceparent)
  })

  it('global extract rejects a caller-supplied backup header by default', () => {
    const carrier: Record<string, string> = {}
    withSpan('producer', () => {
      propagation.inject(context.active(), carrier)
    })
    // Simulate the load balancer rewriting `traceparent` to its own (unexported) span.
    carrier.traceparent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`

    const extracted = propagation.extract(ROOT_CONTEXT, carrier)
    expect(trace.getSpanContext(extracted)).toBeUndefined()
  })

  it('global extract trusts the backup header only after explicit opt-in', () => {
    const carrier: Record<string, string> = {}
    withSpan('producer', () => {
      propagation.inject(context.active(), carrier)
    })
    const realTraceId = carrier['x-original-traceparent'].split('-')[1]
    carrier.traceparent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`
    process.env.TELEMETRY_TRUST_INBOUND_TRACE = 'true'
    resetTelemetryEnvCache()

    const extracted = propagation.extract(ROOT_CONTEXT, carrier)
    expect(trace.getSpanContext(extracted)?.traceId).toBe(realTraceId)
    expect(trace.getSpanContext(extracted)?.traceId).not.toBe('a'.repeat(32))
  })

  it('global extract roots on a bare inbound traceparent with no backup (LB on entry)', () => {
    const carrier = { traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01` }
    const extracted = propagation.extract(ROOT_CONTEXT, carrier)
    expect(trace.getSpanContext(extracted)).toBeUndefined()
  })

  /**
   * Browser RUM's end-to-end promise: a span the browser started and the server span it caused
   * share one trace. Drives the REAL browser injector (`createBackupHeaderPropagator`, the same
   * factory `BrowserTelemetry.tsx` registers) against the REAL server extractor, with a proxy
   * rewriting `traceparent` in between — the case the backup header exists for.
   */
  describe('browser RUM trace continuity', () => {
    const browserPropagator = createBackupHeaderPropagator(
      new W3CTraceContextPropagator(),
      defaultTextMapSetter,
    )

    /** Headers as the browser exporter's fetch instrumentation would send them, then an LB rewrite. */
    function browserRequestHeaders(): { headers: Record<string, string>; browserTraceId: string } {
      const headers: Record<string, string> = {}
      let browserTraceId = ''
      withSpan('browser-fetch', () => {
        browserPropagator.inject(context.active(), headers, defaultTextMapSetter)
        browserTraceId = trace.getActiveSpan()?.spanContext().traceId ?? ''
      })
      // The proxy in front of the app points `traceparent` at its own unexported span.
      headers.traceparent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`
      return { headers, browserTraceId }
    }

    it('puts the server span in the browser span trace once the deployment trusts inbound context', () => {
      const { headers, browserTraceId } = browserRequestHeaders()
      process.env.TELEMETRY_TRUST_INBOUND_TRACE = 'true'
      resetTelemetryEnvCache()

      const inbound = propagation.extract(ROOT_CONTEXT, headers)
      context.with(inbound, () => withSpan('server-request', () => undefined))

      const serverSpan = spanExporter.getFinishedSpans().find((s) => s.name === 'server-request')
      expect(browserTraceId).toMatch(/^[0-9a-f]{32}$/)
      expect(serverSpan?.spanContext().traceId).toBe(browserTraceId)
      // Not the proxy's rewritten id — that is exactly what the backup header defends against.
      expect(serverSpan?.spanContext().traceId).not.toBe('a'.repeat(32))
    })

    it('leaves the server span in its own trace while the default trust boundary holds', () => {
      const { headers, browserTraceId } = browserRequestHeaders()

      const inbound = propagation.extract(ROOT_CONTEXT, headers)
      context.with(inbound, () => withSpan('server-request', () => undefined))

      const serverSpan = spanExporter.getFinishedSpans().find((s) => s.name === 'server-request')
      expect(serverSpan?.spanContext().traceId).not.toBe(browserTraceId)
    })
  })

  it('redacts a leaked email from a span exception (PII backstop at the OTEL boundary)', () => {
    withSpan('pii-span', (s) => {
      s.recordException(new Error('no account for jan.kowalski@example.com'))
    })
    const span = spanExporter.getFinishedSpans().find((s) => s.name === 'pii-span')
    const exception = span?.events.find((e) => e.name === 'exception')
    const message = String(exception?.attributes?.['exception.message'] ?? '')
    expect(message).toContain('[redacted-email]')
    expect(message).not.toContain('jan.kowalski@example.com')
  })

  it('redacts secret span attributes at the OTEL provider boundary', () => {
    withSpan('secret-span', (span) => {
      span.setAttributes({
        token: 'secret-token',
        note: 'contact jane@example.com',
        token_count: 12,
      })
    })
    const span = spanExporter.getFinishedSpans().find((item) => item.name === 'secret-span')
    expect(span?.attributes.token).toBe('[redacted]')
    expect(span?.attributes.note).toBe('contact [redacted-email]')
    expect(span?.attributes.token_count).toBe(12)
  })

  it('redacts raw instrumentation spans before injected processors export them', () => {
    const token = 'a'.repeat(64)
    const rawSpan = trace.getTracer('next-js-regression').startSpan(
      `fetch GET https://example.com/reset/${token}?code=one-time-code`,
    )
    rawSpan.setAttributes({
      'http.target': `/reset/${token}?token=one-time-token`,
      'http.url': 'https://example.com/portal?token=magic-link',
      'url.full': 'https://example.com/callback?code=oauth-code',
      'url.path': `/reset/${token}`,
      'url.query': 'search=private&page=2',
      'om.tenant_id': '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    })
    rawSpan.end()

    const exported = spanExporter.getFinishedSpans()[0]
    expect(exported.name).toBe('fetch GET https://example.com/reset/[redacted]?code=[redacted]')
    expect(exported.attributes).toMatchObject({
      'http.target': '/reset/[redacted]?token=[redacted]',
      'http.url': 'https://example.com/portal?token=[redacted]',
      'url.full': 'https://example.com/callback?code=[redacted]',
      'url.path': '/reset/[redacted]',
      'url.query': 'search=[redacted]&page=[redacted]',
      'om.tenant_id': '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    })
    expect(exported.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(exported.ended).toBe(true)
    expect(exported.duration).toHaveLength(2)
  })

  it('removes embedded URL credentials before raw spans reach the exporter', () => {
    const url = 'https://synthetic-user:synthetic-password@example.com/callback?code=synthetic-code'
    const rawSpan = trace.getTracer('authority-regression').startSpan(`fetch GET ${url}`)
    rawSpan.setAttributes({ 'http.url': url, 'url.full': url })
    rawSpan.end()

    const exported = spanExporter.getFinishedSpans()[0]
    expect(exported.name).toBe('fetch GET https://example.com/callback?code=[redacted]')
    expect(exported.attributes['http.url']).toBe('https://example.com/callback?code=[redacted]')
    expect(exported.attributes['url.full']).toBe('https://example.com/callback?code=[redacted]')
  })

  it('cleans the original fetch name mirrored by the Next.js tracer', () => {
    const token = 's'.repeat(64)
    const url = `https://synthetic-user:synthetic-password@example.com/reset/${token}?code=synthetic-code`
    const name = `fetch GET ${url}`
    const rawSpan = trace.getTracer('next-js-metadata-regression').startSpan(name)
    rawSpan.setAttributes({
      'next.span_category': 'nextjs',
      'next.span_name': name,
      'next.span_type': 'AppRender.fetch',
      'http.method': 'GET',
      'http.url': url,
    })
    rawSpan.end()

    const exported = spanExporter.getFinishedSpans()[0]
    expect(exported.name).toBe('fetch GET https://example.com/reset/[redacted]?code=[redacted]')
    expect(exported.attributes).toEqual({
      'next.span_category': 'nextjs',
      'next.span_name': exported.name,
      'next.span_type': 'AppRender.fetch',
      'http.method': 'GET',
      'http.url': 'https://example.com/reset/[redacted]?code=[redacted]',
    })
    const payload = JSON.stringify({ name: exported.name, attributes: exported.attributes })
    for (const secret of [token, 'synthetic-user', 'synthetic-password', 'synthetic-code']) {
      expect(payload).not.toContain(secret)
    }
  })

  it('emits structured logs and error exceptions through reportError', () => {
    logger.info('hello', { k: 1 })
    reportError(new Error('explode'), { module: 'orders' })
    const records = logExporter.getFinishedLogRecords()
    const info = records.find((r) => r.body === 'hello')
    expect(info?.attributes?.k).toBe(1)
    const err = records.find((r) => r.severityText === 'error')
    expect(err?.attributes?.['exception.message']).toBe('explode')
  })

  it('redacts direct provider logs at the final export boundary', () => {
    provider.emitLog({
      level: 'warn',
      message: 'upstream rejected Bearer raw-token',
      attributes: {
        token: 'raw-token',
        note: 'owner@example.com',
        token_count: 3,
      },
    })
    const record = logExporter.getFinishedLogRecords().find((item) => item.severityText === 'warn')
    expect(record?.body).toBe('upstream rejected Bearer [redacted]')
    expect(record?.attributes?.token).toBe('[redacted]')
    expect(record?.attributes?.note).toBe('[redacted-email]')
    expect(record?.attributes?.token_count).toBe(3)
  })

  it('exposes the active trace context for log correlation (undefined when none active)', () => {
    expect(provider.activeTraceContext()).toBeUndefined()
    let seen: { traceId: string; spanId: string } | undefined
    withSpan('logged-op', () => {
      seen = provider.activeTraceContext()
    })
    const span = spanExporter.getFinishedSpans().find((s) => s.name === 'logged-op')
    expect(seen?.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(seen?.spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(seen?.traceId).toBe(span?.spanContext().traceId)
    expect(seen?.spanId).toBe(span?.spanContext().spanId)
  })

  it('records metrics through the OTEL meter', async () => {
    counter('om.errors', 1, { module: 'orders' })
    await metricReader.forceFlush()
    const metricNames = metricExporter
      .getMetrics()
      .flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name)))
    expect(metricNames).toContain('om.errors')
  })

  it('aggregates second-unit histograms with second-scaled buckets', async () => {
    histogram('om.test.wait_time', 0.003, { pool: 'primary' }, 's')
    histogram('om.test.wait_time', 0.0002, { pool: 'primary' }, 's')
    histogram('om.test.wait_time', 45, { pool: 'primary' }, 's')
    histogram('om.test.payload_size', 3, undefined, 'By')
    await metricReader.forceFlush()

    const histogramPoint = (name: string) => {
      const metric = metricExporter
        .getMetrics()
        .flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics))
        .find((candidate) => candidate.descriptor.name === name)
      expect(metric?.dataPointType).toBe(DataPointType.HISTOGRAM)
      return metric?.dataPoints[0]?.value as Histogram | undefined
    }

    const seconds = histogramPoint('om.test.wait_time')
    expect(seconds?.buckets.boundaries).toEqual([...SECONDS_HISTOGRAM_BUCKETS])
    expect(SECONDS_HISTOGRAM_BUCKETS.slice(-3)).toEqual([30, 60, 300])
    expect(seconds?.buckets.counts.slice(0, 3)).toEqual([1, 1, 0])
    const sixtySecondBucketIndex = SECONDS_HISTOGRAM_BUCKETS.indexOf(60)
    expect(seconds?.buckets.counts[sixtySecondBucketIndex]).toBe(1)
    expect(seconds?.count).toBe(3)

    const bytes = histogramPoint('om.test.payload_size')
    expect(bytes?.buckets.boundaries).not.toEqual([...SECONDS_HISTOGRAM_BUCKETS])
  })

  it('exports om.crud.conflict counters through OtlpProvider with {conflict} unit and expected labels', async () => {
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      recordMetric: (point) => provider.recordMetric(point),
      reportError: () => {},
      shutdown: async () => {},
    })
    try {
      expect(recordCrudConflict('optimistic_lock', 'sales.order', 'crud')).toBe(true)
      expect(recordCrudConflict('record_lock', 'customers.deal', 'crud')).toBe(true)
      expect(recordCrudConflict('optimistic_lock', 'feature_toggles.feature_toggle_override', 'command')).toBe(true)
      expect(recordCrudConflict('unique_violation', undefined, 'crud')).toBe(true)
      await metricReader.forceFlush()

      const conflictMetric = metricExporter
        .getMetrics()
        .flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics))
        .find((candidate) => candidate.descriptor.name === 'om.crud.conflict')

      expect(conflictMetric).toBeDefined()
      expect(conflictMetric?.descriptor.unit).toBe('{conflict}')
      expect(conflictMetric?.dataPointType).toBe(DataPointType.SUM)
      expect(conflictMetric?.isMonotonic).toBe(true)
      expect(
        conflictMetric?.dataPoints.map((dp) => ({ attributes: dp.attributes, value: dp.value })),
      ).toEqual(
        expect.arrayContaining([
          {
            attributes: { kind: 'optimistic_lock', path: 'crud', 'resource.kind': 'sales.order' },
            value: 1,
          },
          {
            attributes: { kind: 'record_lock', path: 'crud', 'resource.kind': 'customers.deal' },
            value: 1,
          },
          {
            attributes: {
              kind: 'optimistic_lock',
              path: 'command',
              'resource.kind': 'feature_toggles.feature_toggle_override',
            },
            value: 1,
          },
          {
            attributes: { kind: 'unique_violation', path: 'crud' },
            value: 1,
          },
        ]),
      )
    } finally {
      resetTelemetryRuntime()
    }
  })

  it('fast-paths empty/undefined metric labels and caches repeated clean label bags without caching secrets', async () => {
    const redactSpy = jest.spyOn(redactModule, 'redactAttributes')
    try {
      // Undefined and empty labels must bypass redactAttributes completely.
      provider.recordMetric({ kind: 'histogram', name: 'om.test.unlabeled_fast', value: 0.002, unit: 's' })
      provider.recordMetric({ kind: 'histogram', name: 'om.test.unlabeled_fast', value: 0.004, labels: {}, unit: 's' })
      expect(redactSpy).not.toHaveBeenCalled()

      // Repeated clean low-cardinality labels redact once and reuse the cached object.
      for (let i = 0; i < 50; i += 1) {
        provider.recordMetric({
          kind: 'counter',
          name: 'om.test.cached_labels',
          value: 1,
          labels: { cache: 'service', outcome: 'hit' },
          unit: '{lookup}',
        })
      }
      expect(redactSpy).toHaveBeenCalledTimes(1)

      // Number vs string values and delimiter-bearing values keep distinct cache keys.
      provider.recordMetric({ kind: 'counter', name: 'om.test.typed_labels', value: 1, labels: { code: 200 } })
      provider.recordMetric({ kind: 'counter', name: 'om.test.typed_labels', value: 2, labels: { code: '200' } })
      provider.recordMetric({ kind: 'counter', name: 'om.test.typed_labels', value: 3, labels: { a: '1;1:b=s1:x' } })
      expect(redactSpy).toHaveBeenCalledTimes(4)

      // Secret keys and inline PII values are always redacted and never stored in the label cache.
      provider.recordMetric({
        kind: 'counter',
        name: 'om.test.redacted_labels',
        value: 1,
        labels: { authorization: 'Bearer raw-secret', note: 'user@example.com' },
      })
      provider.recordMetric({
        kind: 'counter',
        name: 'om.test.redacted_labels',
        value: 1,
        labels: { authorization: 'Bearer raw-secret', note: 'user@example.com' },
      })
      expect(redactSpy).toHaveBeenCalledTimes(6)

      // Gauge and counter instruments with distinct names work through separate per-kind maps.
      provider.recordMetric({ kind: 'gauge', name: 'om.test.gauge_fast', value: 42, unit: '1' })

      await metricReader.forceFlush()
      const exportedMetrics = metricExporter
        .getMetrics()
        .flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics))

      const cachedCounter = exportedMetrics.find((m) => m.descriptor.name === 'om.test.cached_labels')
      expect(cachedCounter?.dataPoints).toEqual([
        expect.objectContaining({ attributes: { cache: 'service', outcome: 'hit' }, value: 50 }),
      ])

      const typedCounter = exportedMetrics.find((m) => m.descriptor.name === 'om.test.typed_labels')
      expect(typedCounter?.dataPoints.map((dp) => ({ attributes: dp.attributes, value: dp.value }))).toEqual(
        expect.arrayContaining([
          { attributes: { code: 200 }, value: 1 },
          { attributes: { code: '200' }, value: 2 },
          { attributes: { a: '1;1:b=s1:x' }, value: 3 },
        ]),
      )

      const redactedCounter = exportedMetrics.find((m) => m.descriptor.name === 'om.test.redacted_labels')
      expect(redactedCounter?.dataPoints).toEqual([
        expect.objectContaining({
          attributes: { authorization: '[redacted]', note: '[redacted-email]' },
          value: 2,
        }),
      ])

      const unlabeledHist = exportedMetrics.find((m) => m.descriptor.name === 'om.test.unlabeled_fast')
      expect((unlabeledHist?.dataPoints[0]?.value as Histogram | undefined)?.count).toBe(2)

      const gaugeMetric = exportedMetrics.find((m) => m.descriptor.name === 'om.test.gauge_fast')
      expect(gaugeMetric?.dataPoints[0]?.value).toBe(42)
    } finally {
      redactSpy.mockRestore()
    }
  })
})
