// An OTLP backend must be active for the async strategy to delegate tracing to
// bullmq-otel. Set before any module reads the (memoized) telemetry env, and
// restored afterwards — process.env is shared across test files in the same
// jest worker, and a leaked 'otlp' backend breaks sibling telemetry tests.
const originalTelemetryBackend = process.env.TELEMETRY_BACKEND
process.env.TELEMETRY_BACKEND = 'otlp'

afterAll(() => {
  if (originalTelemetryBackend === undefined) delete process.env.TELEMETRY_BACKEND
  else process.env.TELEMETRY_BACKEND = originalTelemetryBackend
})

import { createQueue } from '../factory'
import { getRedisUrlOrThrow } from '@open-mercato/shared/lib/redis/connection'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '@open-mercato/shared/lib/telemetry/runtime'

const queueCtor = jest.fn()
const workerCtor = jest.fn()
const queueAdd = jest.fn(async () => ({ id: 'bull-job-id' }))

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrlOrThrow: jest.fn(),
  parseRedisUrl: jest.requireActual('@open-mercato/shared/lib/redis/connection').parseRedisUrl,
}))

jest.mock('bullmq', () => {
  class MockQueue<T> {
    constructor(name: string, opts: unknown) {
      queueCtor(name, opts)
    }
    add = queueAdd as unknown as (name: string, data: T, opts?: unknown) => Promise<{ id?: string }>
    close = jest.fn(async () => {})
    obliterate = jest.fn(async () => {})
    getJobCounts = jest.fn(async () => ({ waiting: 0, active: 0, completed: 0, failed: 0 }))
  }
  class MockWorker<T> {
    constructor(
      name: string,
      _processor: (job: { id?: string; data: T; attemptsMade: number }) => Promise<void>,
      opts: unknown,
    ) {
      workerCtor(name, _processor, opts)
    }
    on = jest.fn()
    close = jest.fn(async () => {})
  }
  return { Queue: MockQueue, Worker: MockWorker }
})

class MockBullMQOtel {
  constructor(public readonly options: unknown) {}
}
jest.mock('bullmq-otel', () => ({ BullMQOtel: MockBullMQOtel }))

describe('Queue - async strategy telemetry wiring', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(getRedisUrlOrThrow as jest.MockedFunction<typeof getRedisUrlOrThrow>).mockReturnValue(
      'rediss://default:secret@example.com:6380/1',
    )
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => true,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError: () => {},
      shutdown: async () => {},
    })
  })

  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('wires bullmq-otel into BOTH the queue and worker when they resolve concurrently', async () => {
    const queue = createQueue<{ value: number }>('trace-queue', 'async', { concurrency: 3 })

    // Resolve enqueue (Queue) and process (Worker) concurrently: both hit the
    // shared telemetry resolution at once. The memoized in-flight promise must
    // hand both the SAME bullmq-otel instance — never one with, one without.
    await Promise.all([queue.enqueue({ value: 1 }), queue.process(async () => {})])

    const queueOpts = queueCtor.mock.calls[0]?.[1] as { telemetry?: unknown }
    const workerOpts = workerCtor.mock.calls[0]?.[2] as { telemetry?: unknown }
    expect(queueOpts.telemetry).toBeInstanceOf(MockBullMQOtel)
    expect(workerOpts.telemetry).toBeInstanceOf(MockBullMQOtel)
    expect(queueOpts.telemetry).toBe(workerOpts.telemetry)
    expect((queueOpts.telemetry as MockBullMQOtel).options).toEqual({ tracerName: 'open-mercato' })
  })

  it('omits the metadata._trace carrier when bullmq-otel owns propagation', async () => {
    const queue = createQueue<{ value: number }>('trace-queue', 'async')

    await queue.enqueue({ value: 42 })

    const jobData = queueAdd.mock.calls[0]?.[1] as Record<string, unknown>
    expect(jobData).not.toHaveProperty('metadata')
  })

  it('attributes the job to its tenant even when bullmq-otel owns propagation, and propagates it to chained jobs', async () => {
    const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const queue = createQueue<Record<string, unknown>>('tenant-queue', 'async')

    await queue.enqueue({ tenantId })
    const jobData = queueAdd.mock.calls[0]?.[1] as { metadata?: Record<string, unknown> }
    expect(jobData.metadata).toEqual({ _tenant: tenantId })

    await queue.process(async () => {
      await queue.enqueue({ step: 'follow-up' })
    })
    const processor = workerCtor.mock.calls[0]?.[1] as (job: unknown) => Promise<void>
    await processor({ id: 'bull-job-id', data: jobData, attemptsMade: 0, opts: {}, timestamp: Date.now() })

    const childData = queueAdd.mock.calls[1]?.[1] as { metadata?: Record<string, unknown> }
    expect(childData.metadata).toEqual({ _tenant: tenantId })
  })

  it('uses the dedicated carrier when global propagation is not explicitly trusted', async () => {
    resetTelemetryRuntime()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({ traceparent: 'secure-carrier' }),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => {},
      reportError: () => {},
      shutdown: async () => {},
    })
    const queue = createQueue<{ value: number; tenantId: string }>('secure-trace-queue', 'async')

    await queue.enqueue({ value: 7, tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, { jobType: 'import' })

    const queueOpts = queueCtor.mock.calls[0]?.[1] as { telemetry?: unknown }
    const jobData = queueAdd.mock.calls[0]?.[1] as {
      metadata?: { _trace?: { traceparent?: string } }
    }
    expect(queueOpts.telemetry).toBeUndefined()
    expect(jobData.metadata).toEqual({
      _trace: { traceparent: 'secure-carrier' },
      _tenant: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      jobType: 'import',
    })
  })

  it('records wait_time, job.duration and retries even when bullmq-otel handles tracing', async () => {
    const metrics: TelemetryMetricPoint[] = []
    const continueTrace = jest.fn((_carrier, _name, fn: () => unknown) => fn())
    resetTelemetryRuntime()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => true,
      captureTraceContext: () => ({}),
      continueTrace: continueTrace as unknown as <T>(
        carrier: Record<string, string> | undefined,
        name: string,
        fn: () => T,
      ) => T,
      recordMetric: (point) => {
        metrics.push(point)
      },
      recordHttpDuration: () => {},
      reportError: () => {},
      shutdown: async () => {},
    })

    const queue = createQueue<{ value: number }>('otel-metrics-queue', 'async')
    let shouldFail = false
    await queue.process(async () => {
      if (shouldFail) throw new Error('otel branch boom')
    })

    const workerOpts = workerCtor.mock.calls[0]?.[2] as { telemetry?: unknown }
    expect(workerOpts.telemetry).toBeInstanceOf(MockBullMQOtel)

    const processor = workerCtor.mock.calls[0]?.[1] as (job: {
      id?: string
      data: { id: string; payload: { value: number }; createdAt: string }
      attemptsMade: number
      timestamp?: number
      delay?: number
      opts?: { delay?: number }
      processedOn?: number
    }) => Promise<void>

    const baseTs = 1_700_000_000_000
    await processor({
      id: 'otel-job-1',
      data: { id: 'otel-job-1', payload: { value: 1 }, createdAt: new Date(baseTs).toISOString() },
      attemptsMade: 0,
      timestamp: baseTs,
      delay: 0,
      opts: { delay: 4_000 },
      processedOn: baseTs + 5_500,
    })

    expect(continueTrace).not.toHaveBeenCalled()
    expect(metrics.find((m) => m.name === 'om.queue.wait_time')).toEqual({
      kind: 'histogram',
      name: 'om.queue.wait_time',
      value: 1.5,
      labels: { 'queue.name': 'otel-metrics-queue' },
      unit: 's',
    })
    expect(metrics.find((m) => m.name === 'om.queue.job.duration')).toMatchObject({
      kind: 'histogram',
      name: 'om.queue.job.duration',
      labels: { 'queue.name': 'otel-metrics-queue', outcome: 'ok' },
      unit: 's',
    })
    expect(metrics.find((m) => m.name === 'om.queue.job.retries')).toBeUndefined()

    metrics.length = 0
    shouldFail = true
    await expect(
      processor({
        id: 'otel-job-1',
        data: { id: 'otel-job-1', payload: { value: 1 }, createdAt: new Date(baseTs).toISOString() },
        attemptsMade: 1,
        timestamp: baseTs,
        delay: 0,
        processedOn: baseTs + 2_000,
      }),
    ).rejects.toThrow('otel branch boom')

    expect(metrics.find((m) => m.name === 'om.queue.wait_time')).toBeUndefined()

    expect(metrics.find((m) => m.name === 'om.queue.job.duration')).toMatchObject({
      kind: 'histogram',
      name: 'om.queue.job.duration',
      labels: { 'queue.name': 'otel-metrics-queue', outcome: 'failed' },
      unit: 's',
    })
    expect(metrics.find((m) => m.name === 'om.queue.job.retries')).toEqual({
      kind: 'counter',
      name: 'om.queue.job.retries',
      value: 1,
      labels: { 'queue.name': 'otel-metrics-queue' },
      unit: '{job}',
    })

    await queue.close()
  })
})
