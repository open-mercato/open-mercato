import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createQueue } from '../factory'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'
import type { QueuedJob } from '../types'

type Reported = {
  code?: string
  attributes?: Record<string, string | number | boolean | undefined>
  message: string
}

type WorkerListener = (...args: unknown[]) => void

const capturedListeners = new Map<string, WorkerListener[]>()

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
      _processor: (job: { id?: string; data: T; attemptsMade: number }) => Promise<void>,
      _opts: unknown,
    ) {}

    on = (event: string, listener: WorkerListener) => {
      const existing = capturedListeners.get(event) ?? []
      existing.push(listener)
      capturedListeners.set(event, existing)
    }

    close = jest.fn(async () => {})
  }

  return { Queue: MockQueue, Worker: MockWorker }
})

function runtimeStub() {
  const reported: Reported[] = []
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
    reportError: (
      error: unknown,
      context?: { code?: string; attributes?: Record<string, string | number | boolean | undefined> },
    ) => {
      reported.push({
        code: context?.code,
        attributes: context?.attributes,
        message: error instanceof Error ? error.message : String(error),
      })
    },
    shutdown: async () => {},
  } as unknown as TelemetryRuntime
  return { runtime, reported, metrics }
}

/** What BullMQ hands its `failed` listener: `attemptsMade` already counts the attempt that just failed. */
function failedJob(overrides: { attemptsMade: number; opts?: { attempts?: number } }) {
  return {
    id: 'job-1',
    data: { id: 'job-1', payload: { runId: 'run-1' }, createdAt: new Date(0).toISOString() } satisfies QueuedJob<{ runId: string }>,
    ...overrides,
  }
}

function emit(event: string, ...args: unknown[]): void {
  for (const listener of capturedListeners.get(event) ?? []) listener(...args)
}

describe('queue job failures are reported, not only logged', () => {
  afterEach(() => {
    resetTelemetryRuntime()
    capturedListeners.clear()
  })

  describe('local strategy', () => {
    const origCwd = process.cwd()
    let tmp: string

    beforeEach(() => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-report-'))
      process.chdir(tmp)
    })

    afterEach(() => {
      process.chdir(origCwd)
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    })

    it('reports a failed job with the queue and attempt', async () => {
      const { runtime, reported, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('data-sync', 'local')
      await queue.enqueue({ value: 1 })

      await queue.process(() => { throw new Error('import batch blew up') }, { limit: 10 })

      expect(reported).toEqual([
        expect.objectContaining({
          code: 'queue.job_failed',
          message: 'import batch blew up',
          attributes: expect.objectContaining({ queue: 'data-sync', attemptNumber: 1 }),
        }),
      ])
      expect(metrics.filter((entry) => entry.name === 'om.queue.job.exhausted')).toEqual([])

      await queue.close()
    })

    it('reports the final attempt as exhausted, exactly once', async () => {
      const { runtime, reported, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('data-sync', 'local')
      await queue.enqueue({ value: 1 })

      const queuePath = path.join('.mercato', 'queue', 'data-sync', 'queue.json')
      const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')) as Array<Record<string, unknown>>
      jobs[0].attemptCount = 2
      jobs[0].availableAt = undefined
      fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

      await queue.process(() => { throw new Error('permanent') }, { limit: 10 })

      // One report, not two: a dead-lettered job would otherwise count twice in
      // `om.errors` and raise two issues in a Sentry-shaped backend.
      expect(reported).toEqual([
        expect.objectContaining({
          code: 'queue.job_exhausted',
          message: 'permanent',
          attributes: expect.objectContaining({ queue: 'data-sync', attemptNumber: 3 }),
        }),
      ])
      const exhaustedMetrics = metrics.filter((entry) => entry.name === 'om.queue.job.exhausted')
      expect(exhaustedMetrics).toEqual([
        {
          kind: 'counter',
          name: 'om.queue.job.exhausted',
          value: 1,
          labels: { 'queue.name': 'data-sync' },
          unit: '{job}',
        },
      ])
      expect(Object.keys(exhaustedMetrics[0].labels ?? {})).toEqual(['queue.name'])

      await queue.close()
    })

    it('is a no-op with telemetry off (including final exhausted attempt)', async () => {
      const queue = createQueue<{ value: number }>('data-sync', 'local')
      await queue.enqueue({ value: 1 })

      const first = await queue.process(() => { throw new Error('boom') }, { limit: 10 })
      expect(first?.failed).toBe(1)

      const queuePath = path.join('.mercato', 'queue', 'data-sync', 'queue.json')
      const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')) as Array<Record<string, unknown>>
      jobs[0].attemptCount = 2
      jobs[0].availableAt = undefined
      fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

      const finalResult = await queue.process(() => { throw new Error('final boom') }, { limit: 10 })
      expect(finalResult?.failed).toBe(1)
      expect(JSON.parse(fs.readFileSync(queuePath, 'utf8'))).toEqual([])

      await queue.close()
    })

    it('keeps dropping exhausted jobs and reporting errors when metric recording throws', async () => {
      const { runtime, reported } = runtimeStub()
      runtime.recordMetric = () => {
        throw new Error('metrics backend down')
      }
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('data-sync', 'local')
      await queue.enqueue({ value: 1 })

      const queuePath = path.join('.mercato', 'queue', 'data-sync', 'queue.json')
      const jobs = JSON.parse(fs.readFileSync(queuePath, 'utf8')) as Array<Record<string, unknown>>
      jobs[0].attemptCount = 2
      jobs[0].availableAt = undefined
      fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

      const result = await queue.process(() => { throw new Error('permanent') }, { limit: 10 })

      expect(result?.failed).toBe(1)
      expect(JSON.parse(fs.readFileSync(queuePath, 'utf8'))).toEqual([])
      expect(reported).toEqual([
        expect.objectContaining({
          code: 'queue.job_exhausted',
          message: 'permanent',
          attributes: expect.objectContaining({ queue: 'data-sync', attemptNumber: 3 }),
        }),
      ])

      await queue.close()
    })

    it('reports a malformed active lease before failing open', async () => {
      const { runtime, reported } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ value: number }>('data-sync', 'local')
      await queue.enqueue({ value: 1 }, { coalesce: { key: 'record:1' } })
      fs.writeFileSync(path.join('.mercato', 'queue', 'data-sync', 'active.json'), 'not json', 'utf8')

      await queue.enqueue({ value: 2 }, { coalesce: { key: 'record:1' } })

      expect(reported).toEqual([
        expect.objectContaining({
          code: 'queue.active_lease_parse_failed',
          message: expect.stringContaining('Unexpected token'),
          attributes: expect.objectContaining({ queue: 'data-sync' }),
        }),
      ])

      await queue.close()
    })
  })

  describe('async strategy', () => {
    it('reports a job the queue failed, alongside the log line', async () => {
      const { runtime, reported, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      emit('failed', failedJob({ attemptsMade: 1 }), new Error('handler rethrew after marking the run failed'))

      expect(reported).toEqual([
        expect.objectContaining({
          code: 'queue.job_failed',
          message: 'handler rethrew after marking the run failed',
          attributes: expect.objectContaining({ queue: 'data-sync', jobId: 'job-1', attemptNumber: 1 }),
        }),
      ])
      expect(metrics.filter((entry) => entry.name === 'om.queue.job.exhausted')).toEqual([])

      await queue.close()
    })

    // The dead-letter signal is what an operator pages on, so the two strategies
    // must agree on it: an alert written against one has to hold for the other.
    it('reports the final attempt as exhausted, exactly once', async () => {
      const { runtime, reported, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      emit('failed', failedJob({ attemptsMade: 3 }), new Error('permanent'))

      expect(reported).toEqual([
        expect.objectContaining({
          code: 'queue.job_exhausted',
          message: 'permanent',
          attributes: expect.objectContaining({ queue: 'data-sync', jobId: 'job-1', attemptNumber: 3 }),
        }),
      ])
      expect(metrics).toEqual([
        {
          kind: 'counter',
          name: 'om.queue.job.exhausted',
          value: 1,
          labels: { 'queue.name': 'data-sync' },
          unit: '{job}',
        },
      ])
      expect(Object.keys(metrics[0].labels ?? {})).toEqual(['queue.name'])

      await queue.close()
    })

    it('honours a per-job attempts override rather than the strategy default', async () => {
      const { runtime, reported, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      emit('failed', failedJob({ attemptsMade: 1, opts: { attempts: 1 } }), new Error('no retries wanted'))

      expect(reported.map((entry) => entry.code)).toEqual(['queue.job_exhausted'])
      expect(metrics).toEqual([
        {
          kind: 'counter',
          name: 'om.queue.job.exhausted',
          value: 1,
          labels: { 'queue.name': 'data-sync' },
          unit: '{job}',
        },
      ])

      reported.length = 0
      metrics.length = 0
      emit('failed', failedJob({ attemptsMade: 2, opts: { attempts: 4 } }), new Error('still has retries'))
      expect(reported.map((entry) => entry.code)).toEqual(['queue.job_failed'])
      expect(metrics).toEqual([])

      await queue.close()
    })

    it('is a no-op on exhausted failed events when telemetry is disabled', async () => {
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      expect(() => emit('failed', failedJob({ attemptsMade: 3 }), new Error('permanent'))).not.toThrow()

      await queue.close()
    })

    it('does not throw on exhausted failed events when metric recording throws', async () => {
      const { runtime, reported } = runtimeStub()
      runtime.recordMetric = () => {
        throw new Error('metrics backend down')
      }
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      expect(() => emit('failed', failedJob({ attemptsMade: 3 }), new Error('permanent'))).not.toThrow()
      expect(reported.map((entry) => entry.code)).toEqual(['queue.job_exhausted'])

      await queue.close()
    })

    it('reports a worker-level error', async () => {
      const { runtime, reported } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      emit('error', new Error('redis connection lost'))

      expect(reported).toEqual([
        expect.objectContaining({ code: 'queue.worker_error', message: 'redis connection lost' }),
      ])

      await queue.close()
    })

    it('reports a stalled job to telemetry metrics and error reporting', async () => {
      const { runtime, reported, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      emit('stalled', 'job-42')

      expect(metrics).toEqual([
        {
          kind: 'counter',
          name: 'om.queue.job.stalled',
          value: 1,
          labels: { 'queue.name': 'data-sync' },
          unit: '{job}',
        },
      ])
      expect(Object.keys(metrics[0].labels ?? {})).toEqual(['queue.name'])
      expect(reported).toEqual([
        {
          code: 'queue.job_stalled_warning',
          message: 'Job stalled and will be redelivered',
          attributes: { queue: 'data-sync', jobId: 'job-42' },
        },
      ])

      await queue.close()
    })

    it('omits jobId attribute when a stalled event has a non-string jobId', async () => {
      const { runtime, reported, metrics } = runtimeStub()
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      emit('stalled', undefined)

      expect(metrics).toEqual([
        {
          kind: 'counter',
          name: 'om.queue.job.stalled',
          value: 1,
          labels: { 'queue.name': 'data-sync' },
          unit: '{job}',
        },
      ])
      expect(reported).toEqual([
        {
          code: 'queue.job_stalled_warning',
          message: 'Job stalled and will be redelivered',
          attributes: { queue: 'data-sync' },
        },
      ])

      await queue.close()
    })

    it('does not throw on stalled event when telemetry is disabled', async () => {
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      expect(() => emit('stalled', 'job-42')).not.toThrow()

      await queue.close()
    })

    it('does not throw on stalled event when telemetry reporting throws', async () => {
      const { runtime } = runtimeStub()
      runtime.recordMetric = () => {
        throw new Error('metrics backend down')
      }
      runtime.reportError = () => {
        throw new Error('error backend down')
      }
      registerTelemetryRuntime(runtime)
      const queue = createQueue<{ runId: string }>('data-sync', 'async')
      await queue.process(async () => {})

      expect(() => emit('stalled', 'job-42')).not.toThrow()

      await queue.close()
    })
  })
})
