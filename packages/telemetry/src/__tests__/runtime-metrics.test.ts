import {
  registerTelemetryMetricCollector,
  registerTelemetryRuntime,
  resetTelemetryMetricCollectors,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import {
  DEFAULT_RUNTIME_SAMPLE_INTERVAL_MS,
  createRuntimeMetricsSampler,
  resetRuntimeMetrics,
  startRuntimeMetrics,
  type EventLoopDelayMonitor,
  type RuntimeMetricSources,
} from '../runtime-metrics'
import { DEFAULT_METRIC_EXPORT_INTERVAL_MS, resetTelemetryEnvCache } from '../env'
import { initTelemetry, resetTelemetryInit, shutdownTelemetry } from '../init'
import { registerProvider, resetActiveProvider } from '../provider/registry'
import type { TelemetryProvider } from '../types'
import type { EventLoopUtilization } from 'node:perf_hooks'

function createRuntime(recordMetric: (point: TelemetryMetricPoint) => void): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordMetric,
    recordHttpDuration: () => {},
    reportError: () => {},
    shutdown: async () => {},
  }
}

describe('runtime metrics sampler', () => {
  afterEach(() => {
    resetRuntimeMetrics()
    resetTelemetryMetricCollectors()
    resetTelemetryRuntime()
  })

  it('records interval runtime values and invokes shared metric collectors', () => {
    const points: TelemetryMetricPoint[] = []
    registerTelemetryRuntime(createRuntime((point) => points.push(point)))
    const collectPool = jest.fn()
    registerTelemetryMetricCollector(collectPool)

    const delay: EventLoopDelayMonitor = {
      enable: jest.fn(),
      disable: jest.fn(),
      percentile: jest.fn((percentile) => percentile * 1_000_000),
      reset: jest.fn(),
    }
    const utilization: EventLoopUtilization[] = [
      { idle: 10, active: 10, utilization: 0.5 },
      { idle: 15, active: 25, utilization: 0.625 },
      { idle: 5, active: 15, utilization: 0.75 },
    ]
    let sample = () => {}
    const interval = { unref: jest.fn() } as unknown as ReturnType<typeof setInterval>
    const sources: RuntimeMetricSources = {
      createEventLoopDelayMonitor: () => delay,
      eventLoopUtilization: jest.fn(() => utilization.shift() ?? {
        idle: 0,
        active: 0,
        utilization: 0,
      }),
      memoryUsage: () => ({ rss: 123_456 }),
      heapSpaceStatistics: () => [{
        space_name: 'old_space',
        space_used_size: 78_900,
      }],
      setInterval: (handler, intervalMs) => {
        expect(intervalMs).toBe(10_000)
        sample = handler
        return interval
      },
      clearInterval: jest.fn(),
    }

    const dispose = createRuntimeMetricsSampler(sources)
    sample()

    expect(delay.enable).toHaveBeenCalledTimes(1)
    expect(interval.unref).toHaveBeenCalledTimes(1)
    expect(points).toEqual([
      {
        kind: 'gauge',
        name: 'nodejs.eventloop.utilization',
        value: 0.75,
        unit: '1',
      },
      {
        kind: 'gauge',
        name: 'nodejs.eventloop.delay.p50',
        value: 0.05,
        unit: 's',
      },
      {
        kind: 'gauge',
        name: 'nodejs.eventloop.delay.p90',
        value: 0.09,
        unit: 's',
      },
      {
        kind: 'gauge',
        name: 'nodejs.eventloop.delay.p99',
        value: 0.099,
        unit: 's',
      },
      {
        kind: 'gauge',
        name: 'process.memory.usage',
        value: 123_456,
        unit: 'By',
      },
      {
        kind: 'gauge',
        name: 'v8js.memory.heap.used',
        value: 78_900,
        labels: { 'v8js.heap.space.name': 'old_space' },
        unit: 'By',
      },
    ])
    expect(collectPool).toHaveBeenCalledTimes(1)
    expect(delay.reset).toHaveBeenCalledTimes(1)

    dispose()

    expect(sources.clearInterval).toHaveBeenCalledWith(interval)
    expect(delay.disable).toHaveBeenCalledTimes(1)
  })

  it('normalizes non-finite delay percentiles to zero', () => {
    const points: TelemetryMetricPoint[] = []
    registerTelemetryRuntime(createRuntime((point) => points.push(point)))
    let sample = () => {}
    const interval = { unref: jest.fn() } as unknown as ReturnType<typeof setInterval>
    const delay: EventLoopDelayMonitor = {
      enable: jest.fn(),
      disable: jest.fn(),
      percentile: () => Number.NaN,
      reset: jest.fn(),
    }
    const sources: RuntimeMetricSources = {
      createEventLoopDelayMonitor: () => delay,
      eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }),
      memoryUsage: () => ({ rss: 0 }),
      heapSpaceStatistics: () => [],
      setInterval: (handler) => {
        sample = handler
        return interval
      },
      clearInterval: jest.fn(),
    }

    const dispose = createRuntimeMetricsSampler(sources)
    sample()
    dispose()

    expect(points.filter((point) => point.name.startsWith('nodejs.eventloop.delay.')))
      .toEqual([
        { kind: 'gauge', name: 'nodejs.eventloop.delay.p50', value: 0, unit: 's' },
        { kind: 'gauge', name: 'nodejs.eventloop.delay.p90', value: 0, unit: 's' },
        { kind: 'gauge', name: 'nodejs.eventloop.delay.p99', value: 0, unit: 's' },
      ])
  })

  it.each([false, true])('reports sampling failures, recovers, and disposes once (reporting throws: %s)', (reportingThrows) => {
    const failure = new Error('[internal] memory sample failed')
    const reportError = jest.fn(() => {
      if (reportingThrows) throw new Error('[internal] reporting sink failed')
    })
    const points: TelemetryMetricPoint[] = []
    registerTelemetryRuntime({ ...createRuntime((point) => points.push(point)), reportError })
    let sample = () => {}
    const interval = { unref: jest.fn() } as unknown as ReturnType<typeof setInterval>
    const delay: EventLoopDelayMonitor = {
      enable: jest.fn(),
      disable: jest.fn(),
      percentile: () => 0,
      reset: jest.fn(),
    }
    const sources: RuntimeMetricSources = {
      createEventLoopDelayMonitor: () => delay,
      eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }),
      memoryUsage: jest.fn().mockImplementationOnce(() => { throw failure }).mockReturnValue({ rss: 123 }),
      heapSpaceStatistics: () => [],
      setInterval: (handler) => {
        sample = handler
        return interval
      },
      clearInterval: jest.fn(),
    }

    const dispose = createRuntimeMetricsSampler(sources)
    expect(sample).not.toThrow()
    expect(sample).not.toThrow()
    dispose()
    dispose()

    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'telemetry',
      code: 'telemetry.runtime_sampling_failed',
    })
    expect(points).toContainEqual({ kind: 'gauge', name: 'process.memory.usage', value: 123, unit: 'By' })
    expect(delay.reset).toHaveBeenCalledTimes(2)
    expect(delay.disable).toHaveBeenCalledTimes(1)
    expect(sources.clearInterval).toHaveBeenCalledTimes(1)
  })

  it('shares one process sampler until every owner releases it', () => {
    const interval = { unref: jest.fn() } as unknown as ReturnType<typeof setInterval>
    const delay: EventLoopDelayMonitor = {
      enable: jest.fn(),
      disable: jest.fn(),
      percentile: () => 0,
      reset: jest.fn(),
    }
    const sources: RuntimeMetricSources = {
      createEventLoopDelayMonitor: jest.fn(() => delay),
      eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }),
      memoryUsage: () => ({ rss: 0 }),
      heapSpaceStatistics: () => [],
      setInterval: jest.fn(() => interval),
      clearInterval: jest.fn(),
    }

    const releaseFirst = startRuntimeMetrics(sources)
    const releaseSecond = startRuntimeMetrics(sources)

    expect(sources.createEventLoopDelayMonitor).toHaveBeenCalledTimes(1)
    expect(sources.setInterval).toHaveBeenCalledTimes(1)

    releaseFirst()
    expect(sources.clearInterval).not.toHaveBeenCalled()

    releaseSecond()
    releaseSecond()

    expect(sources.clearInterval).toHaveBeenCalledTimes(1)
    expect(delay.disable).toHaveBeenCalledTimes(1)
  })

  it('honors a custom intervalMs option and falls back to 10s for invalid values', () => {
    const interval = { unref: jest.fn() } as unknown as ReturnType<typeof setInterval>
    const delay: EventLoopDelayMonitor = {
      enable: jest.fn(),
      disable: jest.fn(),
      percentile: () => 0,
      reset: jest.fn(),
    }
    const setIntervalSpy = jest.fn(() => interval)
    const sources: RuntimeMetricSources = {
      createEventLoopDelayMonitor: () => delay,
      eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }),
      memoryUsage: () => ({ rss: 0 }),
      heapSpaceStatistics: () => [],
      setInterval: setIntervalSpy,
      clearInterval: jest.fn(),
    }

    const disposeAligned = createRuntimeMetricsSampler(sources, { intervalMs: 60_000 })
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 60_000)
    disposeAligned()

    const releaseStart = startRuntimeMetrics(sources, { intervalMs: 15_000 })
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 15_000)
    releaseStart()

    for (const invalidInterval of [0, -1_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      const disposeFallback = createRuntimeMetricsSampler(sources, { intervalMs: invalidInterval })
      expect(setIntervalSpy).toHaveBeenLastCalledWith(
        expect.any(Function),
        DEFAULT_RUNTIME_SAMPLE_INTERVAL_MS,
      )
      disposeFallback()
    }
  })
})

describe('initTelemetry runtime metrics interval alignment', () => {
  const savedEnv = { ...process.env }

  function createStubProvider(name: string): TelemetryProvider {
    return {
      name,
      supports: ['traces', 'metrics'],
      async start() {},
      async shutdown() {},
      runInSpan: (_name, _options, fn) => fn({
        setAttribute() {},
        setAttributes() {},
        recordException() {},
        setStatus() {},
        end() {},
      }),
      activeSpan: () => undefined,
      activeTraceContext: () => undefined,
      inject() {},
      runInRemoteSpan: (_carrier, _name, _options, fn) => fn({
        setAttribute() {},
        setAttributes() {},
        recordException() {},
        setStatus() {},
        end() {},
      }),
      emitLog() {},
      recordMetric() {},
    }
  }

  beforeEach(() => {
    process.env = { ...savedEnv }
    delete process.env.TELEMETRY_BACKEND
    delete process.env.OTEL_METRIC_EXPORT_INTERVAL
    delete process.env.OTEL_METRIC_EXPORT_TIMEOUT
    resetActiveProvider()
    resetTelemetryInit()
    resetTelemetryEnvCache()
    resetRuntimeMetrics()
    resetTelemetryRuntime()
  })

  afterEach(async () => {
    await shutdownTelemetry()
    jest.restoreAllMocks()
    process.env = { ...savedEnv }
    resetActiveProvider()
    resetTelemetryInit()
    resetTelemetryEnvCache()
    resetRuntimeMetrics()
    resetTelemetryRuntime()
  })

  it('aligns runtime sampling with the default 60s OTLP export interval when unset', async () => {
    const setIntervalSpy = jest.spyOn(globalThis, 'setInterval')
    process.env.TELEMETRY_BACKEND = 'otlp'
    registerProvider(createStubProvider('otlp'))

    await initTelemetry()

    expect(setIntervalSpy).toHaveBeenCalledWith(
      expect.any(Function),
      DEFAULT_METRIC_EXPORT_INTERVAL_MS,
    )
  })

  it('aligns runtime sampling with custom OTEL_METRIC_EXPORT_INTERVAL for OTLP backends', async () => {
    const setIntervalSpy = jest.spyOn(globalThis, 'setInterval')
    process.env.TELEMETRY_BACKEND = 'signoz'
    process.env.OTEL_METRIC_EXPORT_INTERVAL = '15000'
    registerProvider(createStubProvider('signoz'))

    await initTelemetry()

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 15_000)
  })

  it('keeps the 10s default runtime sampling interval for console backend', async () => {
    const setIntervalSpy = jest.spyOn(globalThis, 'setInterval')
    process.env.TELEMETRY_BACKEND = 'console'
    process.env.OTEL_METRIC_EXPORT_INTERVAL = '60000'
    registerProvider(createStubProvider('console'))

    await initTelemetry()

    expect(setIntervalSpy).toHaveBeenCalledWith(
      expect.any(Function),
      DEFAULT_RUNTIME_SAMPLE_INTERVAL_MS,
    )
  })

  it('flushes registered telemetry metric collectors before shutting down the active provider', async () => {
    const events: string[] = []
    const stub = createStubProvider('otlp')
    stub.recordMetric = (point) => {
      events.push(`metric:${point.name}:${point.value}`)
    }
    stub.shutdown = async () => {
      events.push('provider:shutdown')
    }
    process.env.TELEMETRY_BACKEND = 'otlp'
    registerProvider(stub)
    await initTelemetry()

    const disposeCollector = registerTelemetryMetricCollector(() => {
      events.push('collector:flush')
    })
    try {
      await shutdownTelemetry()
      expect(events).toEqual(['collector:flush', 'provider:shutdown'])
    } finally {
      disposeCollector()
    }
  })
})
