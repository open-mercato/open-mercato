/**
 * End-to-end tests for `withTelemetryTracingSuppressed()` through
 * `initTelemetry()` -> `createRuntime(provider)` -> `OtlpProvider.withTracingSuppressed()`.
 */
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import { InMemoryLogRecordExporter, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs'
import { InMemoryMetricExporter, PeriodicExportingMetricReader, AggregationTemporality } from '@opentelemetry/sdk-metrics'

import { initTelemetry, resetTelemetryInit, shutdownTelemetry } from '../init'
import { resetTelemetryEnvCache } from '../env'
import { OtlpProvider } from '../provider/otlp-provider'
import { registerProvider, resetActiveProvider } from '../provider/registry'
import type { TelemetryProvider } from '../types'
import {
  resetTelemetryRuntime,
  withTelemetrySpan,
  withTelemetryTracingSuppressed,
} from '@open-mercato/shared/lib/telemetry/runtime'

describe('withTelemetryTracingSuppressed end-to-end', () => {
  const savedBackend = process.env.TELEMETRY_BACKEND

  afterEach(async () => {
    await shutdownTelemetry()
    resetTelemetryInit()
    resetActiveProvider()
    resetTelemetryRuntime()
    if (savedBackend === undefined) delete process.env.TELEMETRY_BACKEND
    else process.env.TELEMETRY_BACKEND = savedBackend
    resetTelemetryEnvCache()
  })

  it('acts as a direct pass-through when telemetry is off', async () => {
    delete process.env.TELEMETRY_BACKEND
    resetTelemetryEnvCache()
    await initTelemetry()

    const result = withTelemetryTracingSuppressed(() => 'off-result')
    expect(result).toBe('off-result')
  })

  it('suppresses child spans created inside withTelemetryTracingSuppressed while OtlpProvider is active', async () => {
    const spanExporter = new InMemorySpanExporter()
    const logExporter = new InMemoryLogRecordExporter()
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE)
    const metricReader = new PeriodicExportingMetricReader({ exporter: metricExporter })

    const spanProcessor = new SimpleSpanProcessor(spanExporter)
    const provider = new OtlpProvider(
      {
        spanProcessors: [spanProcessor],
        logRecordProcessors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
        metricReaders: [metricReader],
        instrumentations: [],
      },
      'otlp-test-suppress',
    )
    registerProvider(provider)
    process.env.TELEMETRY_BACKEND = 'otlp-test-suppress'
    resetTelemetryEnvCache()

    await initTelemetry()
    // Warm up the global tracer provider after NodeSDK.start()
    withTelemetrySpan('warmup', () => undefined)
    await new Promise((resolve) => setTimeout(resolve, 10))
    spanExporter.reset()

    const value = withTelemetrySpan('outer.request', () => {
      const suppressed = withTelemetryTracingSuppressed(() =>
        withTelemetrySpan('suppressed.apm.write', () => 'written'),
      )
      withTelemetrySpan('visible.child', () => undefined)
      return suppressed
    })
    await spanProcessor.forceFlush()

    expect(value).toBe('written')
    const names = spanExporter.getFinishedSpans().map((span) => span.name)
    expect(names).toContain('outer.request')
    expect(names).toContain('visible.child')
    expect(names).not.toContain('suppressed.apm.write')
  })

  it('acts as a direct pass-through when a custom TelemetryProvider omits withTracingSuppressed', async () => {
    const customProvider: TelemetryProvider = {
      name: 'custom-no-suppress',
      supports: ['traces'],
      start: async () => {},
      shutdown: async () => {},
      runInSpan: (_name, _options, fn) => fn({
        setAttribute: () => {},
        setAttributes: () => {},
        recordException: () => {},
        setStatus: () => {},
        end: () => {},
      }),
      activeSpan: () => undefined,
      activeTraceContext: () => undefined,
      inject: () => {},
      runInRemoteSpan: (_carrier, _name, _options, fn) => fn({
        setAttribute: () => {},
        setAttributes: () => {},
        recordException: () => {},
        setStatus: () => {},
        end: () => {},
      }),
      emitLog: () => {},
      recordMetric: () => {},
    }
    registerProvider(customProvider)
    process.env.TELEMETRY_BACKEND = 'custom-no-suppress'
    resetTelemetryEnvCache()

    await initTelemetry()
    expect(withTelemetryTracingSuppressed(() => 123)).toBe(123)
  })
})
