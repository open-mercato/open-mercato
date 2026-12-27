import { registerLoggerExtension } from '../../logger'
import { CommandBus } from '../../commands/command-bus'
import { registerCommand, unregisterCommand } from '../../commands/registry'
import { applyResponseEnricherToRecord } from '../../crud/enricher-runner'
import { recordCrudConflict } from '../../crud/conflict-metrics'
import {
  ENCRYPTION_DEK_CACHE_METRIC,
  ENCRYPTION_DECRYPT_DURATION_METRIC,
  recordDekCacheMetric,
  recordDecryptDurationMetric,
  resetEncryptionMetricsForTests,
} from '../../encryption/metrics'
import {
  collectTelemetryMetrics,
  getTelemetryRuntime,
  hasTelemetryHttpObserver,
  hasTelemetryJobObserver,
  hasTelemetryMetricConsumer,
  hasTelemetryMetricObserver,
  recordTelemetryHttpDuration,
  recordTelemetryJobExecution,
  recordTelemetryMetric,
  registerTelemetryHttpObserver,
  registerTelemetryJobObserver,
  registerTelemetryMetricCollector,
  registerTelemetryMetricObserver,
  registerTelemetryRuntime,
  registerWorkerTelemetryStarter,
  resetTelemetryMetricCollectors,
  resetTelemetryObserversForTests,
  resetTelemetryRuntime,
  startWorkerTelemetryObservers,
  withTelemetryTracingSuppressed,
  type TelemetryHttpEvent,
  type TelemetryJobEvent,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '../runtime'

function createRuntime(overrides: Partial<TelemetryRuntime> = {}): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: jest.fn(),
    reportError: jest.fn(),
    shutdown: async () => {},
    ...overrides,
  }
}

describe('telemetry observer seams', () => {
  afterEach(() => {
    resetTelemetryObserversForTests()
    resetTelemetryMetricCollectors()
    resetTelemetryRuntime()
    resetEncryptionMetricsForTests()
    jest.restoreAllMocks()
  })

  describe('zero-consumer no-op and partial runtime fallback', () => {
    it('short-circuits cleanly when no runtime or observer is registered', () => {
      expect(hasTelemetryMetricObserver()).toBe(false)
      expect(hasTelemetryMetricConsumer()).toBe(false)
      expect(hasTelemetryHttpObserver()).toBe(false)
      expect(hasTelemetryJobObserver()).toBe(false)

      expect(recordTelemetryMetric({ kind: 'counter', name: 'om.test.counter', value: 1 })).toBe(false)
      expect(recordTelemetryJobExecution({
        queueName: 'events',
        attemptNumber: 1,
        durationMs: 12,
        outcome: 'ok',
        tenantId: 'tenant-1',
      })).toBe(false)
      expect(() => recordTelemetryHttpDuration({
        method: 'GET',
        route: '/health',
        status: 200,
        durationMs: 4,
        wallStartEpochMs: Date.now(),
      })).not.toThrow()
      expect(withTelemetryTracingSuppressed(() => 'direct')).toBe('direct')
    })

    it('returns false for non-histogram points on a recordHistogram-only runtime without metricObserver', () => {
      const recordHistogram = jest.fn()
      registerTelemetryRuntime(createRuntime({ recordHistogram }))

      expect(hasTelemetryMetricConsumer()).toBe(true)
      expect(recordTelemetryMetric({ kind: 'counter', name: 'om.test.counter', value: 1 })).toBe(false)
      expect(recordTelemetryMetric({ kind: 'gauge', name: 'om.test.gauge', value: 5 })).toBe(false)
      expect(recordHistogram).not.toHaveBeenCalled()

      expect(recordTelemetryMetric({
        kind: 'histogram',
        name: 'om.test.duration',
        value: 0.25,
        labels: { op: 'read' },
        unit: 's',
      })).toBe(true)
      expect(recordHistogram).toHaveBeenCalledTimes(1)
      expect(recordHistogram).toHaveBeenCalledWith('om.test.duration', 0.25, { op: 'read' }, 's')
    })

    it('prefers recordMetric over recordHistogram when both are present to avoid double-counting', () => {
      const recordMetric = jest.fn()
      const recordHistogram = jest.fn()
      registerTelemetryRuntime(createRuntime({ recordMetric, recordHistogram }))

      expect(recordTelemetryMetric({
        kind: 'histogram',
        name: 'om.command.duration',
        value: 0.1,
        labels: { 'command.id': 'demo.run', 'command.mode': 'execute', outcome: 'ok' },
        unit: 's',
      })).toBe(true)

      expect(recordMetric).toHaveBeenCalledTimes(1)
      expect(recordHistogram).not.toHaveBeenCalled()
    })
  })

  describe('single-slot registration, overwrite warnings, and reference-checked disposers', () => {
    it('warns on distinct observer overwrite (throttled) and ignores stale disposers', () => {
      const emit = jest.fn()
      const disposeLogger = registerLoggerExtension({ emit })
      const firstMetric = jest.fn()
      const secondMetric = jest.fn()
      try {
        const disposeFirst = registerTelemetryMetricObserver(firstMetric)
        expect(hasTelemetryMetricObserver()).toBe(true)
        expect(hasTelemetryMetricConsumer()).toBe(true)

        // Identical reference does not warn
        registerTelemetryMetricObserver(firstMetric)
        expect(emit).not.toHaveBeenCalled()

        const disposeSecond = registerTelemetryMetricObserver(secondMetric)
        expect(emit).toHaveBeenCalledTimes(1)
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }))

        // Stale disposer leaves active observer intact
        disposeFirst()
        expect(hasTelemetryMetricObserver()).toBe(true)
        recordTelemetryMetric({ kind: 'counter', name: 'om.test', value: 1 })
        expect(firstMetric).not.toHaveBeenCalled()
        expect(secondMetric).toHaveBeenCalledTimes(1)

        disposeSecond()
        expect(hasTelemetryMetricObserver()).toBe(false)
      } finally {
        disposeLogger()
      }
    })

    it('tracks HTTP and job observer disposers by reference identity', () => {
      const httpA = jest.fn()
      const httpB = jest.fn()
      const disposeHttpA = registerTelemetryHttpObserver(httpA)
      const disposeHttpB = registerTelemetryHttpObserver(httpB)
      disposeHttpA()
      expect(hasTelemetryHttpObserver()).toBe(true)
      disposeHttpB()
      expect(hasTelemetryHttpObserver()).toBe(false)

      const jobA = jest.fn()
      const jobB = jest.fn()
      const disposeJobA = registerTelemetryJobObserver(jobA)
      const disposeJobB = registerTelemetryJobObserver(jobB)
      disposeJobA()
      expect(hasTelemetryJobObserver()).toBe(true)
      disposeJobB()
      expect(hasTelemetryJobObserver()).toBe(false)
    })
  })

  describe('fan-out, dual-mode zero double-counting, and error isolation', () => {
    it('delivers metrics to both OTel runtime and metricObserver once each without double-counting', () => {
      const runtimePoints: TelemetryMetricPoint[] = []
      const observerPoints: TelemetryMetricPoint[] = []
      registerTelemetryRuntime(createRuntime({ recordMetric: (point) => runtimePoints.push(point) }))
      registerTelemetryMetricObserver((point) => observerPoints.push(point))

      const point: TelemetryMetricPoint = {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        labels: { kind: 'version' },
        unit: '{conflict}',
      }
      expect(recordTelemetryMetric(point)).toBe(true)
      expect(runtimePoints).toEqual([point])
      expect(observerPoints).toEqual([point])
    })

    it('isolates throwing metricObserver without calling reportError, and still notifies observer if active runtime throws', () => {
      const reportError = jest.fn()
      const runtimePoints: TelemetryMetricPoint[] = []
      const emit = jest.fn()
      const disposeLogger = registerLoggerExtension({ emit })
      try {
        registerTelemetryRuntime(createRuntime({
          recordMetric: (point) => runtimePoints.push(point),
          reportError,
        }))
        registerTelemetryMetricObserver(() => {
          throw new Error('observer boom')
        })

        const point: TelemetryMetricPoint = { kind: 'counter', name: 'om.test.err', value: 1 }
        expect(() => recordTelemetryMetric(point)).not.toThrow()
        expect(() => recordTelemetryMetric(point)).not.toThrow()
        expect(runtimePoints).toHaveLength(2)
        expect(reportError).not.toHaveBeenCalled()
        // 30s throttle logs only once per metric name
        expect(emit).toHaveBeenCalledTimes(1)
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }))

        // When active runtime throws, observer still runs and active runtime error propagates
        const observed: TelemetryMetricPoint[] = []
        const runtimeFailure = new Error('otel sink boom')
        registerTelemetryRuntime(createRuntime({
          recordMetric: () => {
            throw runtimeFailure
          },
          reportError,
        }))
        registerTelemetryMetricObserver((p) => observed.push(p))

        expect(() => recordTelemetryMetric(point)).toThrow(runtimeFailure)
        expect(observed).toEqual([point])
      } finally {
        disposeLogger()
      }
    })

    it('forwards HTTP duration to OTel without tenantId and to httpObserver with moduleId/tenantId, honoring skipApmObserver', () => {
      const runtimeHttp = jest.fn()
      const observed: TelemetryHttpEvent[] = []
      registerTelemetryRuntime(createRuntime({ recordHttpDuration: runtimeHttp }))
      registerTelemetryHttpObserver((event) => observed.push(event))

      const event: TelemetryHttpEvent = {
        method: 'POST',
        route: '/customers/people',
        moduleId: 'customers',
        status: 201,
        durationMs: 42.5,
        wallStartEpochMs: 1_700_000_000_000,
        tenantId: '11111111-1111-4111-8111-111111111111',
      }

      recordTelemetryHttpDuration(event)
      expect(runtimeHttp).toHaveBeenCalledTimes(1)
      expect(runtimeHttp).toHaveBeenCalledWith('POST', '/customers/people', 201, 1_700_000_000_000)
      expect(observed).toEqual([event])

      // skipApmObserver suppresses only httpObserver, keeping OTel intact
      recordTelemetryHttpDuration({ ...event, route: '/apm/health' }, { skipApmObserver: true })
      expect(runtimeHttp).toHaveBeenCalledTimes(2)
      expect(runtimeHttp).toHaveBeenLastCalledWith('POST', '/apm/health', 201, 1_700_000_000_000)
      expect(observed).toHaveLength(1)
    })

    it('isolates throwing httpObserver and jobObserver without calling reportError, and rethrows active HTTP runtime error after observer runs', () => {
      const reportError = jest.fn()
      const emit = jest.fn()
      const disposeLogger = registerLoggerExtension({ emit })
      const runtimeFailure = new Error('otel http boom')
      const httpEvents: TelemetryHttpEvent[] = []
      try {
        registerTelemetryRuntime(createRuntime({
          recordHttpDuration: () => {
            throw runtimeFailure
          },
          reportError,
        }))
        registerTelemetryHttpObserver((ev) => httpEvents.push(ev))

        const httpEvent: TelemetryHttpEvent = {
          method: 'GET',
          route: '/orders',
          status: 200,
          durationMs: 10,
          wallStartEpochMs: 1_700_000_000_000,
        }
        expect(() => recordTelemetryHttpDuration(httpEvent)).toThrow(runtimeFailure)
        expect(httpEvents).toEqual([httpEvent])

        // Throwing HTTP observer does not throw and does not reportError
        registerTelemetryRuntime(createRuntime({ reportError }))
        registerTelemetryHttpObserver(() => {
          throw new Error('http observer boom')
        })
        emit.mockClear()
        expect(() => recordTelemetryHttpDuration(httpEvent)).not.toThrow()
        expect(reportError).not.toHaveBeenCalled()

        // Throwing job observer does not throw and does not reportError
        const jobEvent: TelemetryJobEvent = {
          queueName: 'events',
          attemptNumber: 1,
          durationMs: 15,
          outcome: 'ok',
          tenantId: '11111111-1111-4111-8111-111111111111',
        }
        registerTelemetryJobObserver(() => {
          throw new Error('job observer boom')
        })
        expect(recordTelemetryJobExecution(jobEvent)).toBe(true)
        expect(reportError).not.toHaveBeenCalled()
        expect(emit).toHaveBeenCalledTimes(2)
      } finally {
        disposeLogger()
      }
    })

    it('isolates rejecting async observers and thenables across metric, HTTP, and job signals through the throttled warning path', async () => {
      const reportError = jest.fn()
      const runtimeMetric = jest.fn()
      const runtimeHttp = jest.fn()
      const emit = jest.fn()
      const disposeLogger = registerLoggerExtension({ emit })
      const unhandledRejections: unknown[] = []
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason)
      }
      process.on('unhandledRejection', onUnhandledRejection)

      try {
        registerTelemetryRuntime(createRuntime({
          recordMetric: runtimeMetric,
          recordHttpDuration: runtimeHttp,
          reportError,
        }))

        const metricFailure = new Error('async metric observer boom')
        registerTelemetryMetricObserver(async () => {
          throw metricFailure
        })
        const metricPoint: TelemetryMetricPoint = { kind: 'counter', name: 'om.test.async_err', value: 1 }
        expect(recordTelemetryMetric(metricPoint)).toBe(true)
        expect(recordTelemetryMetric(metricPoint)).toBe(true)

        const httpFailure = new Error('async http observer boom')
        registerTelemetryHttpObserver(async () => {
          throw httpFailure
        })
        const httpEvent: TelemetryHttpEvent = {
          method: 'GET',
          route: '/orders/async-err',
          status: 200,
          durationMs: 8,
          wallStartEpochMs: 1_700_000_000_000,
        }
        recordTelemetryHttpDuration(httpEvent)
        recordTelemetryHttpDuration(httpEvent)

        const jobFailure = new Error('async job observer boom')
        const disposeAsyncJobObserver = registerTelemetryJobObserver(async () => {
          throw jobFailure
        })
        const jobEvent: TelemetryJobEvent = {
          queueName: 'async-err-queue',
          attemptNumber: 1,
          durationMs: 12,
          outcome: 'ok',
        }
        expect(recordTelemetryJobExecution(jobEvent)).toBe(true)
        expect(recordTelemetryJobExecution(jobEvent)).toBe(true)
        disposeAsyncJobObserver()

        // Custom thenable returning a rejection synchronously via .then
        const thenableFailure = new Error('custom thenable boom')
        registerTelemetryJobObserver((() => ({
          then: (_onFulfilled?: unknown, onRejected?: (reason: unknown) => unknown) => {
            onRejected?.(thenableFailure)
          },
        })) as unknown as () => void)
        expect(recordTelemetryJobExecution({ ...jobEvent, queueName: 'thenable-err-queue' })).toBe(true)

        // Flush microtask & timer queues so any unhandled rejection would surface
        await new Promise((resolve) => setImmediate(resolve))

        expect(unhandledRejections).toEqual([])
        expect(runtimeMetric).toHaveBeenCalledTimes(2)
        expect(runtimeHttp).toHaveBeenCalledTimes(2)
        expect(reportError).not.toHaveBeenCalled()
        // 30s throttle logs once per signal/key: metric + http + async job + thenable job = 4 warnings
        expect(emit).toHaveBeenCalledTimes(4)
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({
          level: 'warn',
          message: 'Telemetry metric observer rejected',
        }))
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({
          level: 'warn',
          message: 'Telemetry HTTP observer rejected',
        }))
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({
          level: 'warn',
          message: 'Telemetry job observer rejected',
        }))
      } finally {
        process.off('unhandledRejection', onUnhandledRejection)
        disposeLogger()
      }
    })
  })

  describe('APM-only emitter gating parity and collector pull ownership', () => {
    it('delivers command-bus, enricher-runner, encryption, crud conflict, and collector-backed metrics in APM-only mode', async () => {
      const observed: TelemetryMetricPoint[] = []
      registerTelemetryMetricObserver((point) => observed.push(point))

      // 1. CommandBus — runs run(NOOP_COMMAND_SPAN) without any OTel runtime
      const commandId = 'test.apm_only_command'
      registerCommand({
        id: commandId,
        execute: async () => ({ ok: true }),
      })
      try {
        const bus = new CommandBus()
        const res = await bus.execute(commandId, {
          input: {},
          ctx: {
            container: { resolve: () => undefined, hasRegistration: () => false } as never,
            auth: null,
            organizationScope: null,
            selectedOrganizationId: null,
            organizationIds: null,
          },
          skipLog: true,
        })
        expect(res.result).toEqual({ ok: true })
      } finally {
        unregisterCommand(commandId)
      }

      // 2. Enricher runner
      await applyResponseEnricherToRecord(
        { id: 'rec-1' },
        'demo:entity',
        { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1', userFeatures: [] },
        [{
          moduleId: 'demo',
          enricher: {
            id: 'demo.apm_enricher',
            targetEntity: 'demo:entity',
            enrichOne: async (record) => ({ ...record, extra: 1 }),
          },
        }],
      )

      // 3. Encryption DEK cache buffering + decrypt duration + collector pull
      recordDekCacheMetric('service', 'hit')
      recordDekCacheMetric('service', 'hit')
      recordDecryptDurationMetric(0.012)

      // 4. Unconditional emitters (crud conflict + custom pull collector representing pool/replica/audit gauges)
      recordCrudConflict('version')
      registerTelemetryMetricCollector(() => {
        recordTelemetryMetric({ kind: 'gauge', name: 'om.db.pool.connections', value: 4, labels: { state: 'active' }, unit: '{connection}' })
        recordTelemetryMetric({ kind: 'gauge', name: 'om.db.replica.healthy', value: 1, unit: '1' })
        recordTelemetryMetric({ kind: 'gauge', name: 'om.audit_logs.pending_writes', value: 0, unit: '{record}' })
      })

      // Before pulling collectors, coalesced DEK counts are still buffered
      expect(observed.find((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)).toBeUndefined()

      // APM-only consumer pulls collectors only while getTelemetryRuntime() is unset
      if (!getTelemetryRuntime()) {
        collectTelemetryMetrics()
      }

      const names = observed.map((p) => p.name)
      expect(names).toEqual(expect.arrayContaining([
        'om.command.duration',
        'om.enricher.duration',
        ENCRYPTION_DEK_CACHE_METRIC,
        ENCRYPTION_DECRYPT_DURATION_METRIC,
        'om.crud.conflict',
        'om.db.pool.connections',
        'om.db.replica.healthy',
        'om.audit_logs.pending_writes',
      ]))

      const dekPoint = observed.find((p) => p.name === ENCRYPTION_DEK_CACHE_METRIC)
      expect(dekPoint).toEqual({
        kind: 'counter',
        name: ENCRYPTION_DEK_CACHE_METRIC,
        value: 2,
        labels: { cache: 'service', outcome: 'hit' },
        unit: '{lookup}',
      })
    })

    it('enforces single-puller ownership when OTel runtime is registered', () => {
      const runtimePoints: TelemetryMetricPoint[] = []
      const observerPoints: TelemetryMetricPoint[] = []
      registerTelemetryRuntime(createRuntime({ recordMetric: (p) => runtimePoints.push(p) }))
      registerTelemetryMetricObserver((p) => observerPoints.push(p))

      recordDekCacheMetric('service', 'miss')

      // APM timer skips pull while OTel runtime is active
      const apmTick = () => {
        if (getTelemetryRuntime()) return
        collectTelemetryMetrics()
      }
      apmTick()
      expect(runtimePoints).toHaveLength(0)
      expect(observerPoints).toHaveLength(0)

      // OTel sampler pulls once; both OTel and APM observer receive the exact same flushed count once
      collectTelemetryMetrics()
      expect(runtimePoints).toHaveLength(1)
      expect(observerPoints).toHaveLength(1)
      expect(runtimePoints[0]?.value).toBe(1)
      expect(observerPoints[0]?.value).toBe(1)
    })
  })

  describe('worker telemetry starters concurrency and lifecycle matrix', () => {
    it('executes each registered starter once single-flight under concurrent Promise.all calls', async () => {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => { release = resolve })
      const starterA = jest.fn(async () => { await gate })
      const starterB = jest.fn(async () => {})

      registerWorkerTelemetryStarter('apm', starterA)
      registerWorkerTelemetryStarter('custom', starterB)

      const calls = Promise.all([
        startWorkerTelemetryObservers(),
        startWorkerTelemetryObservers(),
        startWorkerTelemetryObservers(),
      ])
      release()
      await calls

      expect(starterA).toHaveBeenCalledTimes(1)
      expect(starterA).toHaveBeenCalledWith({ role: 'worker' })
      expect(starterB).toHaveBeenCalledTimes(1)
      expect(starterB).toHaveBeenCalledWith({ role: 'worker' })
    })

    it('runs late-registered starters under new ids without re-running already-started ids', async () => {
      const first = jest.fn(async () => {})
      const second = jest.fn(async () => {})

      registerWorkerTelemetryStarter('first', first)
      await startWorkerTelemetryObservers()
      expect(first).toHaveBeenCalledTimes(1)

      registerWorkerTelemetryStarter('second', second)
      await startWorkerTelemetryObservers()
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
    })

    it('warns on duplicate id overwrite, clears cached promise, treats identical reference as no-op, and checks identity on dispose', async () => {
      const emit = jest.fn()
      const disposeLogger = registerLoggerExtension({ emit })
      const starter1 = jest.fn(async () => {})
      const starter2 = jest.fn(async () => {})
      try {
        const dispose1 = registerWorkerTelemetryStarter('apm', starter1)
        await startWorkerTelemetryObservers()
        expect(starter1).toHaveBeenCalledTimes(1)

        // Identical reference re-registration is a silent no-op and keeps cached promise
        registerWorkerTelemetryStarter('apm', starter1)
        expect(emit).not.toHaveBeenCalled()
        await startWorkerTelemetryObservers()
        expect(starter1).toHaveBeenCalledTimes(1)

        // Different reference logs a warning, replaces starter, and clears cached started promise
        const dispose2 = registerWorkerTelemetryStarter('apm', starter2)
        expect(emit).toHaveBeenCalledTimes(1)
        expect(emit).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }))

        // Stale disposer does not remove starter2
        dispose1()
        await startWorkerTelemetryObservers()
        expect(starter2).toHaveBeenCalledTimes(1)

        // Active disposer removes starter2 and its cached promise
        dispose2()
        const starter3 = jest.fn(async () => {})
        registerWorkerTelemetryStarter('apm', starter3)
        await startWorkerTelemetryObservers()
        expect(starter3).toHaveBeenCalledTimes(1)
      } finally {
        disposeLogger()
      }
    })

    it('caches a fatal rejected promise until the starter is disposed/replaced or reset', async () => {
      const fatal = new Error('fatal apm startup policy error')
      const failingStarter = jest.fn(async () => { throw fatal })

      const dispose = registerWorkerTelemetryStarter('apm', failingStarter)
      await expect(startWorkerTelemetryObservers()).rejects.toBe(fatal)
      // Cached rejection does not re-invoke the starter on subsequent calls
      await expect(startWorkerTelemetryObservers()).rejects.toBe(fatal)
      expect(failingStarter).toHaveBeenCalledTimes(1)

      // Disposing clears the cached rejection so a fresh registration can succeed
      dispose()
      const healthyStarter = jest.fn(async () => {})
      registerWorkerTelemetryStarter('apm', healthyStarter)
      await expect(startWorkerTelemetryObservers()).resolves.toBeUndefined()
      expect(healthyStarter).toHaveBeenCalledTimes(1)
    })
  })
})
