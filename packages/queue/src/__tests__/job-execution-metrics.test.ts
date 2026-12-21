import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createQueue } from '../factory'
import { registerLoggerExtension } from '@open-mercato/shared/lib/logger'
import {
  registerTelemetryJobObserver,
  registerTelemetryMetricObserver,
  registerTelemetryRuntime,
  resetTelemetryObserversForTests,
  resetTelemetryRuntime,
  type TelemetryJobEvent,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { parseTimestampMs, recordJobExecution, recordJobExhausted } from '@open-mercato/queue-provider-kit/metrics'
import type {
  QueueDriverCapabilities,
  QueueDriverConsumerOptions,
  QueueDriverDefinition,
  QueueDriverEnvelope,
  QueueDriverRuntime,
  QueueProviderRegistration,
} from '../driver'
import type { QueuedJob } from '../types'
import { QUEUE_DRIVER_CONTRACT_VERSION } from '../driver'

type MockBullJob<T> = {
  id?: string
  data: T
  attemptsMade: number
  timestamp?: number
  delay?: number
  opts?: { delay?: number }
  processedOn?: number
  moveToDelayed: jest.Mock<Promise<void>, [number, string?]>
}

type CapturedBullProcessor = (job: MockBullJob<unknown>, token?: string) => Promise<void>

const capturedProcessors: CapturedBullProcessor[] = []

class MockDelayedError extends Error {
  constructor() {
    super('delayed')
    this.name = 'DelayedError'
  }
}

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrlOrThrow: jest.fn(() => 'redis://127.0.0.1:6379'),
  parseRedisUrl: jest.requireActual('@open-mercato/shared/lib/redis/connection').parseRedisUrl,
  REDIS_WIRE_PROTOCOL: 3,
}))

jest.mock('bullmq', () => {
  class MockQueue<T> {
    add = jest.fn(async () => ({ id: 'bull-job-id' }))
    close = jest.fn(async () => {})
    obliterate = jest.fn(async () => {})
    getJobCounts = jest.fn(async () => ({ waiting: 0, active: 0, completed: 0, failed: 0 }))
    getJobs = jest.fn(async () => [] as Array<{ id?: string; data?: T }>)
  }

  class MockWorker<T> {
    constructor(
      _name: string,
      processor: (job: MockBullJob<T>, token?: string) => Promise<void>,
      _opts: unknown,
    ) {
      capturedProcessors.push(processor as unknown as CapturedBullProcessor)
    }

    on = jest.fn()
    close = jest.fn(async () => {})
  }

  return { Queue: MockQueue, Worker: MockWorker, DelayedError: MockDelayedError }
})

function runtimeStub() {
  const metrics: TelemetryMetricPoint[] = []
  const runtime = {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: <T>(_carrier: unknown, _name: string, fn: () => T) => fn(),
    withSpan: <T>(_name: string, fn: (span: { setAttributes: () => void }) => T) => fn({ setAttributes: () => {} }),
    recordMetric: (point: TelemetryMetricPoint) => {
      metrics.push(point)
    },
    recordHttpDuration: () => {},
    reportError: () => {},
    shutdown: async () => {},
  } as unknown as TelemetryRuntime
  return { runtime, metrics }
}

describe('queue execution metrics', () => {
  afterEach(() => {
    resetTelemetryRuntime()
    resetTelemetryObserversForTests()
    capturedProcessors.length = 0
  })

  describe('recordJobExecution helper', () => {
    it('emits wait_time and duration on first attempt and retries only when attemptNumber > 1', () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)

      recordJobExecution({
        queueName: 'orders',
        attemptNumber: 1,
        availableAtMs: 1_000,
        startedAtMs: 3_500,
        durationMs: 250,
        outcome: 'ok',
      })

      expect(metrics).toEqual([
        {
          kind: 'histogram',
          name: 'om.queue.wait_time',
          value: 2.5,
          labels: { 'queue.name': 'orders' },
          unit: 's',
        },
        {
          kind: 'histogram',
          name: 'om.queue.job.duration',
          value: 0.25,
          labels: { 'queue.name': 'orders', outcome: 'ok' },
          unit: 's',
        },
      ])

      metrics.length = 0
      recordJobExecution({
        queueName: 'orders',
        attemptNumber: 2,
        availableAtMs: 5_000,
        startedAtMs: 4_500, // negative clock skew clamps to 0
        durationMs: -10,
        outcome: 'failed',
      })

      expect(metrics).toEqual([
        {
          kind: 'histogram',
          name: 'om.queue.wait_time',
          value: 0,
          labels: { 'queue.name': 'orders' },
          unit: 's',
        },
        {
          kind: 'histogram',
          name: 'om.queue.job.duration',
          value: 0,
          labels: { 'queue.name': 'orders', outcome: 'failed' },
          unit: 's',
        },
        {
          kind: 'counter',
          name: 'om.queue.job.retries',
          value: 1,
          labels: { 'queue.name': 'orders' },
          unit: '{job}',
        },
      ])
    })

    it('skips wait_time when timestamps are missing or invalid while still recording duration and retries', () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)

      expect(parseTimestampMs(undefined)).toBeUndefined()
      expect(parseTimestampMs('not-a-date')).toBeUndefined()
      expect(parseTimestampMs('2026-01-01T00:00:00.000Z')).toBe(Date.parse('2026-01-01T00:00:00.000Z'))

      recordJobExecution({
        queueName: 'orders',
        attemptNumber: 2,
        availableAtMs: undefined,
        startedAtMs: 1_000,
        durationMs: 120,
        outcome: 'ok',
      })

      expect(metrics.map((m) => m.name)).toEqual(['om.queue.job.duration', 'om.queue.job.retries'])

      // Non-finite numbers are skipped safely.
      metrics.length = 0
      recordJobExecution({
        queueName: 'orders',
        attemptNumber: 2,
        availableAtMs: Number.NaN,
        startedAtMs: 1_000,
        durationMs: Number.POSITIVE_INFINITY,
        outcome: 'ok',
      })
      expect(metrics.map((m) => m.name)).toEqual(['om.queue.job.retries'])
    })

    it('is a no-op when telemetry is off or runtime lacks recordMetric, and never throws when the metric sink throws', () => {
      expect(() =>
        recordJobExecution({
          queueName: 'orders',
          attemptNumber: 2,
          availableAtMs: 1_000,
          startedAtMs: 2_000,
          durationMs: 50,
          outcome: 'ok',
        }),
      ).not.toThrow()

      // Older telemetry bootstrap without recordMetric.
      registerTelemetryRuntime({
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: <T>(_carrier: unknown, _name: string, fn: () => T) => fn(),
        recordHttpDuration: () => {},
        reportError: () => {},
        shutdown: async () => {},
      })
      expect(() =>
        recordJobExecution({
          queueName: 'orders',
          attemptNumber: 2,
          availableAtMs: 1_000,
          startedAtMs: 2_000,
          durationMs: 50,
          outcome: 'ok',
        }),
      ).not.toThrow()

      const { runtime } = runtimeStub()
      runtime.recordMetric = () => {
        throw 'sink string failure'
      }
      registerTelemetryRuntime(runtime)

      expect(() =>
        recordJobExecution({
          queueName: 'orders',
          attemptNumber: 2,
          availableAtMs: 1_000,
          startedAtMs: 2_000,
          durationMs: 50,
          outcome: 'failed',
        }),
      ).not.toThrow()
    })
  })

  describe('recordJobExhausted helper', () => {
    it('records om.queue.job.exhausted counter with unit {job} and queue.name label only', () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)

      recordJobExhausted('orders')

      expect(metrics).toEqual([
        {
          kind: 'counter',
          name: 'om.queue.job.exhausted',
          value: 1,
          labels: { 'queue.name': 'orders' },
          unit: '{job}',
        },
      ])
      expect(Object.keys(metrics[0].labels ?? {})).toEqual(['queue.name'])
    })

    it('is a no-op when telemetry is off or runtime lacks recordMetric, and warns without throwing or reporting when the sink throws', () => {
      expect(() => recordJobExhausted('orders')).not.toThrow()

      // Older telemetry bootstrap without recordMetric.
      registerTelemetryRuntime({
        canUseGlobalTracePropagation: () => false,
        captureTraceContext: () => ({}),
        continueTrace: <T>(_carrier: unknown, _name: string, fn: () => T) => fn(),
        recordHttpDuration: () => {},
        reportError: () => {},
        shutdown: async () => {},
      })
      expect(() => recordJobExhausted('orders')).not.toThrow()

      const { runtime } = runtimeStub()
      const reportErrorSpy = jest.fn()
      runtime.reportError = reportErrorSpy
      runtime.recordMetric = () => {
        throw new Error('metrics sink failed')
      }
      registerTelemetryRuntime(runtime)

      const emit = jest.fn()
      const dispose = registerLoggerExtension({ emit })
      try {
        expect(() => recordJobExhausted('orders')).not.toThrow()
        expect(reportErrorSpy).not.toHaveBeenCalled()
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            level: 'warn',
            message: 'Failed to record queue exhausted metric to telemetry',
          }),
        )

        emit.mockClear()
        runtime.recordMetric = () => {
          throw 'non-error sink failure'
        }
        expect(() => recordJobExhausted('orders')).not.toThrow()
        expect(reportErrorSpy).not.toHaveBeenCalled()
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            level: 'warn',
            message: 'Failed to record queue exhausted metric to telemetry',
          }),
        )
      } finally {
        dispose()
      }
    })
  })

  describe('local strategy', () => {
    const origCwd = process.cwd()
    let tmp: string

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-metrics-local-'))
      process.chdir(tmp)
    })

    afterEach(() => {
      process.chdir(origCwd)
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    })

    it('records wait_time and duration with outcome=ok on success and no retries', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('local-ok', 'local')
      await queue.enqueue({ value: 1 })

      const queuePath = path.join('.mercato', 'queue', 'local-ok', 'queue.json')
      const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')) as Array<Record<string, unknown>>
      jobs[0].createdAt = new Date(Date.now() - 2_000).toISOString()
      fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

      const result = await queue.process(async () => {}, { limit: 10 })
      expect(result).toMatchObject({ processed: 1, failed: 0 })

      const waitMetric = metrics.find((m) => m.name === 'om.queue.wait_time')
      const durationMetric = metrics.find((m) => m.name === 'om.queue.job.duration')
      const retryMetric = metrics.find((m) => m.name === 'om.queue.job.retries')

      expect(waitMetric).toMatchObject({
        kind: 'histogram',
        unit: 's',
        labels: { 'queue.name': 'local-ok' },
      })
      expect(Object.keys(waitMetric?.labels ?? {})).toEqual(['queue.name'])
      expect(waitMetric?.value).toBeGreaterThanOrEqual(1.8)
      expect(waitMetric?.value).toBeLessThan(10)

      expect(durationMetric).toMatchObject({
        kind: 'histogram',
        unit: 's',
        labels: { 'queue.name': 'local-ok', outcome: 'ok' },
      })
      expect(Object.keys(durationMetric?.labels ?? {}).sort()).toEqual(['outcome', 'queue.name'])
      expect(durationMetric?.value).toBeGreaterThanOrEqual(0)
      expect(retryMetric).toBeUndefined()

      await queue.close()
    })

    it('records duration with outcome=failed on failure and retries +1 on attempt 2', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('local-retry', 'local')
      await queue.enqueue({ value: 1 })

      await queue.process(() => { throw new Error('transient error') }, { limit: 10 })

      expect(metrics.find((m) => m.name === 'om.queue.job.duration')).toMatchObject({
        kind: 'histogram',
        unit: 's',
        labels: { 'queue.name': 'local-retry', outcome: 'failed' },
      })
      expect(metrics.find((m) => m.name === 'om.queue.job.retries')).toBeUndefined()

      // Simulate retry becoming available 1.5s ago (while createdAt was 60s ago).
      metrics.length = 0
      const queuePath = path.join('.mercato', 'queue', 'local-retry', 'queue.json')
      const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')) as Array<Record<string, unknown>>
      jobs[0].createdAt = new Date(Date.now() - 60_000).toISOString()
      jobs[0].availableAt = new Date(Date.now() - 1_500).toISOString()
      fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

      await queue.process(async () => {}, { limit: 10 })

      const waitMetric = metrics.find((m) => m.name === 'om.queue.wait_time')
      expect(waitMetric?.value).toBeGreaterThanOrEqual(1.3)
      expect(waitMetric?.value).toBeLessThan(20)
      expect(metrics.find((m) => m.name === 'om.queue.job.duration')).toMatchObject({
        labels: { 'queue.name': 'local-retry', outcome: 'ok' },
      })
      expect(metrics.find((m) => m.name === 'om.queue.job.retries')).toEqual({
        kind: 'counter',
        name: 'om.queue.job.retries',
        value: 1,
        labels: { 'queue.name': 'local-retry' },
        unit: '{job}',
      })

      await queue.close()
    })

    it('measures delayed job wait_time from availableAt instead of enqueue createdAt', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('local-delayed', 'local')
      await queue.enqueue({ value: 1 }, { delayMs: 5_000 })

      const queuePath = path.join('.mercato', 'queue', 'local-delayed', 'queue.json')
      const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')) as Array<Record<string, unknown>>
      jobs[0].createdAt = new Date(Date.now() - 30_000).toISOString()
      jobs[0].availableAt = new Date(Date.now() - 500).toISOString()
      fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

      await queue.process(async () => {}, { limit: 10 })

      const waitMetric = metrics.find((m) => m.name === 'om.queue.wait_time')
      expect(waitMetric?.value).toBeGreaterThanOrEqual(0.3)
      expect(waitMetric?.value).toBeLessThan(20)

      await queue.close()
    })

    it('does not record execution metrics when a sealed job cannot be opened', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('local-sealed', 'local')
      await queue.enqueue({ value: 1 })

      const queuePath = path.join('.mercato', 'queue', 'local-sealed', 'queue.json')
      const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')) as Array<Record<string, unknown>>
      delete jobs[0].payload
      jobs[0].sealedPayload = {
        v: 1,
        alg: 'aes-256-gcm',
        iv: 'AAAAAAAAAAAAAAAA',
        tag: 'AAAAAAAAAAAAAAAAAAAAAA==',
        ct: 'AAAA',
      }
      fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

      await queue.process(async () => {}, { limit: 10 })
      expect(metrics).toEqual([])

      await queue.close()
    })

    it('leaves handler results unchanged when telemetry is off', async () => {
      const queue = createQueue<{ value: number }>('local-off', 'local')
      await queue.enqueue({ value: 42 })

      const seen: number[] = []
      const result = await queue.process(async (job) => {
        seen.push(job.payload.value)
      }, { limit: 10 })

      expect(seen).toEqual([42])
      expect(result).toMatchObject({ processed: 1, failed: 0 })

      await queue.close()
    })
  })

  describe('BullMQ strategy (non-telemetry trace branch)', () => {
    function buildBullJob(overrides: Partial<MockBullJob<QueuedJob<{ value: number }>>> = {}): MockBullJob<QueuedJob<{ value: number }>> {
      const createdAtMs = 1_700_000_000_000
      return {
        id: 'bull-1',
        data: {
          id: 'bull-1',
          payload: { value: 1 },
          createdAt: new Date(createdAtMs).toISOString(),
        },
        attemptsMade: 0,
        timestamp: createdAtMs,
        delay: 0,
        processedOn: createdAtMs + 2_500,
        moveToDelayed: jest.fn(async () => {}),
        ...overrides,
      }
    }

    it('records wait_time and duration{outcome=ok} on success and no retries', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('bull-ok', 'async')
      await queue.process(async () => {})

      const processor = capturedProcessors[0]
      await processor(buildBullJob())

      const waitMetric = metrics.find((m) => m.name === 'om.queue.wait_time')
      const durationMetric = metrics.find((m) => m.name === 'om.queue.job.duration')
      expect(waitMetric).toEqual({
        kind: 'histogram',
        name: 'om.queue.wait_time',
        value: 2.5,
        labels: { 'queue.name': 'bull-ok' },
        unit: 's',
      })
      expect(durationMetric).toMatchObject({
        kind: 'histogram',
        name: 'om.queue.job.duration',
        labels: { 'queue.name': 'bull-ok', outcome: 'ok' },
        unit: 's',
      })
      expect(durationMetric?.value).toBeGreaterThanOrEqual(0)
      expect(metrics.find((m) => m.name === 'om.queue.job.retries')).toBeUndefined()

      await queue.close()
    })

    it('records duration{outcome=failed} on error and retries +1 on attempt 2', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('bull-fail', 'async')
      const failure = new Error('handler exploded')
      await queue.process(async () => {
        throw failure
      })

      const processor = capturedProcessors[0]
      await expect(processor(buildBullJob({ attemptsMade: 1 }))).rejects.toBe(failure)

      expect(metrics.find((m) => m.name === 'om.queue.wait_time')).toBeUndefined()
      expect(metrics.find((m) => m.name === 'om.queue.job.duration')).toMatchObject({
        kind: 'histogram',
        unit: 's',
        labels: { 'queue.name': 'bull-fail', outcome: 'failed' },
      })
      expect(metrics.find((m) => m.name === 'om.queue.job.retries')).toEqual({
        kind: 'counter',
        name: 'om.queue.job.retries',
        value: 1,
        labels: { 'queue.name': 'bull-fail' },
        unit: '{job}',
      })

      await queue.close()
    })

    it('measures delayed job wait_time from timestamp + opts.delay when BullMQ zeroes job.delay on promotion', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('bull-delayed', 'async')
      await queue.process(async () => {})

      const createdAtMs = 1_700_000_000_000
      const processor = capturedProcessors[0]
      // Real BullMQ post-promotion shape: promoteDelayedJobs.lua resets job.delay to 0
      // while job.opts.delay preserves the configured delay.
      await processor(buildBullJob({
        timestamp: createdAtMs,
        delay: 0,
        opts: { delay: 10_000 },
        processedOn: createdAtMs + 11_250,
      }))

      expect(metrics.find((m) => m.name === 'om.queue.wait_time')).toEqual({
        kind: 'histogram',
        name: 'om.queue.wait_time',
        value: 1.25,
        labels: { 'queue.name': 'bull-delayed' },
        unit: 's',
      })

      // Also falls back to jobData.createdAt / Date.now() when BullMQ timestamps are absent.
      metrics.length = 0
      await processor(buildBullJob({
        timestamp: undefined,
        delay: undefined,
        opts: undefined,
        processedOn: undefined,
        data: {
          id: 'bull-fallback',
          payload: { value: 2 },
          createdAt: new Date(Date.now() - 1_500).toISOString(),
        },
      }))
      const fallbackWait = metrics.find((m) => m.name === 'om.queue.wait_time')
      expect(fallbackWait?.value).toBeGreaterThanOrEqual(1.3)
      expect(fallbackWait?.value).toBeLessThan(20)

      await queue.close()
    })

    it('does not record execution metrics on sealed payload deferral', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('bull-sealed', 'async')
      await queue.process(async () => {})

      const processor = capturedProcessors[0]
      const job = buildBullJob({
        data: {
          id: 'bull-sealed-1',
          createdAt: new Date(1_700_000_000_000).toISOString(),
          sealedPayload: {
            v: 1,
            alg: 'aes-256-gcm',
            iv: 'AAAAAAAAAAAAAAAA',
            tag: 'AAAAAAAAAAAAAAAAAAAAAA==',
            ct: 'AAAA',
          },
        } as unknown as QueuedJob<{ value: number }>,
      })

      await expect(processor(job, 'tok-1')).rejects.toBeInstanceOf(MockDelayedError)
      expect(metrics).toEqual([])

      await queue.close()
    })

    it('does not throw when telemetry is off', async () => {
      const queue = createQueue<{ value: number }>('bull-off', 'async')
      const seen: number[] = []
      await queue.process(async (job) => {
        seen.push(job.payload.value)
      })

      await expect(capturedProcessors[0](buildBullJob())).resolves.toBeUndefined()
      expect(seen).toEqual([1])

      await queue.close()
    })
  })

  describe('external driver-runtime', () => {
    const queueName = 'example-todos-bulk-complete'
    const packageName = '@partner/metrics-queue'
    const hostKey = Symbol.for('@open-mercato/queue/driver-runtime/v1')
    const originalEnv = process.env

    let runtimeModule: typeof import('../driver-runtime')

    function buildDriverFixture(capabilityOverrides: Partial<QueueDriverCapabilities> = {}) {
      const capabilities: QueueDriverCapabilities = {
        maxPayloadBytes: 4096,
        maxDelayMs: 60_000,
        leaseRenewal: false,
        abandonment: false,
        deadLetter: 'best-effort',
        statusMetrics: ['ready'],
        ...capabilityOverrides,
      }
      const dispatch: { options?: QueueDriverConsumerOptions } = {}
      const published: Array<{ encoded: string; delayMs: number }> = []
      const publish = jest.fn<QueueDriverRuntime['publish']>(async (_route, encoded, options) => {
        published.push({ encoded, delayMs: options.delayMs })
      })
      const stopped = Promise.withResolvers<void>()
      const close = jest.fn(async () => stopped.resolve())
      const startConsumer = jest.fn<QueueDriverRuntime['startConsumer']>(async (_route, options) => {
        dispatch.options = options
        return { close, stopped: stopped.promise }
      })
      const definition: QueueDriverDefinition = {
        contractVersion: QUEUE_DRIVER_CONTRACT_VERSION,
        edition: 'oss',
        packageVersion: '1.0.0',
        prepareRoute: ({ settings }) => ({
          sourceIdentity: (settings as { source: string }).source,
          deadLetterIdentity: `${(settings as { source: string }).source}-dlq`,
          settings,
          capabilities,
        }),
        createDriver: () => ({ publish, startConsumer, close }),
      }
      const registration: QueueProviderRegistration = {
        packageMetadata: {
          name: packageName,
          version: '1.0.0',
          openMercato: {
            queueDriver: { contractVersion: QUEUE_DRIVER_CONTRACT_VERSION, edition: 'oss' },
          },
        },
        load: async () => definition,
      }
      return { registration, dispatch, published, close }
    }

    beforeEach(async () => {
      jest.resetModules()
      Reflect.deleteProperty(globalThis, hostKey)
      process.env = {
        ...originalEnv,
        QUEUE_STRATEGY: `npm:${packageName}`,
        QUEUE_ROUTES: JSON.stringify({ baseline: 'local', queues: { [queueName]: { source: 'work' } } }),
      }
      runtimeModule = await import('../driver-runtime')
    })

    afterEach(async () => {
      await runtimeModule.closeQueueProviders().catch(() => undefined)
      Reflect.deleteProperty(globalThis, hostKey)
      process.env = originalEnv
    })

    it('records wait_time and duration{outcome=ok} on ack, and stamps availableAt on zero-delay enqueue', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const driver = buildDriverFixture()
      await runtimeModule.initializeQueueProviders([driver.registration])

      const producer = runtimeModule.createExternalQueueProducer<{ id: number }>(queueName)
      await producer.enqueue({ id: 1 })
      expect(driver.published).toHaveLength(1)
      const publishedEnvelope = JSON.parse(driver.published[0].encoded) as QueueDriverEnvelope<{ id: number }>
      expect(publishedEnvelope.availableAt).toBe(publishedEnvelope.createdAt)

      const backdated = new Date(Date.now() - 2_000).toISOString()
      publishedEnvelope.createdAt = backdated
      publishedEnvelope.availableAt = backdated

      const consumer = await runtimeModule.startExternalQueueWorker<{ id: number }>(
        queueName,
        async () => {},
        { concurrency: 2 },
      )
      expect(consumer).not.toBeNull()

      const disposition = await driver.dispatch.options!.deliver(JSON.stringify(publishedEnvelope), 1)
      expect(disposition).toBe('ack')

      const waitMetric = metrics.find((m) => m.name === 'om.queue.wait_time')
      const durationMetric = metrics.find((m) => m.name === 'om.queue.job.duration')
      expect(waitMetric).toMatchObject({
        kind: 'histogram',
        unit: 's',
        labels: { 'queue.name': queueName },
      })
      expect(waitMetric?.value).toBeGreaterThanOrEqual(1.8)
      expect(waitMetric?.value).toBeLessThan(10)
      expect(durationMetric).toMatchObject({
        kind: 'histogram',
        unit: 's',
        labels: { 'queue.name': queueName, outcome: 'ok' },
      })
      expect(metrics.find((m) => m.name === 'om.queue.job.retries')).toBeUndefined()
    })

    it('records duration{outcome=failed} on throw and retries +1 on attempt 2', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const driver = buildDriverFixture()
      await runtimeModule.initializeQueueProviders([driver.registration])

      await runtimeModule.startExternalQueueWorker<{ id: number }>(
        queueName,
        async () => {
          throw new Error('external handler failed')
        },
        { concurrency: 2 },
      )

      const envelope: QueueDriverEnvelope<{ id: number }> = {
        version: QUEUE_DRIVER_CONTRACT_VERSION,
        queueName,
        id: 'ext-fail-1',
        createdAt: new Date(Date.now() - 1_000).toISOString(),
        payload: { id: 2 },
      }
      const disposition = await driver.dispatch.options!.deliver(JSON.stringify(envelope), 2)
      expect(disposition).toBe('retry')

      expect(metrics.find((m) => m.name === 'om.queue.wait_time')).toBeUndefined()
      expect(metrics.find((m) => m.name === 'om.queue.job.duration')).toMatchObject({
        kind: 'histogram',
        unit: 's',
        labels: { 'queue.name': queueName, outcome: 'failed' },
      })
      expect(metrics.find((m) => m.name === 'om.queue.job.retries')).toEqual({
        kind: 'counter',
        name: 'om.queue.job.retries',
        value: 1,
        labels: { 'queue.name': queueName },
        unit: '{job}',
      })
    })

    it('uses the broker delay granularity for the readiness timestamp and measures wait from it', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const driver = buildDriverFixture({ delayGranularityMs: 1000 })
      await runtimeModule.initializeQueueProviders([driver.registration])

      const producer = runtimeModule.createExternalQueueProducer<{ id: number }>(queueName)
      await producer.enqueue({ id: 3 }, { delayMs: 15_001 })

      const envelope = JSON.parse(driver.published[0].encoded) as QueueDriverEnvelope<{ id: number }>
      expect(typeof envelope.availableAt).toBe('string')
      expect(Date.parse(envelope.availableAt!) - Date.parse(envelope.createdAt)).toBe(16_000)
      expect(driver.published[0].delayMs).toBe(15_001)

      const createdAtMs = Date.now() - 30_000
      envelope.createdAt = new Date(createdAtMs).toISOString()
      envelope.availableAt = new Date(createdAtMs + 29_000).toISOString()

      let receivedJob: Record<string, unknown> | undefined
      await runtimeModule.startExternalQueueWorker<{ id: number }>(
        queueName,
        async (job) => {
          receivedJob = job as unknown as Record<string, unknown>
        },
        { concurrency: 2 },
      )

      const disposition = await driver.dispatch.options!.deliver(JSON.stringify(envelope), 1)
      expect(disposition).toBe('ack')
      expect(receivedJob).toBeDefined()
      expect('availableAt' in (receivedJob ?? {})).toBe(false)

      const waitMetric = metrics.find((m) => m.name === 'om.queue.wait_time')
      expect(waitMetric?.value).toBeGreaterThanOrEqual(0.9)
      expect(waitMetric?.value).toBeLessThan(20)
    })

    it('preserves the advertised byte budget and accepts older envelopes with invalid timing metadata', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const driver = buildDriverFixture()
      await runtimeModule.initializeQueueProviders([driver.registration])
      const producer = runtimeModule.createExternalQueueProducer<string>(queueName)
      const jobId = 'limit-job'
      await producer.enqueue('', { jobId })
      const baselineEnvelope = JSON.parse(driver.published[0].encoded) as QueueDriverEnvelope<string>
      const timingBytes = Buffer.byteLength(`,"availableAt":${JSON.stringify(baselineEnvelope.availableAt)}`)
      const baselineBytes = Buffer.byteLength(driver.published[0].encoded) - timingBytes
      const payload = 'a'.repeat(4096 - baselineBytes)

      await producer.enqueue(payload, { jobId, delayMs: 1000 })
      const encoded = driver.published[1].encoded
      expect(Buffer.byteLength(encoded)).toBe(4096)
      expect(JSON.parse(encoded)).not.toHaveProperty('availableAt')

      const handler = jest.fn(async (_job: QueuedJob<string>) => {})
      await runtimeModule.startExternalQueueWorker<string>(queueName, handler, { concurrency: 1 })
      await expect(driver.dispatch.options!.deliver(encoded, 1)).resolves.toBe('ack')
      expect(handler.mock.calls[0][0].payload).toBe(payload)
      expect(metrics.find((metric) => metric.name === 'om.queue.wait_time')).toBeUndefined()

      const legacy = JSON.parse(driver.published[0].encoded)
      legacy.availableAt = { unrelated: true }
      legacy.createdAt = new Date(Date.now() - 2000).toISOString()
      metrics.length = 0
      await expect(driver.dispatch.options!.deliver(JSON.stringify(legacy), 1)).resolves.toBe('ack')
      expect(handler).toHaveBeenCalledTimes(2)
      expect(metrics.find((metric) => metric.name === 'om.queue.wait_time')).toBeUndefined()
    })

    it('records no execution metrics for quarantine, concurrency-refused, or post-close deliveries', async () => {
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const driver = buildDriverFixture()
      await runtimeModule.initializeQueueProviders([driver.registration])

      const gate = Promise.withResolvers<void>()
      const consumer = await runtimeModule.startExternalQueueWorker<{ id: number }>(
        queueName,
        async () => {
          await gate.promise
        },
        { concurrency: 1 },
      )

      // 1. Quarantine: malformed JSON and invalid attempt.
      await expect(driver.dispatch.options!.deliver('not-json', 1)).resolves.toBe('quarantine')
      const validEnvelope = JSON.stringify({
        version: QUEUE_DRIVER_CONTRACT_VERSION,
        queueName,
        id: 'ext-valid-1',
        createdAt: new Date().toISOString(),
        payload: { id: 4 },
      } satisfies QueueDriverEnvelope<{ id: number }>)
      await expect(driver.dispatch.options!.deliver(validEnvelope, 0)).resolves.toBe('quarantine')
      expect(metrics).toEqual([])

      // 2. Refusal: occupy the single concurrency slot, then deliver a second job.
      const inFlight = driver.dispatch.options!.deliver(validEnvelope, 1)
      await expect(driver.dispatch.options!.deliver(validEnvelope, 1)).resolves.toBe('retry')
      expect(metrics).toEqual([])

      // Complete the in-flight job, then close consumer and verify post-close refusal records no metrics.
      gate.resolve()
      await expect(inFlight).resolves.toBe('ack')
      expect(metrics.filter((m) => m.name === 'om.queue.job.duration')).toHaveLength(1)

      metrics.length = 0
      await consumer!.close({ signal: AbortSignal.timeout(1000) })
      await expect(driver.dispatch.options!.deliver(validEnvelope, 1)).resolves.toBe('retry')
      expect(metrics).toEqual([])
    })

    it('does not throw when telemetry is off', async () => {
      const driver = buildDriverFixture()
      await runtimeModule.initializeQueueProviders([driver.registration])

      const seen: number[] = []
      await runtimeModule.startExternalQueueWorker<{ id: number }>(
        queueName,
        async (job) => {
          seen.push(job.payload.id)
        },
        { concurrency: 1 },
      )

      const envelope = JSON.stringify({
        version: QUEUE_DRIVER_CONTRACT_VERSION,
        queueName,
        id: 'ext-off-1',
        createdAt: new Date().toISOString(),
        payload: { id: 99 },
      } satisfies QueueDriverEnvelope<{ id: number }>)
      await expect(driver.dispatch.options!.deliver(envelope, 1)).resolves.toBe('ack')
      expect(seen).toEqual([99])
    })

    it('forwards metadata._tenant to jobObserver without leaking tenantId into OTel queue metrics', async () => {
      const { runtime, metrics } = runtimeStub()
      const jobEvents: TelemetryJobEvent[] = []
      registerTelemetryRuntime(runtime)
      registerTelemetryJobObserver((event) => jobEvents.push(event))

      const driver = buildDriverFixture()
      await runtimeModule.initializeQueueProviders([driver.registration])
      const tenantId = '11111111-1111-4111-8111-111111111111'

      await runtimeModule.startExternalQueueWorker<{ id: number }>(
        queueName,
        async () => {},
        { concurrency: 1 },
      )

      const envelope = JSON.stringify({
        version: QUEUE_DRIVER_CONTRACT_VERSION,
        queueName,
        id: 'ext-tenant-1',
        createdAt: new Date().toISOString(),
        payload: { id: 7 },
        metadata: { _tenant: tenantId },
      } satisfies QueueDriverEnvelope<{ id: number }>)
      await expect(driver.dispatch.options!.deliver(envelope, 1)).resolves.toBe('ack')

      expect(jobEvents).toEqual([
        expect.objectContaining({
          queueName,
          attemptNumber: 1,
          outcome: 'ok',
          tenantId,
        }),
      ])
      expect(metrics.length).toBeGreaterThan(0)
      for (const point of metrics) {
        expect(JSON.stringify(point.labels ?? {})).not.toContain(tenantId)
        expect(point.labels).not.toHaveProperty('tenantId')
        expect(point.labels).not.toHaveProperty('tenant_id')
      }
    })
  })

  describe('APM metricObserver & jobObserver seams', () => {
    it('delivers queue metrics to metricObserver in APM-only mode and tenantId exclusively to jobObserver', () => {
      const observedMetrics: TelemetryMetricPoint[] = []
      const observedJobs: TelemetryJobEvent[] = []
      const tenantId = '22222222-2222-4222-8222-222222222222'

      registerTelemetryMetricObserver((point) => observedMetrics.push(point))
      registerTelemetryJobObserver((event) => observedJobs.push(event))

      recordJobExecution({
        queueName: 'orders',
        attemptNumber: 2,
        availableAtMs: 1_000,
        startedAtMs: 1_500,
        durationMs: 125,
        outcome: 'failed',
        tenantId,
      })

      expect(observedMetrics).toEqual([
        { kind: 'histogram', name: 'om.queue.wait_time', value: 0.5, labels: { 'queue.name': 'orders' }, unit: 's' },
        { kind: 'histogram', name: 'om.queue.job.duration', value: 0.125, labels: { 'queue.name': 'orders', outcome: 'failed' }, unit: 's' },
        { kind: 'counter', name: 'om.queue.job.retries', value: 1, labels: { 'queue.name': 'orders' }, unit: '{job}' },
      ])
      expect(observedJobs).toEqual([{
        queueName: 'orders',
        attemptNumber: 2,
        durationMs: 125,
        outcome: 'failed',
        tenantId,
      }])
    })

    it('delivers TelemetryJobEvent when only jobObserver is registered and isolates throwing jobObserver', () => {
      const observedJobs: TelemetryJobEvent[] = []
      const tenantId = '33333333-3333-4333-8333-333333333333'
      registerTelemetryJobObserver((event) => observedJobs.push(event))

      recordJobExecution({
        queueName: 'events',
        attemptNumber: 1,
        durationMs: 40,
        outcome: 'ok',
        tenantId,
      })

      expect(observedJobs).toEqual([{
        queueName: 'events',
        attemptNumber: 1,
        durationMs: 40,
        outcome: 'ok',
        tenantId,
      }])

      // Throwing jobObserver never breaks execution or OTel metric delivery
      const { runtime, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      registerTelemetryJobObserver(() => {
        throw new Error('job observer boom')
      })

      expect(() => recordJobExecution({
        queueName: 'events',
        attemptNumber: 1,
        durationMs: 20,
        outcome: 'ok',
        tenantId,
      })).not.toThrow()
      expect(metrics).toHaveLength(1)
      expect(metrics[0]?.labels).toEqual({ 'queue.name': 'events', outcome: 'ok' })
    })

    it('forwards metadata._tenant from local strategy (ok and failed) and BullMQ strategy to jobObserver without leaking into OTel', async () => {
      const { runtime, metrics } = runtimeStub()
      const jobEvents: TelemetryJobEvent[] = []
      registerTelemetryRuntime(runtime)
      registerTelemetryJobObserver((event) => jobEvents.push(event))
      const tenantId = '44444444-4444-4444-8444-444444444444'

      // Local strategy — ok + failed
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-queue-job-obs-'))
      try {
        const localQueue = createQueue<{ tenantId: string; fail?: boolean }>('local-tenant-obs', 'local', { baseDir: tmpDir })
        await localQueue.enqueue({ tenantId })
        await localQueue.enqueue({ tenantId, fail: true })
        await localQueue.process(async (job) => {
          if (job.payload.fail) throw new Error('local fail')
        }, { limit: 2 })
        await localQueue.close()
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }

      // BullMQ strategy — ok
      const bullQueue = createQueue<{ tenantId: string }>('bull-tenant-obs', 'async')
      await bullQueue.process(async () => {})
      const processor = capturedProcessors[capturedProcessors.length - 1]
      await processor({
        id: 'bull-1',
        data: {
          id: 'bull-1',
          payload: { tenantId },
          createdAt: new Date().toISOString(),
          metadata: { _tenant: tenantId },
        } satisfies QueuedJob<{ tenantId: string }>,
        attemptsMade: 0,
        timestamp: Date.now() - 50,
        processedOn: Date.now(),
        moveToDelayed: jest.fn(async () => {}),
      })
      await bullQueue.close()

      expect(jobEvents).toEqual([
        expect.objectContaining({ queueName: 'local-tenant-obs', outcome: 'ok', tenantId }),
        expect.objectContaining({ queueName: 'local-tenant-obs', outcome: 'failed', tenantId }),
        expect.objectContaining({ queueName: 'bull-tenant-obs', outcome: 'ok', tenantId }),
      ])
      expect(metrics.length).toBeGreaterThan(0)
      for (const point of metrics) {
        expect(JSON.stringify(point.labels ?? {})).not.toContain(tenantId)
        expect(point.labels).not.toHaveProperty('tenantId')
      }
    })
  })
})
