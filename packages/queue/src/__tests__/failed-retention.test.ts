import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_FAILED_JOB_RETENTION_HOURS,
  FAILED_JOB_RETENTION_COUNT,
  FAILED_JOB_SWEEP_INTERVAL_MS,
  QUEUE_FAILED_JOB_RETENTION_HOURS_ENV,
  buildRemoveOnFailOption,
  isOwnedLocalQuarantineFileName,
  resolveFailedJobRetentionHours,
} from '@open-mercato/queue-provider-kit/failed-retention'
import { createQueue } from '../factory'
import { pruneFailedQueue, pruneFailedQueues } from '../prune-failed'
import { QueueDriverError } from '../driver'
import { getRedisUrlOrThrow } from '@open-mercato/shared/lib/redis/connection'
import type { QueuedJob } from '../types'

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrlOrThrow: jest.fn(),
  parseRedisUrl: jest.requireActual('@open-mercato/shared/lib/redis/connection').parseRedisUrl,
  REDIS_WIRE_PROTOCOL: jest.requireActual('@open-mercato/shared/lib/redis/connection').REDIS_WIRE_PROTOCOL,
}))

type MockFailedJob = {
  id: string
  data: QueuedJob<{ runId: string }>
  failedReason?: string
  finishedOn?: number
  state?: string
  remove: jest.Mock<Promise<void>, []>
  updateData: jest.Mock<Promise<void>, [QueuedJob<{ runId: string }>]>
  getState: jest.Mock<Promise<string>, []>
}

const mockQueueAdd = jest.fn(async () => ({ id: 'bull-job-id' }))
const mockQueueGetJobs = jest.fn(async (): Promise<MockFailedJob[]> => [])
const mockQueueClose = jest.fn(async () => {})
const mockQueueScan = jest.fn(async (): Promise<[string, string[]]> => ['0', []])

jest.mock('bullmq', () => {
  class MockQueue {
    constructor(_name: string, _opts: unknown) {}
    add = mockQueueAdd
    close = mockQueueClose
    obliterate = jest.fn(async () => {})
    getJobCounts = jest.fn(async () => ({ waiting: 0, active: 0, completed: 0, failed: 0 }))
    getJobs = mockQueueGetJobs
    client = Promise.resolve({
      llen: jest.fn(async () => 0),
      zcard: jest.fn(async () => 0),
      scan: mockQueueScan,
    })
  }

  class MockWorker {
    constructor(_name: string, _processor: unknown, _opts: unknown) {}
    on = jest.fn()
    close = jest.fn(async () => {})
  }

  return { Queue: MockQueue, Worker: MockWorker, DelayedError: class DelayedError extends Error {} }
})

function makeFailedJob(params: {
  id: string
  finishedOn?: number
  failedReason?: string
  metadata?: Record<string, unknown>
  state?: string
}): MockFailedJob {
  const job: MockFailedJob = {
    id: params.id,
    data: {
      id: params.id,
      payload: { runId: params.id },
      createdAt: new Date(0).toISOString(),
      ...(params.metadata ? { metadata: params.metadata } : {}),
    },
    failedReason: params.failedReason ?? 'handler exploded',
    finishedOn: params.finishedOn,
    state: params.state ?? 'failed',
    remove: jest.fn(async () => {}),
    updateData: jest.fn(async (next: QueuedJob<{ runId: string }>) => {
      job.data = next
    }),
    getState: jest.fn(async () => job.state ?? 'failed'),
  }
  return job
}

async function flushAsync(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve()
  }
}

describe('Failed queue job retention policy helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  it('defaults to 168h, supports positive hours and 0 count-only mode, and logs invalid values once without raw value', () => {
    const warn = jest.fn()
    expect(resolveFailedJobRetentionHours({ env: {}, logger: { warn } })).toBe(DEFAULT_FAILED_JOB_RETENTION_HOURS)
    expect(resolveFailedJobRetentionHours({ env: { [QUEUE_FAILED_JOB_RETENTION_HOURS_ENV]: '   ' }, logger: { warn } })).toBe(168)
    expect(resolveFailedJobRetentionHours({ env: { [QUEUE_FAILED_JOB_RETENTION_HOURS_ENV]: '24' }, logger: { warn } })).toBe(24)
    expect(resolveFailedJobRetentionHours({ env: { [QUEUE_FAILED_JOB_RETENTION_HOURS_ENV]: '0' }, logger: { warn } })).toBeNull()
    expect(warn).not.toHaveBeenCalled()

    expect(
      resolveFailedJobRetentionHours({
        env: { [QUEUE_FAILED_JOB_RETENTION_HOURS_ENV]: 'secret-bad-value' },
        logger: { warn },
      }),
    ).toBe(168)
    expect(
      resolveFailedJobRetentionHours({
        env: { [QUEUE_FAILED_JOB_RETENTION_HOURS_ENV]: '-5' },
        logger: { warn },
      }),
    ).toBe(168)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls[0])).toContain(QUEUE_FAILED_JOB_RETENTION_HOURS_ENV)
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain('secret-bad-value')

    expect(buildRemoveOnFailOption(168)).toEqual({ age: 168 * 3600, count: FAILED_JOB_RETENTION_COUNT })
    expect(buildRemoveOnFailOption(24)).toEqual({ age: 24 * 3600, count: FAILED_JOB_RETENTION_COUNT })
    expect(buildRemoveOnFailOption(null)).toBe(FAILED_JOB_RETENTION_COUNT)
  })

  it('matches only owned local quarantine backup filenames', () => {
    expect(isOwnedLocalQuarantineFileName('queue.corrupted.1700000000000.550e8400-e29b-41d4-a716-446655440000.json')).toBe(true)
    expect(isOwnedLocalQuarantineFileName('queue.corrupted.12345.json')).toBe(true)

    expect(isOwnedLocalQuarantineFileName('queue.json')).toBe(false)
    expect(isOwnedLocalQuarantineFileName('state.json')).toBe(false)
    expect(isOwnedLocalQuarantineFileName('active.json')).toBe(false)
    expect(isOwnedLocalQuarantineFileName('queue.corrupted.json')).toBe(false)
    expect(isOwnedLocalQuarantineFileName('queue.corrupted..json')).toBe(false)
    expect(isOwnedLocalQuarantineFileName('queue.corrupted.123.json.tmp')).toBe(false)
    expect(isOwnedLocalQuarantineFileName('other.corrupted.123.json')).toBe(false)
    expect(isOwnedLocalQuarantineFileName('../queue.corrupted.123.json')).toBe(false)
    expect(isOwnedLocalQuarantineFileName('sub/queue.corrupted.123.json')).toBe(false)
  })
})

describe('Async strategy failed-job retention (unit)', () => {
  const getRedisUrlOrThrowMock = getRedisUrlOrThrow as jest.MockedFunction<typeof getRedisUrlOrThrow>
  const originalHours = process.env.QUEUE_FAILED_JOB_RETENTION_HOURS

  beforeEach(() => {
    jest.clearAllMocks()
    resetRetentionWindowWarnings()
    delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    getRedisUrlOrThrowMock.mockReturnValue('redis://localhost:6379/0')
    mockQueueGetJobs.mockResolvedValue([])
    mockQueueScan.mockResolvedValue(['0', []])
  })

  afterEach(() => {
    if (originalHours === undefined) delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    else process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = originalHours
  })

  it('applies age+count removeOnFail by default, custom hours when configured, and count-only 1000 when 0', async () => {
    const queue = createQueue<{ value: number }>('retention-opts', 'async')

    await queue.enqueue({ value: 1 })
    expect(mockQueueAdd).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({ removeOnFail: { age: 168 * 3600, count: 1000 } }),
    )

    process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = '12'
    await queue.enqueue({ value: 2 })
    expect(mockQueueAdd).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({ removeOnFail: { age: 12 * 3600, count: 1000 } }),
    )

    process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = '0'
    await queue.enqueue({ value: 3 })
    expect(mockQueueAdd).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({ removeOnFail: 1000 }),
    )

    await queue.close()
  })

  it('prunes old failed jobs while preserving young, missing-finishedOn, retried, and unacknowledged abandoned jobs', async () => {
    const now = new Date('2026-12-15T00:00:00.000Z')
    const oldTs = now.getTime() - 200 * 3_600_000
    const youngTs = now.getTime() - 10 * 3_600_000

    const oldNormal = makeFailedJob({ id: 'old-normal', finishedOn: oldTs })
    const youngNormal = makeFailedJob({ id: 'young-normal', finishedOn: youngTs })
    const missingFinishedOn = makeFailedJob({ id: 'missing-ts', finishedOn: undefined })
    const unackedStalled = makeFailedJob({
      id: 'unacked-stalled',
      finishedOn: oldTs,
      failedReason: 'job stalled more than allowable limit',
    })
    const unackedStarted = makeFailedJob({
      id: 'unacked-started',
      finishedOn: oldTs,
      failedReason: 'job started more than allowable limit',
    })
    const ackedAbandoned = makeFailedJob({
      id: 'acked-abandoned',
      finishedOn: oldTs,
      failedReason: 'job stalled more than allowable limit',
      metadata: { abandonReportedAt: '2026-12-01T00:00:00.000Z' },
    })
    const concurrentlyRetried = makeFailedJob({
      id: 'retried-concurrently',
      finishedOn: oldTs,
      state: 'waiting',
    })

    mockQueueGetJobs.mockResolvedValue([
      oldNormal,
      youngNormal,
      missingFinishedOn,
      unackedStalled,
      unackedStarted,
      ackedAbandoned,
      concurrentlyRetried,
    ])

    const queue = createQueue('prune-unit', 'async')
    const dryRunResult = await queue.pruneFailed!({ now, dryRun: true })
    expect(dryRunResult).toMatchObject({
      queue: 'prune-unit',
      strategy: 'async',
      retentionHours: 168,
      dryRun: true,
      scanned: 7,
      eligible: 3, // oldNormal, ackedAbandoned, concurrentlyRetried (state check runs on actual delete)
      removed: 0,
      skippedUnacknowledgedAbandoned: 2,
      truncated: false,
    })
    expect(oldNormal.remove).not.toHaveBeenCalled()
    expect(ackedAbandoned.remove).not.toHaveBeenCalled()

    const result = await queue.pruneFailed!({ now })
    expect(result).toMatchObject({
      queue: 'prune-unit',
      strategy: 'async',
      retentionHours: 168,
      dryRun: false,
      scanned: 7,
      eligible: 2,
      removed: 2,
      skippedUnacknowledgedAbandoned: 2,
      truncated: false,
    })

    expect(oldNormal.remove).toHaveBeenCalledTimes(1)
    expect(ackedAbandoned.remove).toHaveBeenCalledTimes(1)
    expect(youngNormal.remove).not.toHaveBeenCalled()
    expect(missingFinishedOn.remove).not.toHaveBeenCalled()
    expect(unackedStalled.remove).not.toHaveBeenCalled()
    expect(unackedStarted.remove).not.toHaveBeenCalled()
    expect(concurrentlyRetried.remove).not.toHaveBeenCalled()

    await queue.close()
  })

  it('acts as a no-op when QUEUE_FAILED_JOB_RETENTION_HOURS=0', async () => {
    process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = '0'
    const oldNormal = makeFailedJob({ id: 'old-normal', finishedOn: 1 })
    mockQueueGetJobs.mockResolvedValue([oldNormal])

    const queue = createQueue('zero-mode', 'async')
    const result = await queue.pruneFailed!()
    expect(result).toMatchObject({
      retentionHours: null,
      cutoff: null,
      scanned: 0,
      eligible: 0,
      removed: 0,
      skippedUnacknowledgedAbandoned: 0,
      truncated: false,
    })
    expect(mockQueueGetJobs).not.toHaveBeenCalled()
    expect(oldNormal.remove).not.toHaveBeenCalled()
    await queue.close()
  })

  it('runs a bounded startup sweep and hourly periodic sweeps when a worker starts', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-12-15T00:00:00.000Z'))
    try {
      const oldStartup = makeFailedJob({
        id: 'old-startup',
        finishedOn: Date.now() - 200 * 3_600_000,
      })
      const oldHourly = makeFailedJob({
        id: 'old-hourly',
        finishedOn: Date.now() - 200 * 3_600_000,
      })
      mockQueueGetJobs
        .mockResolvedValueOnce([oldStartup])
        .mockResolvedValueOnce([oldHourly])

      const queue = createQueue('worker-sweep', 'async')
      await queue.process(async () => {})
      await flushAsync()

      expect(oldStartup.remove).toHaveBeenCalledTimes(1)
      expect(oldHourly.remove).not.toHaveBeenCalled()

      jest.advanceTimersByTime(FAILED_JOB_SWEEP_INTERVAL_MS)
      await flushAsync()

      expect(oldHourly.remove).toHaveBeenCalledTimes(1)
      await queue.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it('respects maxScan bound during a large sweep', async () => {
    const now = new Date('2026-12-15T00:00:00.000Z')
    const oldTs = now.getTime() - 200 * 3_600_000
    const jobs = Array.from({ length: 5 }, (_, index) => makeFailedJob({ id: `old-${index}`, finishedOn: oldTs }))
    mockQueueGetJobs.mockResolvedValue(jobs)

    const queue = createQueue('bounded-sweep', 'async')
    const result = await queue.pruneFailed!({ now, maxScan: 2 })
    expect(result.scanned).toBe(2)
    expect(result.removed).toBe(2)
    expect(result.truncated).toBe(true)
    await queue.close()
  })
})

describe('Local strategy quarantine retention (unit)', () => {
  const originalHours = process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
  let tmpDir: string

  beforeEach(() => {
    resetRetentionWindowWarnings()
    delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-local-retention-'))
  })

  afterEach(() => {
    if (originalHours === undefined) delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    else process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = originalHours
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function setAgeHours(filePath: string, now: Date, ageHours: number): void {
    const ts = new Date(now.getTime() - ageHours * 3_600_000)
    fs.utimesSync(filePath, ts, ts)
  }

  it('removes only expired owned quarantine files while preserving queue files, young backups, unrelated files, dirs, and symlinks', async () => {
    const now = new Date('2026-12-15T00:00:00.000Z')
    const queueDir = path.join(tmpDir, 'orders')
    fs.mkdirSync(queueDir, { recursive: true })

    const oldQuarantine = path.join(queueDir, 'queue.corrupted.1700000000000.11111111-1111-4111-8111-111111111111.json')
    const youngQuarantine = path.join(queueDir, 'queue.corrupted.1700000000001.22222222-2222-4222-8222-222222222222.json')
    const queueJson = path.join(queueDir, 'queue.json')
    const stateJson = path.join(queueDir, 'state.json')
    const activeJson = path.join(queueDir, 'active.json')
    const tmpFile = path.join(queueDir, 'queue.corrupted.123.json.tmp')
    const unrelated = path.join(queueDir, 'custom-backup.json')
    const dirSpoof = path.join(queueDir, 'queue.corrupted.dir.json')
    const externalTarget = path.join(tmpDir, 'outside-secret.json')
    const symlinkSpoof = path.join(queueDir, 'queue.corrupted.symlink.json')

    fs.writeFileSync(oldQuarantine, '{"broken":1}', 'utf8')
    fs.writeFileSync(youngQuarantine, '{"broken":2}', 'utf8')
    fs.writeFileSync(queueJson, '[{"id":"pending-1","payload":{"x":1},"createdAt":"2026-01-01T00:00:00.000Z"}]', 'utf8')
    fs.writeFileSync(stateJson, '{"completedCount":5}', 'utf8')
    fs.writeFileSync(activeJson, '{"jobIds":["pending-1"],"since":1,"pid":1,"host":"h"}', 'utf8')
    fs.writeFileSync(tmpFile, 'partial', 'utf8')
    fs.writeFileSync(unrelated, '{"keep":true}', 'utf8')
    fs.mkdirSync(dirSpoof)
    fs.writeFileSync(externalTarget, '{"outside":true}', 'utf8')
    fs.symlinkSync(externalTarget, symlinkSpoof)

    setAgeHours(oldQuarantine, now, 200)
    setAgeHours(youngQuarantine, now, 24)
    setAgeHours(queueJson, now, 500)
    setAgeHours(stateJson, now, 500)
    setAgeHours(activeJson, now, 500)
    setAgeHours(tmpFile, now, 500)
    setAgeHours(unrelated, now, 500)
    setAgeHours(externalTarget, now, 500)

    const queue = createQueue('orders', 'local', { baseDir: tmpDir })

    const dryRun = await queue.pruneFailed!({ now, dryRun: true })
    expect(dryRun).toMatchObject({
      queue: 'orders',
      strategy: 'local',
      retentionHours: 168,
      dryRun: true,
      scanned: 2,
      eligible: 1,
      removed: 0,
    })
    expect(fs.existsSync(oldQuarantine)).toBe(true)

    const actual = await queue.pruneFailed!({ now })
    expect(actual).toMatchObject({
      queue: 'orders',
      strategy: 'local',
      retentionHours: 168,
      dryRun: false,
      scanned: 2,
      eligible: 1,
      removed: 1,
    })

    expect(fs.existsSync(oldQuarantine)).toBe(false)
    expect(fs.existsSync(youngQuarantine)).toBe(true)
    expect(fs.existsSync(queueJson)).toBe(true)
    expect(fs.existsSync(stateJson)).toBe(true)
    expect(fs.existsSync(activeJson)).toBe(true)
    expect(fs.existsSync(tmpFile)).toBe(true)
    expect(fs.existsSync(unrelated)).toBe(true)
    expect(fs.existsSync(dirSpoof)).toBe(true)
    expect(fs.lstatSync(symlinkSpoof).isSymbolicLink()).toBe(true)
    expect(fs.existsSync(externalTarget)).toBe(true)

    await queue.close()
  })

  it('respects 0 count-only mode and never creates missing queue directories', async () => {
    const now = new Date('2026-12-15T00:00:00.000Z')
    const queueDir = path.join(tmpDir, 'zero-local')
    fs.mkdirSync(queueDir, { recursive: true })
    const oldQuarantine = path.join(queueDir, 'queue.corrupted.999.json')
    fs.writeFileSync(oldQuarantine, '{bad', 'utf8')
    setAgeHours(oldQuarantine, now, 500)

    process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = '0'
    const zeroQueue = createQueue('zero-local', 'local', { baseDir: tmpDir })
    const zeroResult = await zeroQueue.pruneFailed!({ now })
    expect(zeroResult).toMatchObject({ retentionHours: null, removed: 0, scanned: 0 })
    expect(fs.existsSync(oldQuarantine)).toBe(true)
    await zeroQueue.close()

    delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    const ghostQueue = createQueue('never-used-queue', 'local', { baseDir: tmpDir })
    const ghostResult = await ghostQueue.pruneFailed!({ now })
    expect(ghostResult).toMatchObject({ scanned: 0, eligible: 0, removed: 0 })
    expect(fs.existsSync(path.join(tmpDir, 'never-used-queue'))).toBe(false)
    await ghostQueue.close()
  })

  it('sweeps expired quarantine files on startup and every hour while preserving queued work', async () => {
    const queueDir = path.join(tmpDir, 'worker-local')
    fs.mkdirSync(queueDir, { recursive: true })

    const oldAtStartup = path.join(queueDir, 'queue.corrupted.1000.startup.json')
    fs.writeFileSync(oldAtStartup, '{corrupt', 'utf8')
    const oldDate = new Date(Date.now() - 200 * 3_600_000)
    fs.utimesSync(oldAtStartup, oldDate, oldDate)

    const queue = createQueue<{ id: string }>('worker-local', 'local', { baseDir: tmpDir })
    const handled: string[] = []
    await queue.enqueue({ id: 'live-job' })

    const setIntervalSpy = jest.spyOn(global, 'setInterval')
    try {
      await queue.process(async (job) => {
        handled.push(job.payload.id)
      })

      expect(handled).toEqual(['live-job'])
      expect(fs.existsSync(oldAtStartup)).toBe(false)

      const hourlyCall = setIntervalSpy.mock.calls.find(([, delay]) => delay === FAILED_JOB_SWEEP_INTERVAL_MS)
      expect(hourlyCall).toBeDefined()

      const oldForHourly = path.join(queueDir, 'queue.corrupted.2000.hourly.json')
      fs.writeFileSync(oldForHourly, '{corrupt-later', 'utf8')
      fs.utimesSync(oldForHourly, oldDate, oldDate)

      const hourlyCallback = hourlyCall![0] as () => void
      hourlyCallback()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(fs.existsSync(oldForHourly)).toBe(false)
    } finally {
      setIntervalSpy.mockRestore()
      await queue.close()
    }
  })

  it('prunes retired local queues via pruneFailedQueues --all without starting any handlers', async () => {
    const now = new Date('2026-12-15T00:00:00.000Z')
    const retiredDir = path.join(tmpDir, 'retired-legacy-queue')
    fs.mkdirSync(retiredDir, { recursive: true })
    const oldFile = path.join(retiredDir, 'queue.corrupted.1234.old.json')
    fs.writeFileSync(oldFile, '{broken', 'utf8')
    setAgeHours(oldFile, now, 300)

    const report = await pruneFailedQueues({
      all: true,
      strategy: 'local',
      baseDir: tmpDir,
      knownQueueNames: ['active-known-queue'],
      now,
    })

    expect(report.totalRemoved).toBe(1)
    expect(report.queues.map((item) => item.queue)).toEqual(['active-known-queue', 'retired-legacy-queue'])
    expect(fs.existsSync(oldFile)).toBe(false)
  })
})

describe('Unsupported external provider compatibility', () => {
  const originalStrategy = process.env.QUEUE_STRATEGY
  const originalRoutes = process.env.QUEUE_ROUTES
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-ext-retention-'))
    process.env.QUEUE_STRATEGY = 'npm:@example/partner-queue'
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: {
        events: { topic: 'events' },
      },
    })
  })

  afterEach(() => {
    if (originalStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = originalStrategy
    if (originalRoutes === undefined) delete process.env.QUEUE_ROUTES
    else process.env.QUEUE_ROUTES = originalRoutes
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('throws QueueDriverError(unsupported_operation) for an explicit external queue and skips it cleanly during --all', async () => {
    await expect(pruneFailedQueue('events')).rejects.toThrow(QueueDriverError)
    await expect(pruneFailedQueue('events')).rejects.toMatchObject({ code: 'unsupported_operation' })

    const localQueueDir = path.join(tmpDir, 'baseline-local')
    fs.mkdirSync(localQueueDir, { recursive: true })
    const oldFile = path.join(localQueueDir, 'queue.corrupted.123.json')
    fs.writeFileSync(oldFile, '{bad', 'utf8')
    const past = new Date(Date.now() - 300 * 3_600_000)
    fs.utimesSync(oldFile, past, past)

    const report = await pruneFailedQueues({
      all: true,
      baseDir: tmpDir,
      knownQueueNames: ['events', 'baseline-local'],
    })

    expect(report.skippedQueues).toBe(1)
    expect(report.totalRemoved).toBe(1)
    expect(report.queues).toEqual(
      expect.arrayContaining([
        { queue: 'events', skipped: true, reason: 'external_provider_unsupported' },
        expect.objectContaining({ queue: 'baseline-local', skipped: false, removed: 1 }),
      ]),
    )
    expect(fs.existsSync(oldFile)).toBe(false)
  })
})
