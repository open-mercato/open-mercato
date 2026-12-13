import type { NodeSDKConfiguration } from '@opentelemetry/sdk-node'
import type { Instrumentation } from '@opentelemetry/instrumentation'

const capturedSdkConfigs: Partial<NodeSDKConfiguration>[] = []
const sdkStarts = { count: 0 }
const loggedLines: Array<{ level: 'info' | 'warn'; message: string; fields?: Record<string, unknown> }> = []

jest.mock('@opentelemetry/sdk-node', () => ({
  NodeSDK: class FakeNodeSDK {
    constructor(configuration: Partial<NodeSDKConfiguration>) {
      capturedSdkConfigs.push(configuration)
    }
    start(): void {
      sdkStarts.count += 1
    }
    async shutdown(): Promise<void> {}
  },
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/logger')>('@open-mercato/shared/lib/logger')
  const record = (level: 'info' | 'warn') => (message: string, fields?: Record<string, unknown>) => {
    loggedLines.push({ level, message, fields })
  }
  const spyLogger = {
    debug: () => {},
    info: record('info'),
    warn: record('warn'),
    error: () => {},
    child: () => spyLogger,
  }
  return { ...actual, createLogger: () => spyLogger }
})

import { metrics, trace, ProxyTracerProvider } from '@opentelemetry/api'
import { logs } from '@opentelemetry/api-logs'
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs'
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics'
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg'
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici'
import {
  OtlpProvider,
  PG_INSTRUMENTATION_OPTIONS,
  createVariantInstrumentations,
  resolvePerfOtelVariant,
} from '../provider/otlp-provider'
import { resetTelemetryEnvCache } from '../env'

const SAVED_ENV = { ...process.env }

function disableAll(instrumentations: Instrumentation[] | undefined): void {
  for (const instrumentation of instrumentations ?? []) instrumentation.disable()
}

function capturedInstrumentations(): Instrumentation[] {
  const config = capturedSdkConfigs.at(-1)
  return (config?.instrumentations ?? []).flat() as Instrumentation[]
}

describe('resolvePerfOtelVariant', () => {
  it.each([
    [undefined, 'default', false, false],
    ['', 'default', false, false],
    ['  ', 'default', false, false],
    ['default', 'default', true, false],
    ['no-connect', 'no-connect', true, false],
    ['NO-PG', 'no-pg', true, false],
    [' metrics-only ', 'metrics-only', true, false],
    ['bogus', 'default', true, true],
  ])('resolves %p to %s (configured=%p, invalid=%p)', (raw, variant, configured, invalid) => {
    expect(resolvePerfOtelVariant(raw)).toEqual({ variant, configured, invalid })
  })
})

describe('createVariantInstrumentations', () => {
  it('default keeps pg (without connect spans, as on main) and undici', () => {
    const instrumentations = createVariantInstrumentations('default')
    try {
      expect(instrumentations).toHaveLength(2)
      expect(instrumentations[0]).toBeInstanceOf(PgInstrumentation)
      expect(instrumentations[0].getConfig()).toMatchObject({ enhancedDatabaseReporting: false })
      expect(instrumentations[0].getConfig()).toHaveProperty('ignoreConnectSpans', true)
      expect(instrumentations[1]).toBeInstanceOf(UndiciInstrumentation)
    } finally {
      disableAll(instrumentations)
    }
  })

  it('no-connect keeps the PII-safe pg options and drops connect spans', () => {
    const instrumentations = createVariantInstrumentations('no-connect')
    try {
      expect(instrumentations).toHaveLength(2)
      expect(instrumentations[0]).toBeInstanceOf(PgInstrumentation)
      expect(instrumentations[0].getConfig()).toMatchObject({
        enhancedDatabaseReporting: false,
        ignoreConnectSpans: true,
        requestHook: PG_INSTRUMENTATION_OPTIONS.requestHook,
      })
      expect(instrumentations[1]).toBeInstanceOf(UndiciInstrumentation)
    } finally {
      disableAll(instrumentations)
    }
  })

  it('no-pg keeps only undici', () => {
    const instrumentations = createVariantInstrumentations('no-pg')
    try {
      expect(instrumentations).toHaveLength(1)
      expect(instrumentations[0]).toBeInstanceOf(UndiciInstrumentation)
    } finally {
      disableAll(instrumentations)
    }
  })

  it('metrics-only has no instrumentation', () => {
    expect(createVariantInstrumentations('metrics-only')).toEqual([])
  })
})

describe('OtlpProvider with PERF_OTEL_VARIANT', () => {
  let provider: OtlpProvider | undefined

  beforeEach(() => {
    capturedSdkConfigs.length = 0
    sdkStarts.count = 0
    loggedLines.length = 0
    process.env = { ...SAVED_ENV, TELEMETRY_BACKEND: 'otlp' }
    delete process.env.PERF_OTEL_VARIANT
    resetTelemetryEnvCache()
  })

  afterEach(async () => {
    disableAll(capturedInstrumentations())
    if (provider) await provider.shutdown()
    provider = undefined
    metrics.disable()
    trace.disable()
    logs.disable()
    process.env = { ...SAVED_ENV }
    resetTelemetryEnvCache()
  })

  const testSeams = () => ({ spanProcessors: [], logRecordProcessors: [], metricReaders: [] })

  it('unset variant builds the main SDK setup and logs nothing', async () => {
    provider = new OtlpProvider(testSeams())
    await provider.start()
    expect(sdkStarts.count).toBe(1)
    const instrumentations = capturedInstrumentations()
    expect(instrumentations.map((entry) => entry.constructor)).toEqual([PgInstrumentation, UndiciInstrumentation])
    expect(instrumentations[0].getConfig()).toHaveProperty('ignoreConnectSpans', true)
    expect(capturedSdkConfigs[0].sampler).toBeDefined()
    expect(loggedLines).toEqual([])
  })

  it.each([
    ['default', [PgInstrumentation, UndiciInstrumentation]],
    ['no-connect', [PgInstrumentation, UndiciInstrumentation]],
    ['no-pg', [UndiciInstrumentation]],
  ])('%s passes the variant instrumentations to the SDK and logs the variant once', async (variant, expected) => {
    process.env.PERF_OTEL_VARIANT = variant
    provider = new OtlpProvider(testSeams())
    await provider.start()
    expect(capturedInstrumentations().map((entry) => entry.constructor)).toEqual(expected)
    expect(loggedLines).toEqual([{ level: 'info', message: 'OTel perf variant active', fields: { variant } }])
  })

  it('explicit instrumentations still win over the variant', async () => {
    process.env.PERF_OTEL_VARIANT = 'no-pg'
    provider = new OtlpProvider({ ...testSeams(), instrumentations: [] })
    await provider.start()
    expect(capturedInstrumentations()).toEqual([])
  })

  it('an invalid value falls back to default with one warning', async () => {
    process.env.PERF_OTEL_VARIANT = 'everything'
    provider = new OtlpProvider(testSeams())
    await provider.start()
    expect(capturedInstrumentations().map((entry) => entry.constructor)).toEqual([PgInstrumentation, UndiciInstrumentation])
    expect(loggedLines.filter((line) => line.level === 'warn')).toHaveLength(1)
    expect(loggedLines.at(-1)).toEqual({ level: 'info', message: 'OTel perf variant active', fields: { variant: 'default' } })
  })

  it('metrics-only removes tracing only: no SDK/tracer provider, spans still work, metrics and OTLP logs still export', async () => {
    process.env.PERF_OTEL_VARIANT = 'metrics-only'
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })
    const logExporter = new InMemoryLogRecordExporter()
    const logProcessor = new SimpleLogRecordProcessor({ exporter: logExporter })
    provider = new OtlpProvider({
      metricReaders: [reader],
      logRecordProcessors: [logProcessor],
      spanProcessors: [],
      instrumentations: [],
    })
    await provider.start()

    expect(capturedSdkConfigs).toHaveLength(0)
    const tracerProvider = trace.getTracerProvider()
    expect(tracerProvider).toBeInstanceOf(ProxyTracerProvider)
    expect((tracerProvider as ProxyTracerProvider).getDelegateTracer('probe')).toBeUndefined()

    expect(provider.runInSpan('perf.variant.probe', {}, (span) => {
      span.setAttribute('probe', true)
      return 42
    })).toBe(42)
    expect(provider.activeTraceContext()).toBeUndefined()

    provider.recordMetric({ kind: 'histogram', name: 'http.server.request.duration', value: 0.02, unit: 's' })
    provider.recordMetric({ kind: 'counter', name: 'om.perf.probe', value: 1 })
    provider.emitLog({ level: 'info', message: 'perf variant log probe' })
    await logProcessor.forceFlush()
    expect(logExporter.getFinishedLogRecords().map((record) => record.body)).toEqual(['perf variant log probe'])
    await provider.shutdown()
    provider = undefined

    const exported = exporter.getMetrics().flatMap((resourceMetrics) =>
      resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics))
    const names = exported.map((metric) => metric.descriptor.name)
    expect(names).toEqual(expect.arrayContaining(['http.server.request.duration', 'om.perf.probe']))
    const duration = exported.find((metric) => metric.descriptor.name === 'http.server.request.duration')
    const point = duration?.dataPoints[0]?.value as { buckets?: { boundaries: number[] } } | undefined
    expect(point?.buckets?.boundaries?.[0]).toBe(0.001)
    expect(names.filter((name) => name.startsWith('db.client.') || name === 'http.client.request.duration')).toEqual([])
    expect(loggedLines).toEqual([{ level: 'info', message: 'OTel perf variant active', fields: { variant: 'metrics-only' } }])
  })
})
