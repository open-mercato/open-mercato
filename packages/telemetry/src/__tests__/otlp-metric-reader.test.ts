/**
 * Verifies OtlpProvider constructs its default PeriodicExportingMetricReader
 * with validated OTEL_METRIC_EXPORT_INTERVAL / OTEL_METRIC_EXPORT_TIMEOUT
 * options — running against the real OpenTelemetry SDK constructor so any
 * invalid interval/timeout pair (such as interval < timeout) would throw.
 */
import type {
  PeriodicExportingMetricReader,
  PeriodicExportingMetricReaderOptions,
} from '@opentelemetry/sdk-metrics'

const capturedReaderOptions: PeriodicExportingMetricReaderOptions[] = []

jest.mock('@opentelemetry/sdk-metrics', () => {
  const actual = jest.requireActual<typeof import('@opentelemetry/sdk-metrics')>(
    '@opentelemetry/sdk-metrics',
  )
  class SpyPeriodicExportingMetricReader extends actual.PeriodicExportingMetricReader {
    constructor(options: PeriodicExportingMetricReaderOptions) {
      super(options)
      capturedReaderOptions.push(options)
    }
  }
  return {
    ...actual,
    PeriodicExportingMetricReader: SpyPeriodicExportingMetricReader,
  }
})

import { InMemoryMetricExporter, AggregationTemporality } from '@opentelemetry/sdk-metrics'
import { OtlpProvider } from '../provider/otlp-provider'
import { resetTelemetryEnvCache } from '../env'

const SAVED_ENV = { ...process.env }

describe('OtlpProvider default PeriodicExportingMetricReader', () => {
  let provider: OtlpProvider | undefined

  beforeEach(() => {
    capturedReaderOptions.length = 0
    process.env = { ...SAVED_ENV, TELEMETRY_BACKEND: 'otlp' }
    delete process.env.OTEL_METRIC_EXPORT_INTERVAL
    delete process.env.OTEL_METRIC_EXPORT_TIMEOUT
    resetTelemetryEnvCache()
  })

  afterEach(async () => {
    if (provider) {
      await provider.shutdown()
      provider = undefined
    }
    process.env = { ...SAVED_ENV }
    resetTelemetryEnvCache()
  })

  it('uses OpenTelemetry 60000 ms / 30000 ms defaults when env vars are unset', async () => {
    provider = new OtlpProvider({
      spanProcessors: [],
      logRecordProcessors: [],
      instrumentations: [],
    })
    await provider.start()

    expect(capturedReaderOptions).toHaveLength(1)
    expect(capturedReaderOptions[0]).toMatchObject({
      exportIntervalMillis: 60_000,
      exportTimeoutMillis: 30_000,
    })
  })

  it('passes OTEL_METRIC_EXPORT_INTERVAL=10000 and clamps the 30s default timeout without throwing', async () => {
    process.env.OTEL_METRIC_EXPORT_INTERVAL = '10000'
    resetTelemetryEnvCache()

    provider = new OtlpProvider({
      spanProcessors: [],
      logRecordProcessors: [],
      instrumentations: [],
    })
    await expect(provider.start()).resolves.toBeUndefined()

    expect(capturedReaderOptions).toHaveLength(1)
    expect(capturedReaderOptions[0]).toMatchObject({
      exportIntervalMillis: 10_000,
      exportTimeoutMillis: 10_000,
    })
  })

  it('clamps explicit OTEL_METRIC_EXPORT_TIMEOUT > OTEL_METRIC_EXPORT_INTERVAL so startup does not throw', async () => {
    process.env.OTEL_METRIC_EXPORT_INTERVAL = '10000'
    process.env.OTEL_METRIC_EXPORT_TIMEOUT = '30000'
    resetTelemetryEnvCache()

    provider = new OtlpProvider({
      spanProcessors: [],
      logRecordProcessors: [],
      instrumentations: [],
    })
    await expect(provider.start()).resolves.toBeUndefined()

    expect(capturedReaderOptions).toHaveLength(1)
    expect(capturedReaderOptions[0]).toMatchObject({
      exportIntervalMillis: 10_000,
      exportTimeoutMillis: 10_000,
    })
  })

  it('honors explicit OTEL_METRIC_EXPORT_TIMEOUT when it is below OTEL_METRIC_EXPORT_INTERVAL', async () => {
    process.env.OTEL_METRIC_EXPORT_INTERVAL = '10000'
    process.env.OTEL_METRIC_EXPORT_TIMEOUT = '4000'
    resetTelemetryEnvCache()

    provider = new OtlpProvider({
      spanProcessors: [],
      logRecordProcessors: [],
      instrumentations: [],
    })
    await provider.start()

    expect(capturedReaderOptions).toHaveLength(1)
    expect(capturedReaderOptions[0]).toMatchObject({
      exportIntervalMillis: 10_000,
      exportTimeoutMillis: 4_000,
    })
  })

  it('falls back to defaults when OTEL_METRIC_EXPORT_INTERVAL is invalid', async () => {
    process.env.OTEL_METRIC_EXPORT_INTERVAL = 'not-a-number'
    resetTelemetryEnvCache()

    provider = new OtlpProvider({
      spanProcessors: [],
      logRecordProcessors: [],
      instrumentations: [],
    })
    await provider.start()

    expect(capturedReaderOptions).toHaveLength(1)
    expect(capturedReaderOptions[0]).toMatchObject({
      exportIntervalMillis: 60_000,
      exportTimeoutMillis: 30_000,
    })
  })

  it('keeps an explicit metricReaders override instead of constructing the default reader', async () => {
    const actual = jest.requireActual<typeof import('@opentelemetry/sdk-metrics')>(
      '@opentelemetry/sdk-metrics',
    )
    const customReader: PeriodicExportingMetricReader = new actual.PeriodicExportingMetricReader({
      exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
      exportIntervalMillis: 25_000,
      exportTimeoutMillis: 5_000,
    })
    capturedReaderOptions.length = 0

    provider = new OtlpProvider({
      spanProcessors: [],
      logRecordProcessors: [],
      metricReaders: [customReader],
      instrumentations: [],
    })
    await provider.start()

    expect(capturedReaderOptions).toHaveLength(0)
  })
})
