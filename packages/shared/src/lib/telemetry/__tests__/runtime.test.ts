import {
  captureTelemetryTrace,
  collectTelemetryMetrics,
  getTelemetryRuntime,
  isTelemetryBackendEnabled,
  recordTelemetryMetric,
  registerTelemetryMetricCollector,
  registerTelemetryRuntime,
  registerTelemetryErrorReporter,
  reportTelemetryError,
  resetTelemetryMetricCollectors,
  resetTelemetryRuntime,
  withTelemetrySpan,
  type TelemetryRuntime,
  type TelemetrySpan,
  type TelemetrySpanOptions,
  type TelemetryTraceCarrier,
} from '../runtime'

type SpanCall = { name: string; options?: TelemetrySpanOptions }

describe('reportTelemetryError', () => {
  afterEach(() => resetTelemetryRuntime())

  it('invokes both the active runtime and all registered error reporters', () => {
    const firstReporter = jest.fn()
    const secondReporter = jest.fn()
    const runtimeReporter = jest.fn()
    const disposeFirst = registerTelemetryErrorReporter(firstReporter)
    const disposeSecond = registerTelemetryErrorReporter(secondReporter)
    registerTelemetryRuntime(createRuntime({ reportError: runtimeReporter }))
    const error = new Error('[internal] lookup failed')
    const context = { module: 'ui', code: 'ui.address_types_load_failed' }
    try {
      reportTelemetryError(error, context)
      expect(runtimeReporter).toHaveBeenCalledTimes(1)
      expect(runtimeReporter).toHaveBeenCalledWith(error, context)
      expect(firstReporter).toHaveBeenCalledTimes(1)
      expect(firstReporter).toHaveBeenCalledWith(error, context)
      expect(secondReporter).toHaveBeenCalledTimes(1)
      expect(secondReporter).toHaveBeenCalledWith(error, context)
    } finally {
      disposeFirst()
      disposeSecond()
    }
  })

  it('uses the reporters registered when dispatch starts even if the runtime unregisters one', () => {
    const reporter = jest.fn()
    const dispose = registerTelemetryErrorReporter(reporter)
    registerTelemetryRuntime(createRuntime({ reportError: () => dispose() }))
    const error = new Error('[internal] lookup failed')
    try {
      reportTelemetryError(error)
      expect(reporter).toHaveBeenCalledWith(error)

      reportTelemetryError(error)
      expect(reporter).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
    }
  })

  it('avoids double reporting when the active runtime reportError is also registered as an error reporter', () => {
    const sharedReporter = jest.fn()
    const dispose = registerTelemetryErrorReporter(sharedReporter)
    registerTelemetryRuntime(createRuntime({ reportError: sharedReporter }))
    const error = new Error('[internal] lookup failed')
    try {
      reportTelemetryError(error, { module: 'telemetry', code: 'telemetry.duplicate_guard' })
      expect(sharedReporter).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
    }
  })

  it('keeps other registered error reporters intact when one registration is disposed', () => {
    const first = jest.fn()
    const second = jest.fn()
    const disposeFirst = registerTelemetryErrorReporter(first)
    const disposeSecond = registerTelemetryErrorReporter(second)
    const error = new Error('[internal] lookup failed')
    try {
      reportTelemetryError(error)
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)

      disposeFirst()
      reportTelemetryError(error)
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(2)

      disposeSecond()
      reportTelemetryError(error)
      expect(second).toHaveBeenCalledTimes(2)
    } finally {
      disposeFirst()
      disposeSecond()
    }
  })

  it('isolates throwing runtime and throwing error reporters so remaining sinks still receive the error', () => {
    const runtimeReporter = jest.fn(() => {
      throw new Error('[internal] runtime failed')
    })
    const failingReporter = jest.fn(() => {
      throw new Error('[internal] reporter failed')
    })
    const survivingReporter = jest.fn()
    registerTelemetryRuntime(createRuntime({ reportError: runtimeReporter }))
    const disposeFailing = registerTelemetryErrorReporter(failingReporter)
    const disposeSurviving = registerTelemetryErrorReporter(survivingReporter)
    const error = new Error('[internal] original failure')
    try {
      expect(() => reportTelemetryError(error, { module: 'core', code: 'core.failed' })).not.toThrow()
      expect(runtimeReporter).toHaveBeenCalledTimes(1)
      expect(failingReporter).toHaveBeenCalledTimes(1)
      expect(survivingReporter).toHaveBeenCalledTimes(1)
      expect(survivingReporter).toHaveBeenCalledWith(error, { module: 'core', code: 'core.failed' })
    } finally {
      disposeFailing()
      disposeSurviving()
    }
  })
})

function createRuntime(overrides: Partial<TelemetryRuntime> = {}): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => true,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => {},
    reportError: () => {},
    shutdown: async () => {},
    ...overrides,
  }
}

function createTracingRuntime(): { runtime: TelemetryRuntime; calls: SpanCall[]; span: TelemetrySpan } {
  const calls: SpanCall[] = []
  const span: TelemetrySpan = { setAttributes: jest.fn(), updateName: jest.fn() }
  const runtime = createRuntime({
    withSpan: (name, fn, options) => {
      calls.push({ name, options })
      return fn(span)
    },
  })
  return { runtime, calls, span }
}

describe('isTelemetryBackendEnabled', () => {
  const originalBackend = process.env.TELEMETRY_BACKEND

  afterEach(() => {
    if (originalBackend === undefined) delete process.env.TELEMETRY_BACKEND
    else process.env.TELEMETRY_BACKEND = originalBackend
  })

  it('recognizes every supported backend', () => {
    for (const backend of ['console', 'signoz', 'newrelic', 'otlp']) {
      expect(isTelemetryBackendEnabled(backend)).toBe(true)
    }
  })

  it('normalizes surrounding whitespace and casing', () => {
    expect(isTelemetryBackendEnabled('  CoNsOle  ')).toBe(true)
    expect(isTelemetryBackendEnabled('\tOTLP\n')).toBe(true)
  })

  it('rejects unknown, blank, and missing values', () => {
    expect(isTelemetryBackendEnabled('off')).toBe(false)
    expect(isTelemetryBackendEnabled('consoles')).toBe(false)
    expect(isTelemetryBackendEnabled('')).toBe(false)
    expect(isTelemetryBackendEnabled('   ')).toBe(false)

    delete process.env.TELEMETRY_BACKEND
    expect(isTelemetryBackendEnabled()).toBe(false)
  })

  it('falls back to TELEMETRY_BACKEND only when no value is passed', () => {
    process.env.TELEMETRY_BACKEND = 'signoz'
    expect(isTelemetryBackendEnabled()).toBe(true)
    expect(isTelemetryBackendEnabled('off')).toBe(false)

    process.env.TELEMETRY_BACKEND = 'off'
    expect(isTelemetryBackendEnabled()).toBe(false)
    expect(isTelemetryBackendEnabled('console')).toBe(true)
  })
})

describe('telemetry runtime registry', () => {
  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('exposes no runtime until one is registered', () => {
    expect(getTelemetryRuntime()).toBeUndefined()
  })

  it('exposes the registered runtime across separate lookups', () => {
    const runtime = createRuntime()
    registerTelemetryRuntime(runtime)

    expect(getTelemetryRuntime()).toBe(runtime)
    expect(getTelemetryRuntime()).toBe(runtime)
  })

  it('clears the runtime when its own disposer runs', () => {
    const dispose = registerTelemetryRuntime(createRuntime())
    dispose()

    expect(getTelemetryRuntime()).toBeUndefined()
  })

  it('leaves a newer runtime in place when a superseded disposer runs', () => {
    const first = createRuntime()
    const second = createRuntime()
    const disposeFirst = registerTelemetryRuntime(first)
    registerTelemetryRuntime(second)

    disposeFirst()

    expect(getTelemetryRuntime()).toBe(second)
  })

  it('clears the runtime on reset', () => {
    registerTelemetryRuntime(createRuntime())
    resetTelemetryRuntime()

    expect(getTelemetryRuntime()).toBeUndefined()
  })
})

describe('telemetry metric bridge', () => {
  afterEach(() => {
    resetTelemetryMetricCollectors()
    resetTelemetryRuntime()
  })

  it('returns false without allocating a provider point when metrics are unavailable', () => {
    expect(recordTelemetryMetric({
      kind: 'gauge',
      name: 'om.db.pool.max',
      value: 20,
      unit: '{connection}',
    })).toBe(false)
  })

  it('forwards metric points through the optional runtime method', () => {
    const points: Parameters<NonNullable<TelemetryRuntime['recordMetric']>>[0][] = []
    registerTelemetryRuntime(createRuntime({ recordMetric: (point) => points.push(point) }))

    const recorded = recordTelemetryMetric({
      kind: 'histogram',
      name: 'om.db.pool.wait_time',
      value: 0.25,
      labels: { pool: 'primary' },
      unit: 's',
    })

    expect(recorded).toBe(true)
    expect(points).toEqual([{
      kind: 'histogram',
      name: 'om.db.pool.wait_time',
      value: 0.25,
      labels: { pool: 'primary' },
      unit: 's',
    }])
  })

  it('collects registered metric owners and stops after disposal', () => {
    const first = jest.fn()
    const second = jest.fn()
    const disposeFirst = registerTelemetryMetricCollector(first)
    registerTelemetryMetricCollector(second)

    collectTelemetryMetrics()
    disposeFirst()
    collectTelemetryMetrics()

    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)
  })

  it('uses a snapshot so collectors can dispose during collection', () => {
    const calls: string[] = []
    let disposeSecond = () => {}
    registerTelemetryMetricCollector(() => {
      calls.push('first')
      disposeSecond()
    })
    disposeSecond = registerTelemetryMetricCollector(() => {
      calls.push('second')
    })

    collectTelemetryMetrics()
    collectTelemetryMetrics()

    expect(calls).toEqual(['first', 'second', 'first'])
  })

  it('isolates collector failures and reports them without skipping later collectors', () => {
    const failure = new Error('[internal] collector failed')
    const nextCollector = jest.fn()
    const onError = jest.fn()
    const reportError = jest.fn()
    registerTelemetryRuntime(createRuntime({ reportError }))
    registerTelemetryMetricCollector(() => {
      throw failure
    })
    registerTelemetryMetricCollector(nextCollector)

    collectTelemetryMetrics(onError)

    expect(onError).toHaveBeenCalledWith(failure)
    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'telemetry',
      code: 'telemetry.metric_collector_failed',
    })
    expect(nextCollector).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('continues collection when the error callback fails (reporting throws: %s)', (reportingThrows) => {
    const failure = new Error('[internal] collector failed')
    const callbackFailure = new Error('[internal] error callback failed')
    const reportError = jest.fn(() => {
      if (reportingThrows) throw new Error('[internal] reporting sink failed')
    })
    registerTelemetryRuntime(createRuntime({ reportError }))
    const nextCollector = jest.fn()
    registerTelemetryMetricCollector(() => { throw failure })
    registerTelemetryMetricCollector(nextCollector)
    const onError = jest.fn(() => { throw callbackFailure })

    expect(() => collectTelemetryMetrics(onError)).not.toThrow()
    expect(() => collectTelemetryMetrics(onError)).not.toThrow()

    expect(nextCollector).toHaveBeenCalledTimes(2)
    expect(reportError).toHaveBeenCalledTimes(4)
    expect(reportError).toHaveBeenCalledWith(callbackFailure, {
      module: 'telemetry',
      code: 'telemetry.metric_collector_callback_failed',
    })
  })
})

describe('withTelemetrySpan', () => {
  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('runs the callback untraced with a usable noop span when telemetry is off', () => {
    const seen: TelemetrySpan[] = []
    const result = withTelemetrySpan('job.batch', (span) => {
      seen.push(span)
      span.setAttributes({ 'om.tenant_id': 'tenant-1', count: 2, ok: true })
      span.updateName?.('job.batch.renamed')
      return 'done'
    })

    expect(result).toBe('done')
    expect(seen).toHaveLength(1)
  })

  it('runs the callback untraced when the registered runtime predates span support', () => {
    registerTelemetryRuntime(createRuntime())

    const result = withTelemetrySpan('job.batch', (span) => {
      span.setAttributes({ ok: true })
      return 41 + 1
    })

    expect(result).toBe(42)
  })

  it('delegates to the runtime and forwards the name, options, and span', () => {
    const { runtime, calls, span } = createTracingRuntime()
    registerTelemetryRuntime(runtime)

    const options: TelemetrySpanOptions = {
      kind: 'consumer',
      root: true,
      links: [{ traceparent: '00-aaaa-bbbb-01' }],
      attributes: { 'data_sync.batch_index': 3 },
    }

    const result = withTelemetrySpan(
      'data_sync.import.batch',
      (received) => {
        expect(received).toBe(span)
        received.setAttributes({ 'data_sync.records': 10 })
        return 'traced'
      },
      options,
    )

    expect(result).toBe('traced')
    expect(calls).toEqual([{ name: 'data_sync.import.batch', options }])
    expect(span.setAttributes).toHaveBeenCalledWith({ 'data_sync.records': 10 })
  })

  it('propagates a callback failure from the traced path', () => {
    const { runtime } = createTracingRuntime()
    registerTelemetryRuntime(runtime)

    expect(() =>
      withTelemetrySpan('data_sync.import.batch', () => {
        throw new Error('[internal] batch failed')
      }),
    ).toThrow('[internal] batch failed')
  })
})

describe('captureTelemetryTrace', () => {
  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('returns undefined when telemetry is off', () => {
    expect(captureTelemetryTrace()).toBeUndefined()
  })

  it('returns undefined when the active runtime captures an empty carrier', () => {
    registerTelemetryRuntime(createRuntime({ captureTraceContext: () => ({}) }))

    expect(captureTelemetryTrace()).toBeUndefined()
  })

  it('returns the captured carrier when a trace is active', () => {
    const carrier: TelemetryTraceCarrier = { traceparent: '00-aaaa-bbbb-01' }
    registerTelemetryRuntime(createRuntime({ captureTraceContext: () => carrier }))

    expect(captureTelemetryTrace()).toEqual(carrier)
  })
})

describe('telemetry metric observer (APM Phase 0 PoC seam)', () => {
  it('feeds every point to the observer with or without a runtime and isolates observer failures', async () => {
    const runtimeModule = await import('../runtime')
    const seen: string[] = []
    const dispose = runtimeModule.registerTelemetryMetricObserver((point) => {
      seen.push(point.name)
      if (point.name === 'boom') throw new Error('observer failure')
    })
    expect(runtimeModule.recordTelemetryMetric({ kind: 'counter', name: 'a', value: 1 })).toBe(false)
    const before = runtimeModule.readTelemetryMetricObserverErrorCount()
    expect(() => runtimeModule.recordTelemetryMetric({ kind: 'counter', name: 'boom', value: 1 })).not.toThrow()
    expect(runtimeModule.readTelemetryMetricObserverErrorCount()).toBe(before + 1)
    dispose()
    runtimeModule.recordTelemetryMetric({ kind: 'counter', name: 'c', value: 1 })
    expect(seen).toEqual(['a', 'boom'])
  })
})
