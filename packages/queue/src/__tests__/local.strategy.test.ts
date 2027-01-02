import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { createLogger } from '@open-mercato/shared/lib/logger'
import { createQueue } from '../factory'
import type { QueuedJob } from '../types'
import { QueueIntrospectionUnavailableError } from '../introspection'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const queueLoggerError = createLogger('queue').error as jest.Mock
const execute = promisify(execFile)

function runQueueSubprocess(baseDir: string, action: string, args: string[] = []) {
  return execute(process.execPath, ['--import', 'tsx', '--conditions=@open-mercato/source', '--input-type=module', '--eval', `
    import { createLocalQueue } from '@open-mercato/queue-provider-local'
    const [baseDir, ...args] = process.argv.slice(1)
    const queue = createLocalQueue('test-queue', { baseDir })
    ${action}
  `, baseDir, ...args], { cwd: __dirname, timeout: 3000 })
}

function readJson(p: string) { return JSON.parse(fs.readFileSync(p, 'utf8')) }

async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`[internal] Timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

function createWatcherStub(): fs.FSWatcher {
  const watcher = {
    close: jest.fn(),
    on: jest.fn(),
  }
  watcher.on.mockReturnValue(watcher)
  return watcher as unknown as fs.FSWatcher
}

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!await condition()) {
    if (Date.now() > deadline) throw new Error('[internal] Timed out waiting for the expected filesystem state')
    await new Promise((resolve) => { setTimeout(resolve, 5) })
  }
}

describe('Queue - local strategy', () => {
  const origCwd = process.cwd()
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-'))
    process.chdir(tmp)
  })

  afterEach(() => {
    process.chdir(origCwd)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  test('enqueue adds job to queue file', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'test-queue', 'queue.json')

    const jobId = await queue.enqueue({ value: 42 })

    expect(typeof jobId).toBe('string')
    expect(jobId.length).toBeGreaterThan(0)

    const jobs = readJson(queuePath)
    expect(jobs.length).toBe(1)
    expect(jobs[0].payload).toEqual({ value: 42 })
    expect(jobs[0].id).toBe(jobId)

    await queue.close()
  })

  test('process executes handler for each job', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const processed: QueuedJob<{ value: number }>[] = []

    await queue.enqueue({ value: 1 })
    await queue.enqueue({ value: 2 })
    await queue.enqueue({ value: 3 })

    // Use limit to trigger batch mode (without limit, enters continuous polling mode)
    const result = await queue.process((job) => {
      processed.push(job)
    }, { limit: 10 })

    expect(result).toBeDefined()
    expect(result!.processed).toBe(3)
    expect(result!.failed).toBe(0)
    expect(processed.length).toBe(3)
    expect(processed.map(j => j.payload.value)).toEqual([1, 2, 3])

    await queue.close()
  })

  test('process with limit only processes specified number of jobs', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const processed: number[] = []

    await queue.enqueue({ value: 1 })
    await queue.enqueue({ value: 2 })
    await queue.enqueue({ value: 3 })

    const result = await queue.process(
      (job) => { processed.push(job.payload.value) },
      { limit: 2 }
    )

    expect(result!.processed).toBe(2)
    expect(processed).toEqual([1, 2])

    // Process remaining (use limit to stay in batch mode)
    const result2 = await queue.process(
      (job) => { processed.push(job.payload.value) },
      { limit: 10 }
    )

    expect(result2!.processed).toBe(1)
    expect(processed).toEqual([1, 2, 3])

    await queue.close()
  })

  test('clear removes all jobs from queue', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'test-queue', 'queue.json')

    await queue.enqueue({ value: 1 })
    await queue.enqueue({ value: 2 })

    const before = readJson(queuePath)
    expect(before.length).toBe(2)

    const result = await queue.clear()
    expect(result.removed).toBe(2)

    const after = readJson(queuePath)
    expect(after.length).toBe(0)

    await queue.close()
  })

  test('removeQueuedJobsByScope removes only matching tenant scoped jobs', async () => {
    const queue = createQueue<{
      tenantId?: string
      organizationId?: string | null
      jobType?: string
      value: number
    }>('test-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'test-queue', 'queue.json')

    await queue.enqueue({ tenantId: 'tenant-1', organizationId: 'org-1', jobType: 'batch-index', value: 1 })
    await queue.enqueue({ tenantId: 'tenant-1', organizationId: 'org-1', jobType: 'index', value: 2 })
    await queue.enqueue({ tenantId: 'tenant-1', organizationId: 'org-2', jobType: 'batch-index', value: 3 })
    await queue.enqueue({ tenantId: 'tenant-2', organizationId: 'org-1', jobType: 'batch-index', value: 4 })
    await queue.enqueue({ tenantId: 'tenant-1', organizationId: null, jobType: 'batch-index', value: 5 })
    await queue.enqueue({ jobType: 'batch-index', value: 6 })

    const scopedResult = await queue.removeQueuedJobsByScope!({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      jobTypes: ['batch-index'],
    })

    expect(scopedResult.removed).toBe(1)
    let remaining = readJson(queuePath)
    expect(remaining.map((job: { payload: { value: number } }) => job.payload.value)).toEqual([2, 3, 4, 5, 6])

    const tenantResult = await queue.removeQueuedJobsByScope!({ tenantId: 'tenant-1', jobTypes: ['batch-index'] })

    expect(tenantResult.removed).toBe(2)
    remaining = readJson(queuePath)
    expect(remaining.map((job: { payload: { value: number } }) => job.payload.value)).toEqual([2, 4, 6])

    await queue.close()
  })

  test.each(['same instance', 'different instance', 'subprocess'])(
    'removeQueuedJobsByScope preserves the reserved batch with caller %s',
    async (caller) => {
      const baseDir = path.join(tmp, 'cancellation')
      const reader = createQueue('test-queue', 'local', { baseDir })
      const worker = createQueue<{ value: number }>('test-queue', 'local', { baseDir })
      const scope = {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        jobTypes: ['batch-index'],
      }
      const submit = (value: number) => reader.enqueue({
        tenantId: scope.tenantId, organizationId: scope.organizationId, jobType: 'batch-index', value,
      })
      const firstJobId = await submit(1)
      const reservedJobId = await submit(2)
      await expect(reader.getInFlightJobsSummary!({ limit: 10 })).resolves.toEqual([])
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const handled: number[] = []
      const processing = worker.process(async (job) => {
        handled.push(job.payload.value)
        if (job.id === firstJobId) {
          started.resolve()
          await release.promise
        }
      }, { limit: 2 })

      try {
        await within(started.promise, 1000)
        const reserved = await reader.getInFlightJobsSummary!({ limit: 10 })
        const pendingJobId = await submit(3)
        expect(handled).toEqual([1])
        await expect(reader.getJobCounts()).resolves.toMatchObject({ active: 2, waiting: 1 })
        const waiting = await reader.getInFlightJobsSummary!({ state: 'waiting', limit: 10 })
        const result = caller === 'subprocess'
          ? JSON.parse((await runQueueSubprocess(baseDir, `
              const result = await queue.removeQueuedJobsByScope(JSON.parse(args[0]))
              console.log(JSON.stringify(result))
            `, [JSON.stringify(scope)])).stdout)
          : await (caller === 'same instance' ? worker : reader).removeQueuedJobsByScope!(scope)

        expect(result).toEqual({ removed: 1 })
        expect(reserved.map((job) => job.id)).toEqual([firstJobId, reservedJobId])
        expect(waiting.map((job) => job.id)).toEqual([pendingJobId])
        await expect(reader.getJobCounts()).resolves.toMatchObject({ active: 2, waiting: 0 })
        await expect(reader.removeQueuedJobsByScope!(scope)).resolves.toEqual({ removed: 0 })
        const active = await reader.getInFlightJobsSummary!({ state: 'active', type: 'batch-index', limit: 10 })
        expect(active.map(({ id, state }) => [id, state])).toEqual([[firstJobId, 'active'], [reservedJobId, 'active']])
        expect(active[0]).not.toHaveProperty('data')
        expect(active[0]).not.toHaveProperty('runningMs')
        await expect(reader.getRecentJobs!({ state: 'waiting', limit: 10 })).resolves.toEqual([])
        const recent = await reader.getRecentJobs!({ state: 'active', limit: 10 })
        expect(recent.map((job) => job.id)).toEqual([reservedJobId, firstJobId])
        await expect(reader.getRecentJobs!({ id: reservedJobId, limit: 1 })).resolves.toEqual([
          expect.objectContaining({ id: reservedJobId, state: 'active' }),
        ])

        release.resolve()
        await expect(processing).resolves.toMatchObject({ processed: 2, failed: 0 })
        expect(handled).toEqual([1, 2])
        await expect(reader.getJobCounts()).resolves.toMatchObject({ active: 0, waiting: 0, completed: 2, failed: 0 })
        await expect(reader.getInFlightJobsSummary!({ limit: 10 })).resolves.toEqual([])
      } finally {
        release.resolve()
        await Promise.allSettled([processing])
        await Promise.all([worker.close(), reader.close()])
      }
    },
  )

  test.each(['directory', 'malformed JSON', 'invalid job IDs'])('scoped cancellation fails closed on a lease fault (%s)', async (fault) => {
    const baseDir = path.join(tmp, 'lease-fault')
    const worker = createQueue('test-queue', 'local', { baseDir })
    const reader = createQueue('test-queue', 'local', { baseDir })
    const scope = { tenantId: 'tenant-1' }
    const queueDir = path.join(baseDir, 'test-queue')
    const activePath = path.join(queueDir, 'active.json')
    const queuePath = path.join(queueDir, 'queue.json')
    const activeId = await worker.enqueue(scope)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const processing = worker.process(async () => {
      started.resolve()
      await release.promise
    }, { limit: 1 })

    try {
      await within(started.promise, 1000)
      const waitingId = await reader.enqueue(scope)
      if (fault === 'directory') {
        fs.unlinkSync(activePath)
        fs.mkdirSync(activePath)
      } else {
        fs.writeFileSync(activePath, fault === 'malformed JSON' ? '{' : JSON.stringify({
          ...readJson(activePath), jobIds: [null],
        }))
      }

      const leaseError = 'Cannot cancel queued jobs while the active-job lease is unavailable'
      await expect(worker.removeQueuedJobsByScope!(scope)).rejects.toThrow(leaseError)
      await expect(reader.removeQueuedJobsByScope!(scope)).rejects.toThrow(leaseError)
      await expect(runQueueSubprocess(baseDir, `
        await queue.removeQueuedJobsByScope(JSON.parse(args[0]))
      `, [JSON.stringify(scope)])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(leaseError) })
      expect(readJson(queuePath).map((job: { id: string }) => job.id)).toEqual([activeId, waitingId])
      await expect(reader.getJobCounts()).rejects.toBeInstanceOf(QueueIntrospectionUnavailableError)
      await expect(reader.getInFlightJobsSummary!({ limit: 10 })).rejects.toBeInstanceOf(QueueIntrospectionUnavailableError)

      if (fault === 'directory') fs.rmdirSync(activePath)
      else fs.unlinkSync(activePath)
      await expect(worker.removeQueuedJobsByScope!(scope)).resolves.toEqual({ removed: 1 })
      expect(readJson(queuePath).map((job: { id: string }) => job.id)).toEqual([activeId])
      release.resolve()
      await expect(processing).resolves.toMatchObject({ processed: 1, failed: 0 })
      await expect(reader.getJobCounts()).resolves.toMatchObject({ active: 0, waiting: 0, completed: 1 })
    } finally {
      if (fs.statSync(activePath, { throwIfNoEntry: false })?.isDirectory()) fs.rmdirSync(activePath)
      release.resolve()
      await Promise.allSettled([processing])
      await Promise.all([worker.close(), reader.close()])
    }
  })

  test('a handler that fails after cancellation keeps its retry pending once the lease settles', async () => {
    const worker = createQueue('test-queue', 'local')
    const reader = createQueue('test-queue', 'local')
    const scope = { tenantId: 'tenant-1' }
    const retryId = await worker.enqueue(scope)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const processing = worker.process(async () => {
      started.resolve()
      await release.promise
      throw new Error('[internal] Test handler failed')
    }, { limit: 1 })

    try {
      await within(started.promise, 1000)
      await reader.enqueue(scope)
      await expect(reader.removeQueuedJobsByScope!(scope)).resolves.toEqual({ removed: 1 })
      await expect(reader.getJobCounts()).resolves.toMatchObject({ active: 1, waiting: 0 })
      release.resolve()
      await expect(processing).resolves.toMatchObject({ processed: 0, failed: 1 })
      await expect(reader.getJobCounts()).resolves.toMatchObject({ active: 0, waiting: 1, completed: 0, failed: 0 })
      await expect(reader.getRecentJobs!({ id: retryId, limit: 1 })).resolves.toEqual([
        expect.objectContaining({ state: 'delayed', attemptsMade: 1 }),
      ])
      await expect(reader.removeQueuedJobsByScope!(scope)).resolves.toEqual({ removed: 1 })
      await expect(reader.removeQueuedJobsByScope!(scope)).resolves.toEqual({ removed: 0 })
    } finally {
      release.resolve()
      await Promise.allSettled([processing])
      await Promise.all([worker.close(), reader.close()])
    }
  })

  test('a restarted worker settles an interrupted batch once and skips cancelled jobs', async () => {
    const baseDir = path.join(tmp, 'restart')
    const queue = createQueue('test-queue', 'local', { baseDir })
    const firstJobId = await queue.enqueue({ tenantId: 'tenant-1' })
    const secondJobId = await queue.enqueue({ tenantId: 'tenant-1' })
    await queue.enqueue({ tenantId: 'tenant-2' })
    const activePath = path.join(baseDir, 'test-queue', 'active.json')

    try {
      await expect(runQueueSubprocess(baseDir, `
        await queue.process(() => process.exit(42), { limit: 2 })
      `)).rejects.toMatchObject({ code: 42 })
      expect(readJson(activePath).jobIds).toEqual([firstJobId, secondJobId])
      await expect(queue.getJobCounts()).resolves.toMatchObject({ active: 0, waiting: 3, completed: 0 })
      await expect(queue.removeQueuedJobsByScope!({ tenantId: 'tenant-2' })).resolves.toEqual({ removed: 1 })

      const handled: string[] = []
      await expect(queue.process((job) => { handled.push(job.id) }, { limit: 2 })).resolves.toMatchObject({ processed: 2, failed: 0 })
      expect(handled).toEqual([firstJobId, secondJobId])
      expect(fs.existsSync(activePath)).toBe(false)
      await expect(queue.process(() => { throw new Error('[internal] Unexpected replay') }, { limit: 2 }))
        .resolves.toMatchObject({ processed: 0, failed: 0 })
      await expect(queue.getJobCounts()).resolves.toMatchObject({ active: 0, waiting: 0, completed: 2 })
    } finally {
      await queue.close()
    }
  })

  test('an expired foreign-host lease leaves scoped jobs pending and cancellable', async () => {
    const queue = createQueue('test-queue', 'local')
    const activePath = path.join('.mercato', 'queue', 'test-queue', 'active.json')
    const jobId = await queue.enqueue({
      tenantId: 'tenant-1',
    })
    fs.writeFileSync(activePath, JSON.stringify({
      jobIds: [jobId], since: Date.now() - 24 * 60 * 60 * 1000, pid: process.pid, host: `${os.hostname()}-other`,
    }))
    try {
      await expect(queue.getJobCounts()).resolves.toMatchObject({ active: 0, waiting: 1 })
      const waiting = await queue.getInFlightJobsSummary!({ state: 'waiting', limit: 10 })
      expect(waiting.map((job) => job.id)).toEqual([jobId])
      await expect(queue.removeQueuedJobsByScope!({ tenantId: 'tenant-1' })).resolves.toEqual({ removed: 1 })
      await expect(queue.getJobCounts()).resolves.toMatchObject({ active: 0, waiting: 0, completed: 0 })
    } finally {
      await queue.close()
    }
  })

  test('getJobCounts returns correct counts', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')

    await queue.enqueue({ value: 1 })
    await queue.enqueue({ value: 2 })
    await queue.enqueue({ value: 3 })

    const counts = await queue.getJobCounts()
    expect(counts.waiting).toBe(3)
    expect(counts.completed).toBe(0)

    await queue.process(() => {}, { limit: 1 })

    const counts2 = await queue.getJobCounts()
    expect(counts2.waiting).toBe(2)
    expect(counts2.completed).toBe(1)

    await queue.close()
  })

  test('queue name is used for directory', async () => {
    const queue = createQueue('my-custom-queue', 'local')
    const queueDir = path.join('.mercato', 'queue', 'my-custom-queue')

    await queue.enqueue({ data: 'test' })

    expect(fs.existsSync(queueDir)).toBe(true)
    expect(fs.existsSync(path.join(queueDir, 'queue.json'))).toBe(true)
    expect(fs.existsSync(path.join(queueDir, 'state.json'))).toBe(true)

    await queue.close()
  })

  test('custom baseDir option is respected', async () => {
    const customDir = path.join(tmp, 'custom-queue-dir')
    const queue = createQueue('test', 'local', { baseDir: customDir })

    await queue.enqueue({ data: 'test' })

    expect(fs.existsSync(path.join(customDir, 'test', 'queue.json'))).toBe(true)

    await queue.close()
  })

  test('handler errors are caught and counted as failures', async () => {
    const queue = createQueue<{ shouldFail: boolean }>('test-queue', 'local')

    await queue.enqueue({ shouldFail: false })
    await queue.enqueue({ shouldFail: true })
    await queue.enqueue({ shouldFail: false })

    // Use limit to trigger batch mode (without limit, enters continuous polling mode)
    const result = await queue.process((job) => {
      if (job.payload.shouldFail) {
        throw new Error('Intentional test error')
      }
    }, { limit: 10 })

    expect(result!.processed).toBe(2)
    expect(result!.failed).toBe(1)

    await queue.close()
  })

  // Regression (#5149): an unparsable queue file used to be replaced with `[]`
  // and reported only in the log, so `enqueue` resolved against a queue that had
  // just been emptied. The bytes must now be preserved and the caller told.
  test('corrupted queue file is quarantined and the failure reaches the caller', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const queueDir = path.join('.mercato', 'queue', 'test-queue')
    const queuePath = path.join(queueDir, 'queue.json')
    const brokenContent = '{"nope"'
    queueLoggerError.mockClear()

    fs.mkdirSync(queueDir, { recursive: true })
    fs.writeFileSync(queuePath, brokenContent, 'utf8')

    await expect(queue.enqueue({ value: 42 })).rejects.toThrow(/quarantined/)

    const backupFiles = fs.readdirSync(queueDir)
      .filter((fileName) => fileName.startsWith('queue.corrupted.') && fileName.endsWith('.json'))

    expect(backupFiles).toHaveLength(1)
    expect(fs.readFileSync(path.join(queueDir, backupFiles[0]), 'utf8')).toBe(brokenContent)
    expect(queueLoggerError).toHaveBeenCalledWith(
      'Failed to parse queue file',
      { err: expect.any(Error) },
    )
    expect(queueLoggerError).toHaveBeenCalledWith(
      'Quarantined corrupted queue file; its jobs are recoverable from the backup',
      { backupFile: expect.stringContaining('queue.corrupted.') },
    )

    // The failed segment must not strand the cross-process lock, and the queue
    // has to be usable again on the very next call.
    expect(fs.existsSync(path.join(queueDir, 'queue.lock'))).toBe(false)

    const jobId = await queue.enqueue({ value: 43 })
    const queueContent = readJson(queuePath)
    expect(queueContent).toHaveLength(1)
    expect(queueContent[0].id).toBe(jobId)
    expect(queueContent[0].payload).toEqual({ value: 43 })

    await queue.close()
  })

  // Regression (#5149): two queue instances sharing a directory — the default
  // dev topology, where the Next server and the worker are separate processes —
  // used to interleave truncate-then-write calls. Each instance had its own
  // in-process mutex, so nothing serialized them: the file was left unparsable
  // and the jobs written by the losing writer disappeared.
  test('concurrent writers on separate instances neither corrupt the file nor lose jobs', async () => {
    const queueDir = path.join('.mercato', 'queue', 'multi-writer-queue')
    const queuePath = path.join(queueDir, 'queue.json')
    const writerA = createQueue<{ writer: string; index: number; payload: string }>('multi-writer-queue', 'local')
    const writerB = createQueue<{ writer: string; index: number; payload: string }>('multi-writer-queue', 'local')
    const jobsPerWriter = 25

    // Deliberately mismatched payload sizes: the reported corruption signature
    // is a short complete array followed by the tail of a longer earlier write.
    const enqueueAll = (queue: typeof writerA, label: string, payloadSize: number) =>
      Array.from({ length: jobsPerWriter }, (_, index) =>
        queue.enqueue({ writer: label, index, payload: 'x'.repeat(payloadSize) }))

    await Promise.all([
      ...enqueueAll(writerA, 'A', 4000),
      ...enqueueAll(writerB, 'B', 40),
    ])

    const stored = readJson(queuePath)
    expect(stored).toHaveLength(jobsPerWriter * 2)
    expect(stored.filter((job: any) => job.payload.writer === 'A')).toHaveLength(jobsPerWriter)
    expect(stored.filter((job: any) => job.payload.writer === 'B')).toHaveLength(jobsPerWriter)

    const strayFiles = fs.readdirSync(queueDir)
      .filter((fileName) => fileName.startsWith('queue.corrupted.') || fileName.endsWith('.tmp'))
    expect(strayFiles).toEqual([])

    await writerA.close()
    await writerB.close()
  }, 60_000)

  // Regression (#10630): `queue.json` was created before the queue lock with an
  // exclusive `writeFile`, which is an open followed by a write. An instance
  // holding the lock could read the still empty file and quarantine it.
  test('an instance never reads the queue file while another one is still creating it', async () => {
    const queueDir = path.join('.mercato', 'queue', 'creation-race-queue')
    const queuePath = path.join(queueDir, 'queue.json')
    const creator = createQueue<{ writer: string }>('creation-race-queue', 'local')
    const contender = createQueue<{ writer: string }>('creation-race-queue', 'local')

    let resumeCreation = () => {}
    const creationResumed = new Promise<void>((resolve) => { resumeCreation = resolve })
    let creationPaused = false
    const realWriteFile = fs.promises.writeFile
    const writeFileSpy = jest.spyOn(fs.promises, 'writeFile').mockImplementation(
      async (target, content, options) => {
        if (creationPaused || !path.basename(String(target)).startsWith('queue.json')) {
          return realWriteFile(target, content, options)
        }
        const handle = await fs.promises.open(String(target), 'wx')
        await handle.close()
        creationPaused = true
        await creationResumed
        return realWriteFile(target, content, 'utf8')
      },
    )
    let blockedLockAttempts = 0
    const realMkdir = fs.promises.mkdir
    const mkdirSpy = jest.spyOn(fs.promises, 'mkdir').mockImplementation(
      async (target, options) => {
        try {
          return await realMkdir(target, options)
        } catch (error: unknown) {
          if (String(target).endsWith('queue.lock')) blockedLockAttempts++
          throw error
        }
      },
    )

    try {
      const created = creator.enqueue({ writer: 'creator' })
      await waitUntil(() => creationPaused)

      let contenderSettled = false
      const contended = contender.enqueue({ writer: 'contender' })
      const observedContender = contended.finally(() => { contenderSettled = true })
      observedContender.catch(() => {})
      await waitUntil(() => contenderSettled || blockedLockAttempts > 0)

      const publishedWhilePaused = fs.existsSync(queuePath)
      resumeCreation()

      await expect(Promise.all([created, observedContender])).resolves.toHaveLength(2)
      expect(publishedWhilePaused).toBe(false)
      expect(readJson(queuePath).map((job: { payload: { writer: string } }) => job.payload.writer).sort())
        .toEqual(['contender', 'creator'])
      expect(fs.readdirSync(queueDir)
        .filter((fileName) => fileName.startsWith('queue.corrupted.') || fileName.endsWith('.tmp')))
        .toEqual([])
    } finally {
      resumeCreation()
      writeFileSpy.mockRestore()
      mkdirSpy.mockRestore()
      await creator.close()
      await contender.close()
    }
  })

  test('the queue files are created only while the queue lock is held', async () => {
    const queueDir = path.join('.mercato', 'queue', 'locked-creation-queue')
    const lockPath = path.join(queueDir, 'queue.lock')
    const queue = createQueue<{ value: number }>('locked-creation-queue', 'local')
    const writesWithoutLock: string[] = []
    const realWriteFile = fs.promises.writeFile
    const writeFileSpy = jest.spyOn(fs.promises, 'writeFile').mockImplementation(
      async (target, content, options) => {
        const fileName = path.basename(String(target))
        if (/^(queue|state)\.json/.test(fileName) && !fs.existsSync(lockPath)) {
          writesWithoutLock.push(fileName)
        }
        return realWriteFile(target, content, options)
      },
    )

    try {
      await queue.enqueue({ value: 1 })
      expect(writesWithoutLock).toEqual([])
      expect(readJson(path.join(queueDir, 'state.json'))).toEqual({})
    } finally {
      writeFileSpy.mockRestore()
      await queue.close()
    }
  })

  test('a worker starting on a fresh queue directory creates the queue file and watches it', async () => {
    const queue = createQueue<{ value: number }>('fresh-worker-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'fresh-worker-queue', 'queue.json')
    const watchSpy = jest.spyOn(fs, 'watch')
    queueLoggerError.mockClear()

    try {
      await queue.process(() => {})

      expect(readJson(queuePath)).toEqual([])
      expect(watchSpy.mock.calls.map(([target]) => path.resolve(String(target))))
        .toContain(path.resolve(queuePath))
      expect(queueLoggerError).not.toHaveBeenCalled()
    } finally {
      await queue.close()
      watchSpy.mockRestore()
    }
  })

  // Regression (#5149): `queue.json` was persisted with a plain `writeFile`,
  // which truncates the existing inode and then streams the payload into it.
  // Persisting through a temp file plus `rename` replaces the inode instead, so
  // a concurrent reader can only ever see one complete document.
  test('each persist swaps in a replacement file instead of truncating in place', async () => {
    const queue = createQueue<{ value: number }>('atomic-write-queue', 'local')
    const queueDir = path.join('.mercato', 'queue', 'atomic-write-queue')
    const queuePath = path.join(queueDir, 'queue.json')
    const writeFileSpy = jest.spyOn(fs.promises, 'writeFile')

    try {
      await queue.enqueue({ value: 1 })
      await queue.enqueue({ value: 2 })

      // The invariant, asserted portably: queue.json is never written in place.
      // Its creation and every persist go to a temp file that is then renamed
      // over it.
      const inPlaceWrites = writeFileSpy.mock.calls.filter(
        ([target]) => typeof target === 'string' && path.resolve(target) === path.resolve(queuePath),
      )
      expect(inPlaceWrites).toEqual([])

      expect(readJson(queuePath)).toHaveLength(2)
      expect(fs.readdirSync(queueDir).filter((fileName) => fileName.endsWith('.tmp'))).toEqual([])
    } finally {
      writeFileSpy.mockRestore()
      await queue.close()
    }
  })

  // Regression (#5149): the cross-process lock must not outlive the process
  // that took it, or a crash mid-segment would wedge every queue consumer.
  test('a stale lock left behind by a dead process is reclaimed', async () => {
    const queue = createQueue<{ value: number }>('stale-lock-queue', 'local')
    const queueDir = path.join('.mercato', 'queue', 'stale-lock-queue')
    const lockPath = path.join(queueDir, 'queue.lock')

    fs.mkdirSync(lockPath, { recursive: true })
    const wellPastTheStaleThreshold = new Date(Date.now() - 60_000)
    fs.utimesSync(lockPath, wellPastTheStaleThreshold, wellPastTheStaleThreshold)

    const jobId = await queue.enqueue({ value: 7 })

    expect(typeof jobId).toBe('string')
    expect(readJson(path.join(queueDir, 'queue.json'))).toHaveLength(1)
    expect(fs.existsSync(lockPath)).toBe(false)

    await queue.close()
  })

  // Regression (#5149): reclaiming a stale lock replaces it, so the holder that
  // was reclaimed must not remove the replacement on its way out. An
  // unconditional release deleted the successor's lock and let a third caller
  // into the critical section beside it — the lost-update window this fix
  // exists to close.
  test('a holder whose lock was reclaimed does not delete the lock that replaced it', async () => {
    const queue = createQueue<{ value: number }>('reclaim-release-queue', 'local')
    const queueDir = path.join('.mercato', 'queue', 'reclaim-release-queue')
    const lockPath = path.join(queueDir, 'queue.lock')
    const ownerPath = path.join(lockPath, 'owner')
    const successorToken = 'successor-owner-token'

    let releaseStall = () => {}
    const stalled = new Promise<void>((resolve) => { releaseStall = resolve })
    const realWriteFile = fs.promises.writeFile
    const writeFileSpy = jest.spyOn(fs.promises, 'writeFile').mockImplementation(
      async (target: any, content: any, options: any) => {
        // Stall inside the critical section: the temp file is only ever written
        // while this queue holds the lock.
        if (typeof target === 'string' && target.endsWith('.tmp')) await stalled
        return realWriteFile(target, content, options)
      },
    )

    try {
      const enqueued = queue.enqueue({ value: 1 })
      await waitUntil(() => fs.existsSync(ownerPath))

      // Stand in for the peer that found this lock stale: move it aside, drop
      // it, and take a fresh one of its own.
      fs.rmSync(lockPath, { recursive: true, force: true })
      fs.mkdirSync(lockPath, { recursive: true })
      fs.writeFileSync(ownerPath, successorToken, 'utf8')

      releaseStall()
      await enqueued

      expect(fs.existsSync(lockPath)).toBe(true)
      expect(fs.readFileSync(ownerPath, 'utf8')).toBe(successorToken)
    } finally {
      writeFileSpy.mockRestore()
      fs.rmSync(lockPath, { recursive: true, force: true })
      await queue.close()
    }
  })

  test('failed jobs are retained in queue for retry', async () => {
    const queue = createQueue<{ shouldFail: boolean }>('test-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'test-queue', 'queue.json')

    await queue.enqueue({ shouldFail: true })

    await queue.process((job) => {
      if (job.payload.shouldFail) throw new Error('transient')
    }, { limit: 10 })

    const remaining = readJson(queuePath)
    expect(remaining).toHaveLength(1)
    expect(remaining[0].attemptCount).toBe(1)
    expect(remaining[0].availableAt).toBeDefined()

    await queue.close()
  })

  test('retains the worker checkpoint without rewriting the payload or resetting attempts', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'test-queue', 'queue.json')
    await queue.enqueue({ value: 42 })
    await queue.process(async (_job, ctx) => {
      await ctx.saveRetryState?.({ targetSubscriberIds: ['late'] })
      throw new Error('retry')
    }, { limit: 1 })
    expect(readJson(queuePath)[0]).toMatchObject({
      attemptCount: 1,
      payload: { value: 42 },
      metadata: { retryState: { targetSubscriberIds: ['late'] } },
    })
    await queue.close()
  })

  test('failed jobs are removed after max attempts', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'test-queue', 'queue.json')

    await queue.enqueue({ value: 1 })

    // Manually set attemptCount to simulate prior failures
    const jobs = readJson(queuePath)
    jobs[0].attemptCount = 2
    jobs[0].availableAt = undefined
    fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

    await queue.process(() => { throw new Error('permanent') }, { limit: 10 })

    const remaining = readJson(queuePath)
    expect(remaining).toHaveLength(0)

    await queue.close()
  })

  test('retry jobs include exponential backoff delay', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'test-queue', 'queue.json')

    await queue.enqueue({ value: 1 })

    const beforeProcess = Date.now()

    await queue.process(() => { throw new Error('fail') }, { limit: 10 })

    const remaining = readJson(queuePath)
    expect(remaining).toHaveLength(1)
    const availableAt = new Date(remaining[0].availableAt).getTime()
    expect(availableAt).toBeGreaterThanOrEqual(beforeProcess + 1000)

    await queue.close()
  })

  test('attempt number is passed correctly in job context', async () => {
    const queue = createQueue<{ value: number }>('test-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'test-queue', 'queue.json')
    const attempts: number[] = []

    await queue.enqueue({ value: 1 })

    // Set attemptCount to 1 to simulate a retry
    const jobs = readJson(queuePath)
    jobs[0].attemptCount = 1
    jobs[0].availableAt = undefined
    fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

    await queue.process((_job, ctx) => {
      attempts.push(ctx.attemptNumber)
    }, { limit: 10 })

    expect(attempts).toEqual([2])

    await queue.close()
  })

  test('job context contains correct information', async () => {
    const queue = createQueue<{ value: number }>('context-test', 'local')
    let capturedContext: any = null

    const jobId = await queue.enqueue({ value: 42 })

    // Use limit to trigger batch mode
    await queue.process((job, ctx) => {
      capturedContext = ctx
    }, { limit: 10 })

    expect(capturedContext).not.toBeNull()
    expect(capturedContext.jobId).toBe(jobId)
    expect(capturedContext.attemptNumber).toBe(1)
    expect(capturedContext.queueName).toBe('context-test')

    await queue.close()
  })

  // Regression: queue operations MUST use async fs.promises.* so they do not
  // block the Node.js event loop. See GitHub issue #1401.
  test('queue operations do not call synchronous fs APIs on queue files', async () => {
    const queueDir = path.join('.mercato', 'queue', 'sync-free')
    const touchesQueue = (args: unknown[]) =>
      args.some((arg) => typeof arg === 'string' && arg.includes(queueDir))

    const syncCalls: string[] = []
    const mkdirSpy = jest.spyOn(fs, 'mkdirSync').mockImplementation((...args: any[]) => {
      if (touchesQueue(args)) syncCalls.push(`mkdirSync(${args[0]})`)
      return undefined as any
    })
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((...args: any[]) => {
      if (touchesQueue(args)) syncCalls.push(`readFileSync(${args[0]})`)
      return '' as any
    })
    const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((...args: any[]) => {
      if (touchesQueue(args)) syncCalls.push(`writeFileSync(${args[0]})`)
      return undefined as any
    })

    try {
      const queue = createQueue<{ value: number }>('sync-free', 'local')

      await queue.enqueue({ value: 1 })
      await queue.enqueue({ value: 2 })
      await queue.getJobCounts()
      await queue.process((_job) => {}, { limit: 10 })
      await queue.clear()
      await queue.close()

      expect(syncCalls).toEqual([])
    } finally {
      mkdirSpy.mockRestore()
      readSpy.mockRestore()
      writeSpy.mockRestore()
    }
  })

  // Regression: serialize enqueue calls so async fs writes cannot clobber
  // each other. Before the async conversion this was trivially safe because
  // sync I/O executed atomically. With async fs a mutex is required.
  test('concurrent enqueues do not lose jobs', async () => {
    const queue = createQueue<{ value: number }>('concurrent-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'concurrent-queue', 'queue.json')

    const enqueueCount = 50
    await Promise.all(
      Array.from({ length: enqueueCount }, (_, idx) => queue.enqueue({ value: idx })),
    )

    const stored = readJson(queuePath)
    expect(stored).toHaveLength(enqueueCount)
    const storedValues = stored.map((job: any) => job.payload.value).sort((a: number, b: number) => a - b)
    expect(storedValues).toEqual(Array.from({ length: enqueueCount }, (_, idx) => idx))

    await queue.close()
  }, 60_000)

  // Regression: jobs enqueued while a batch is running must survive the
  // subsequent write that removes completed jobs. The pre-fix snapshot-only
  // write would clobber them.
  test('jobs enqueued during batch handler are preserved on final write', async () => {
    const queue = createQueue<{ value: number; latecomer?: boolean }>('race-queue', 'local')
    const queuePath = path.join('.mercato', 'queue', 'race-queue', 'queue.json')

    await queue.enqueue({ value: 1 })

    await queue.process(async () => {
      // Mid-handler, enqueue a second job. It should survive the final write.
      await queue.enqueue({ value: 2, latecomer: true })
    }, { limit: 10 })

    const remaining = readJson(queuePath)
    expect(remaining).toHaveLength(1)
    expect(remaining[0].payload).toEqual({ value: 2, latecomer: true })

    await queue.close()
  })

  test('continuous workers process new jobs without waiting for the polling interval', async () => {
    const baseDir = path.join(tmp, 'event-wakeup')
    const producer = createQueue<{ value: number }>('event-wakeup', 'local', { baseDir })
    const consumer = createQueue<{ value: number }>('event-wakeup', 'local', { baseDir })
    let resolveProcessed!: (value: number) => void
    const processed = new Promise<number>((resolve) => {
      resolveProcessed = resolve
    })

    try {
      await consumer.process((job) => {
        resolveProcessed(job.payload.value)
      })

      await producer.enqueue({ value: 42 })

      await expect(within(processed, 800)).resolves.toBe(42)
    } finally {
      await consumer.close()
      await producer.close()
    }
  })

  test('idle continuous workers do not poll at the queued-work default interval', async () => {
    jest.useFakeTimers()
    const baseDir = path.join(tmp, 'idle-default')
    const queueFile = path.join(baseDir, 'idle-default', 'queue.json')
    const watcher = createWatcherStub()
    const watchSpy = jest.spyOn(fs, 'watch').mockReturnValue(watcher)
    const readFileSpy = jest.spyOn(fs.promises, 'readFile')
    const consumer = createQueue<{ value: number }>('idle-default', 'local', { baseDir })

    try {
      await consumer.process(() => {})
      readFileSpy.mockClear()

      await jest.advanceTimersByTimeAsync(1500)
      jest.useRealTimers()
      await new Promise((resolve) => setTimeout(resolve, 50))

      const queueReads = readFileSpy.mock.calls.filter(([filePath]) => String(filePath) === queueFile)
      expect(queueReads).toHaveLength(0)
    } finally {
      jest.useRealTimers()
      await consumer.close()
      readFileSpy.mockRestore()
      watchSpy.mockRestore()
    }
  })

  test('custom queued-work polling keeps the idle safety interval', async () => {
    jest.useFakeTimers()
    const baseDir = path.join(tmp, 'idle-custom')
    const queueFile = path.join(baseDir, 'idle-custom', 'queue.json')
    const watcher = createWatcherStub()
    const watchSpy = jest.spyOn(fs, 'watch').mockReturnValue(watcher)
    const readFileSpy = jest.spyOn(fs.promises, 'readFile')
    const consumer = createQueue<{ value: number }>('idle-custom', 'local', {
      baseDir,
      pollInterval: 50,
    })

    try {
      await consumer.process(() => {})
      readFileSpy.mockClear()

      await jest.advanceTimersByTimeAsync(500)
      jest.useRealTimers()
      await new Promise((resolve) => setTimeout(resolve, 50))

      const queueReads = readFileSpy.mock.calls.filter(([filePath]) => String(filePath) === queueFile)
      expect(queueReads).toHaveLength(0)
    } finally {
      jest.useRealTimers()
      await consumer.close()
      readFileSpy.mockRestore()
      watchSpy.mockRestore()
    }
  })

  test('continuous workers re-arm filesystem wake-ups after the queue directory is recreated', async () => {
    jest.useFakeTimers()
    const baseDir = path.join(tmp, 'recreated-queue')
    const movedDir = path.join(tmp, 'moved-queue')
    const queueFile = path.join(baseDir, 'recreated-queue', 'queue.json')
    const actualWatch = fs.watch
    let watchedQueueInode: number | undefined
    const watchSpy = jest.spyOn(fs, 'watch').mockImplementation((...args) => {
      const watcher = actualWatch(...args)
      watchedQueueInode = fs.statSync(queueFile).ino
      return watcher
    })
    const consumer = createQueue<{ value: number }>('recreated-queue', 'local', { baseDir })
    let resolveRecovered!: (value: number) => void
    const recovered = new Promise<number>((resolve) => {
      resolveRecovered = resolve
    })
    let resolveEventDriven!: (value: number) => void
    const eventDriven = new Promise<number>((resolve) => {
      resolveEventDriven = resolve
    })

    try {
      await consumer.process((job) => {
        if (job.payload.value === 7) {
          resolveRecovered(job.payload.value)
          return
        }
        resolveEventDriven(job.payload.value)
      })
      fs.renameSync(baseDir, movedDir)
      const producer = createQueue<{ value: number }>('recreated-queue', 'local', { baseDir })

      try {
        await producer.enqueue({ value: 7 })
        await jest.advanceTimersByTimeAsync(5000)
        jest.clearAllTimers()
        jest.useRealTimers()
        await expect(within(recovered, 5000)).resolves.toBe(7)
        await waitUntil(async () => {
          const counts = await consumer.getJobCounts()
          const queueStats = await fs.promises.stat(queueFile)
          return counts.completed === 1 && counts.waiting === 0 && watchedQueueInode === queueStats.ino
        })
        await producer.enqueue({ value: 8 })
        await expect(within(eventDriven, 5000)).resolves.toBe(8)
      } finally {
        await producer.close()
      }
    } finally {
      jest.useRealTimers()
      try {
        await consumer.close()
      } finally {
        watchSpy.mockRestore()
      }
    }
  }, 20_000)

  test('clear cancels queued-work polling after draining the queue', async () => {
    jest.useFakeTimers()
    const baseDir = path.join(tmp, 'clear-queued-poll')
    const queueFile = path.join(baseDir, 'clear-queued-poll', 'queue.json')
    const watcher = createWatcherStub()
    const watchSpy = jest.spyOn(fs, 'watch').mockReturnValue(watcher)
    const readFileSpy = jest.spyOn(fs.promises, 'readFile')
    const consumer = createQueue<{ value: number }>('clear-queued-poll', 'local', { baseDir })

    try {
      await consumer.enqueue({ value: 1 }, { delayMs: 10_000 })
      await consumer.process(() => {})
      await consumer.clear()
      readFileSpy.mockClear()

      await jest.advanceTimersByTimeAsync(1000)
      jest.useRealTimers()
      await new Promise((resolve) => setTimeout(resolve, 50))

      const queueReads = readFileSpy.mock.calls.filter(([filePath]) => String(filePath) === queueFile)
      expect(queueReads).toHaveLength(0)
    } finally {
      jest.useRealTimers()
      await consumer.close()
      readFileSpy.mockRestore()
      watchSpy.mockRestore()
    }
  })

  test('scoped removal cancels queued-work polling after draining the queue', async () => {
    jest.useFakeTimers()
    const baseDir = path.join(tmp, 'scoped-remove-queued-poll')
    const queueFile = path.join(baseDir, 'scoped-remove-queued-poll', 'queue.json')
    const watcher = createWatcherStub()
    const watchSpy = jest.spyOn(fs, 'watch').mockReturnValue(watcher)
    const readFileSpy = jest.spyOn(fs.promises, 'readFile')
    const consumer = createQueue<{ tenantId: string; value: number }>('scoped-remove-queued-poll', 'local', { baseDir })

    try {
      await consumer.enqueue({ tenantId: 'tenant-1', value: 1 }, { delayMs: 10_000 })
      await consumer.process(() => {})
      await consumer.removeQueuedJobsByScope!({ tenantId: 'tenant-1' })
      readFileSpy.mockClear()

      await jest.advanceTimersByTimeAsync(1000)
      jest.useRealTimers()
      await new Promise((resolve) => setTimeout(resolve, 50))

      const queueReads = readFileSpy.mock.calls.filter(([filePath]) => String(filePath) === queueFile)
      expect(queueReads).toHaveLength(0)
    } finally {
      jest.useRealTimers()
      await consumer.close()
      readFileSpy.mockRestore()
      watchSpy.mockRestore()
    }
  })

  test('continuous processing survives a transient watcher stat failure', async () => {
    const baseDir = path.join(tmp, 'watcher-stat-failure')
    const consumer = createQueue<{ value: number }>('watcher-stat-failure', 'local', { baseDir })
    const processed: number[] = []

    await consumer.enqueue({ value: 1 })
    const statError = Object.assign(new Error('Queue file temporarily unavailable'), { code: 'ENOENT' })
    const statSpy = jest.spyOn(fs.promises, 'stat').mockRejectedValueOnce(statError)

    try {
      await expect(consumer.process((job) => {
        processed.push(job.payload.value)
      })).resolves.toEqual({ processed: -1, failed: -1, lastJobId: undefined })
      expect(processed).toEqual([1])
    } finally {
      await consumer.close()
      statSpy.mockRestore()
    }
  })

  test('continuous processing falls back to polling when watcher setup fails', async () => {
    const baseDir = path.join(tmp, 'watcher-setup-failure')
    const consumer = createQueue<{ value: number }>('watcher-setup-failure', 'local', { baseDir })
    const processed: number[] = []
    const watchSpy = jest.spyOn(fs, 'watch').mockImplementation(() => {
      throw new Error('Filesystem watching unavailable')
    })

    try {
      await consumer.enqueue({ value: 1 })
      await expect(consumer.process((job) => {
        processed.push(job.payload.value)
      })).resolves.toEqual({ processed: -1, failed: -1, lastJobId: undefined })
      expect(processed).toEqual([1])
    } finally {
      await consumer.close()
      watchSpy.mockRestore()
    }
  })

  test('restarting continuous processing closes the previous watcher', async () => {
    jest.useFakeTimers()
    const firstWatcher = createWatcherStub()
    const secondWatcher = createWatcherStub()
    const watchSpy = jest.spyOn(fs, 'watch')
      .mockReturnValueOnce(firstWatcher)
      .mockReturnValueOnce(secondWatcher)
    const consumer = createQueue<{ value: number }>('restart-worker', 'local', {
      baseDir: path.join(tmp, 'restart-worker'),
    })

    try {
      await consumer.process(() => {})
      await consumer.process(() => {})

      expect(firstWatcher.close).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
      await consumer.close()
      firstWatcher.close()
      secondWatcher.close()
      watchSpy.mockRestore()
    }
  })

  test('continuous processing rejects when its initial queue read fails', async () => {
    const baseDir = path.join(tmp, 'initial-read-failure')
    const queueFile = path.join(baseDir, 'initial-read-failure', 'queue.json')
    const consumer = createQueue<{ value: number }>('initial-read-failure', 'local', { baseDir })
    const actualReadFile = fs.promises.readFile

    await consumer.enqueue({ value: 1 })
    const readFileSpy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (filePath, ...args) => {
      if (String(filePath) === queueFile) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' })
      }
      return actualReadFile(filePath, ...args)
    })
    queueLoggerError.mockClear()

    try {
      await expect(consumer.process(() => {})).rejects.toThrow('Queue file unreadable')
      expect(queueLoggerError).not.toHaveBeenCalledWith('Polling error', expect.anything())
    } finally {
      await consumer.close()
      readFileSpy.mockRestore()
    }
  })

  test('continuous workers keep polling while delayed jobs remain queued', async () => {
    const baseDir = path.join(tmp, 'delayed-queue')
    const producer = createQueue<{ value: number }>('delayed-queue', 'local', { baseDir })
    const consumer = createQueue<{ value: number }>('delayed-queue', 'local', { baseDir, pollInterval: 50 })
    let resolveProcessed!: (value: number) => void
    const processed = new Promise<number>((resolve) => {
      resolveProcessed = resolve
    })

    try {
      await producer.enqueue({ value: 9 }, { delayMs: 250 })
      await consumer.process((job) => {
        resolveProcessed(job.payload.value)
      })

      await expect(within(processed, 5000)).resolves.toBe(9)
    } finally {
      await consumer.close()
      await producer.close()
    }
  })

  test('continuous workers retain wake-ups received during an active batch', async () => {
    const baseDir = path.join(tmp, 'active-batch')
    const producer = createQueue<{ value: number }>('active-batch', 'local', {
      baseDir,
      pollInterval: 10_000,
    })
    const consumer = createQueue<{ value: number }>('active-batch', 'local', {
      baseDir,
      pollInterval: 10_000,
    })
    let resolveFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve
    })
    let releaseFirst!: () => void
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let resolveSecondProcessed!: (value: number) => void
    const secondProcessed = new Promise<number>((resolve) => {
      resolveSecondProcessed = resolve
    })

    try {
      await consumer.process(async (job) => {
        if (job.payload.value === 1) {
          resolveFirstStarted()
          await firstRelease
          return
        }
        resolveSecondProcessed(job.payload.value)
      })

      await producer.enqueue({ value: 1 })
      await within(firstStarted, 5000)
      await producer.enqueue({ value: 2 })
      releaseFirst()

      await expect(within(secondProcessed, 5000)).resolves.toBe(2)
    } finally {
      releaseFirst()
      await consumer.close()
      await producer.close()
    }
  })

  describe('coalescing', () => {
    const queueName = 'coalesce-queue'
    const queueDir = path.join('.mercato', 'queue', queueName)
    const queuePath = path.join(queueDir, 'queue.json')
    const activePath = path.join(queueDir, 'active.json')
    const lockPath = path.join(queueDir, 'queue.lock')

    type Payload = { value: number }

    /** Runs `body` while a job sits inside its handler, which is the only state dedup treats as active. */
    async function whileFirstJobIsRunning(
      queue: ReturnType<typeof createQueue<Payload>>,
      body: () => Promise<void>,
    ): Promise<number[]> {
      const runs: number[] = []
      let release!: () => void
      const released = new Promise<void>((resolve) => { release = resolve })
      let started!: () => void
      const startedPromise = new Promise<void>((resolve) => { started = resolve })

      const processing = queue.process(async (job) => {
        runs.push(job.payload.value)
        started()
        await released
      }, { limit: 1 })

      try {
        await within(startedPromise, 2000)
        await body()
      } finally {
        release()
        await processing
      }
      return runs
    }

    test('a burst on one key collapses to a single job and a single run', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const ids: string[] = []
      const runs: number[] = []

      for (let value = 1; value <= 10; value++) {
        ids.push(await queue.enqueue({ value }, { coalesce: { key: 'order-totals:42' } }))
      }

      expect(readJson(queuePath)).toHaveLength(1)
      expect(new Set(ids).size).toBe(1)

      await queue.process((job) => { runs.push(job.payload.value) }, { limit: 10 })
      expect(runs).toEqual([1])

      await queue.close()
    })

    test('stable publication retries do not park a coalesced follow-up but a new identity does', async () => {
      const queue = createQueue<Payload>(queueName, 'local', {
        coalesceBy: () => 'order-totals:42',
      })
      await queue.enqueue({ value: 1 }, { jobId: 'receipt-first', timeoutMs: 2000 })

      const runs = await whileFirstJobIsRunning(queue, async () => {
        expect(await queue.enqueue({ value: 2 }, { jobId: 'receipt-first', timeoutMs: 2000 })).toBe('receipt-first')
        expect(readJson(queuePath)[0].coalesceNext).toBeUndefined()
        expect(await queue.enqueue({ value: 3 }, { jobId: 'receipt-next', timeoutMs: 2000 })).toBe('receipt-first')
      })

      expect(runs).toEqual([1])
      expect(readJson(queuePath)).toEqual([
        expect.objectContaining({ id: 'receipt-next', payload: { value: 3 }, coalesceKey: 'order-totals:42' }),
      ])
      await queue.process((job) => { runs.push(job.payload.value) }, { limit: 1 })
      expect(runs).toEqual([1, 3])
      await queue.close()
    })

    test('separate keys and uncoalesced jobs are untouched', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const runs: number[] = []

      await queue.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:a' } })
      await queue.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:a' } })
      await queue.enqueue({ value: 3 }, { coalesce: { key: 'order-totals:b' } })
      await queue.enqueue({ value: 4 })
      await queue.enqueue({ value: 5 })

      await queue.process((job) => { runs.push(job.payload.value) }, { limit: 10 })
      expect(runs).toEqual([1, 3, 4, 5])

      await queue.close()
    })

    test('a key is released once its job finishes', async () => {
      const queue = createQueue<Payload>(queueName, 'local')

      const first = await queue.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:42' } })
      await queue.process(() => {}, { limit: 10 })
      const second = await queue.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:42' } })

      expect(second).not.toBe(first)
      expect(readJson(queuePath)).toHaveLength(1)

      await queue.close()
    })

    // A job that exhausts its attempts is finalized, not merely gone: leaving its key behind would
    // collapse every later enqueue onto a record that no longer exists.
    test('a key is released when its job exhausts every attempt', async () => {
      const queue = createQueue<Payload>(queueName, 'local')

      const first = await queue.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:42' } })
      const jobs = readJson(queuePath)
      jobs[0].attemptCount = 2
      fs.writeFileSync(queuePath, JSON.stringify(jobs, null, 2), 'utf8')

      await queue.process(() => { throw new Error('permanent') }, { limit: 10 })
      expect(readJson(queuePath)).toHaveLength(0)

      const second = await queue.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:42' } })
      expect(second).not.toBe(first)
      expect(readJson(queuePath)).toHaveLength(1)

      await queue.close()
    })

    test('a key survives a retry, so enqueues during backoff still coalesce', async () => {
      const queue = createQueue<Payload>(queueName, 'local')

      const first = await queue.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:42' } })
      await queue.process(() => { throw new Error('transient') }, { limit: 10 })

      const retrying = readJson(queuePath)
      expect(retrying).toHaveLength(1)
      expect(retrying[0].attemptCount).toBe(1)

      const second = await queue.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:42' } })
      expect(second).toBe(first)
      expect(readJson(queuePath)).toHaveLength(1)
      // The backoff is the failure handler's spacing, not a schedule a caller asked for, so the
      // earlier-moment rule below must not pull it forward — otherwise a burst of triggers turns a
      // failing job into a hot loop.
      expect(readJson(queuePath)[0].availableAt).toBe(retrying[0].availableAt)

      await queue.close()
    })

    // The guarantee the whole feature exists for: the running job read its input before the later
    // enqueues arrived, so exactly one more run has to happen, and it has to carry the last payload.
    test('an enqueue during a run produces exactly one more run, with the latest payload', async () => {
      const consumer = createQueue<Payload>(queueName, 'local')
      // A second instance stands in for a producer process: a pass proves the active state was read
      // from disk rather than from the consumer's in-memory in-flight set.
      const producer = createQueue<Payload>(queueName, 'local')
      const coalesce = { coalesce: { key: 'order-totals:42' } }
      const parked: string[] = []

      const first = await producer.enqueue({ value: 1 }, coalesce)
      const runs = await whileFirstJobIsRunning(consumer, async () => {
        parked.push(await producer.enqueue({ value: 2 }, coalesce))
        parked.push(await producer.enqueue({ value: 3 }, coalesce))
      })

      expect(parked).toEqual([first, first])
      const pending = readJson(queuePath)
      expect(pending).toHaveLength(1)
      expect(pending[0].id).not.toBe(first)
      expect(pending[0].payload).toEqual({ value: 3 })
      expect(pending[0].coalesceKey).toBe('order-totals:42')

      await consumer.process((job) => { runs.push(job.payload.value) }, { limit: 10 })
      expect(runs).toEqual([1, 3])

      await consumer.close()
      await producer.close()
    })

    test('the promoted follow-up keeps the latest parked enqueue id', async () => {
      const consumer = createQueue<Payload>(queueName, 'local')
      const producer = createQueue<Payload>(queueName, 'local')
      const coalesce = { coalesce: { key: 'order-totals:42' } }
      let parkedId = ''

      await producer.enqueue({ value: 1 }, coalesce)
      await whileFirstJobIsRunning(consumer, async () => {
        await producer.enqueue({ value: 2 }, coalesce)
        parkedId = readJson(queuePath)[0].coalesceNext.id
      })

      expect(readJson(queuePath)[0].id).toBe(parkedId)

      await consumer.close()
      await producer.close()
    })

    // The queue-level resolver exists so a chain of workers cannot lose coalescing to one call site
    // that forgot the option — the key is declared once, where the queue is built.
    test('a queue-level coalesceBy keys every enqueue without the call site passing anything', async () => {
      const queue = createQueue<{ orderId: number }>(queueName, 'local', {
        coalesceBy: (payload) => `order:${payload.orderId}`,
      })
      const runs: number[] = []

      await queue.enqueue({ orderId: 42 })
      await queue.enqueue({ orderId: 42 })
      await queue.enqueue({ orderId: 7 })

      const stored = readJson(queuePath)
      expect(stored).toHaveLength(2)
      expect(stored.map((job: { coalesceKey: string }) => job.coalesceKey)).toEqual(['order:42', 'order:7'])

      await queue.process((job) => { runs.push(job.payload.orderId) }, { limit: 10 })
      expect(runs).toEqual([42, 7])

      await queue.close()
    })

    test('a coalesceBy returning null leaves that payload uncoalesced', async () => {
      const queue = createQueue<{ orderId: number | null }>(queueName, 'local', {
        coalesceBy: (payload) => (payload.orderId === null ? null : `order:${payload.orderId}`),
      })

      await queue.enqueue({ orderId: null })
      await queue.enqueue({ orderId: null })

      const stored = readJson(queuePath)
      expect(stored).toHaveLength(2)
      expect(stored[0].coalesceKey).toBeUndefined()

      await queue.close()
    })

    test('an explicit coalesce key overrides the queue-level one', async () => {
      const queue = createQueue<{ orderId: number }>(queueName, 'local', {
        coalesceBy: (payload) => `order:${payload.orderId}`,
      })

      await queue.enqueue({ orderId: 42 })
      await queue.enqueue({ orderId: 42 }, { coalesce: { key: 'something-else' } })

      const stored = readJson(queuePath)
      expect(stored.map((job: { coalesceKey: string }) => job.coalesceKey))
        .toEqual(['order:42', 'something-else'])

      await queue.close()
    })

    test('an explicit empty key opts out of a queue-level resolver', async () => {
      const queue = createQueue<{ orderId: number }>(queueName, 'local', {
        coalesceBy: (payload) => `order:${payload.orderId}`,
      })

      await queue.enqueue({ orderId: 42 })
      await queue.enqueue({ orderId: 42 }, { coalesce: { key: '' } })

      const stored = readJson(queuePath)
      expect(stored).toHaveLength(2)
      expect(stored[1].coalesceKey).toBeUndefined()

      await queue.close()
    })

    test('an enqueue while the twin is merely waiting parks nothing', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const coalesce = { coalesce: { key: 'order-totals:42' } }
      const runs: number[] = []

      await queue.enqueue({ value: 1 }, coalesce)
      await queue.enqueue({ value: 2 }, coalesce)

      expect(readJson(queuePath)[0].coalesceNext).toBeUndefined()
      await queue.process((job) => { runs.push(job.payload.value) }, { limit: 10 })
      expect(runs).toEqual([1])
      expect(readJson(queuePath)).toEqual([])

      await queue.close()
    })

    // delayMs x coalesce, in the direction that matters: collapsing may hand a caller a run sooner
    // than it asked for, never later. Deferring an immediate enqueue behind a delayed twin would
    // leave the state it represents wrong for the length of that delay, which is the silent loss
    // this feature exists to prevent.
    test('an immediate enqueue pulls a delayed twin forward', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const coalesce = { coalesce: { key: 'order-totals:42' } }
      const runs: number[] = []

      await queue.enqueue({ value: 1 }, { ...coalesce, delayMs: 3_600_000 })
      expect(readJson(queuePath)[0].availableAt).toBeDefined()

      await queue.enqueue({ value: 2 }, coalesce)

      const stored = readJson(queuePath)
      expect(stored).toHaveLength(1)
      expect(stored[0].availableAt).toBeUndefined()
      // The payload still loses to the stored one — only the schedule moves, exactly as it does for
      // the uncoalesced fields a waiting twin already absorbs.
      expect(stored[0].payload).toEqual({ value: 1 })

      await queue.process((job) => { runs.push(job.payload.value) }, { limit: 10 })
      expect(runs).toEqual([1])

      await queue.close()
    })

    test('a delayed enqueue never pushes an earlier twin back', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const coalesce = { coalesce: { key: 'order-totals:42' } }

      await queue.enqueue({ value: 1 }, coalesce)
      const before = fs.statSync(queuePath)

      await queue.enqueue({ value: 2 }, { ...coalesce, delayMs: 3_600_000 })

      // Nothing to record, so nothing is written — the same dropped-enqueue fast path an
      // undelayed collapse takes.
      const after = fs.statSync(queuePath)
      expect(after.ino).toBe(before.ino)
      expect(after.mtimeMs).toBe(before.mtimeMs)
      expect(readJson(queuePath)[0].availableAt).toBeUndefined()

      await queue.close()
    })

    test('two delayed enqueues collapse onto the earlier of the two moments', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const coalesce = { coalesce: { key: 'order-totals:42' } }

      await queue.enqueue({ value: 1 }, { ...coalesce, delayMs: 3_600_000 })
      const late = readJson(queuePath)[0].availableAt

      await queue.enqueue({ value: 2 }, { ...coalesce, delayMs: 1_000 })

      const stored = readJson(queuePath)
      expect(stored).toHaveLength(1)
      expect(new Date(stored[0].availableAt).getTime()).toBeLessThan(new Date(late).getTime())

      await queue.close()
    })

    test('the active lease is published to disk for other processes to read', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const jobId = await queue.enqueue({ value: 1 })
      let lease: { jobIds: string[]; pid: number; host: string } | null = null

      await whileFirstJobIsRunning(queue, async () => {
        lease = readJson(activePath)
      })

      expect(lease).toMatchObject({ jobIds: [jobId], pid: process.pid, host: os.hostname() })
      // Released once the batch's closing write has removed the jobs it named.
      expect(fs.existsSync(activePath)).toBe(false)

      await queue.close()
    })

    test('publishes the initial active lease before releasing the job-selection lock', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const firstId = await queue.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:42' } })
      const secondId = await queue.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:7' } })
      const realWriteFile = fs.promises.writeFile
      let observedActiveLeaseWrite = false
      const writeFileSpy = jest.spyOn(fs.promises, 'writeFile').mockImplementation(
        async (target, content, options) => {
          if (typeof target === 'string' && path.basename(target).startsWith('active.json.')) {
            observedActiveLeaseWrite = true
            expect(fs.existsSync(lockPath)).toBe(true)
            expect(JSON.parse(String(content)).jobIds).toEqual([firstId, secondId])
          }
          return realWriteFile(target, content, options)
        },
      )

      try {
        await queue.process(() => {}, { limit: 2 })
        expect(observedActiveLeaseWrite).toBe(true)
      } finally {
        writeFileSpy.mockRestore()
        await queue.close()
      }
    })

    test('parks an enqueue for a later job whose payload was already selected into the batch', async () => {
      const consumer = createQueue<Payload>(queueName, 'local')
      const producer = createQueue<Payload>(queueName, 'local')
      const runs: number[] = []
      let releaseFirst!: () => void
      const firstMayFinish = new Promise<void>((resolve) => { releaseFirst = resolve })
      let firstStarted!: () => void
      const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve })

      await producer.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:1' } })
      await producer.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:2' } })

      const processing = consumer.process(async (job) => {
        runs.push(job.payload.value)
        if (job.payload.value === 1) {
          firstStarted()
          await firstMayFinish
        }
      }, { limit: 2 })

      try {
        await within(firstStartedPromise, 2000)
        await producer.enqueue({ value: 3 }, { coalesce: { key: 'order-totals:2' } })
      } finally {
        releaseFirst()
        await processing
      }

      expect(readJson(queuePath)).toEqual([
        expect.objectContaining({ payload: { value: 3 }, coalesceKey: 'order-totals:2' }),
      ])
      await consumer.process((job) => { runs.push(job.payload.value) }, { limit: 1 })
      expect(runs).toEqual([1, 2, 3])

      await consumer.close()
      await producer.close()
    })

    test('getJobCounts reports the running job as active rather than waiting', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      await queue.enqueue({ value: 1 })
      await queue.enqueue({ value: 2 })
      let counts: { waiting: number; active: number } | null = null

      await whileFirstJobIsRunning(queue, async () => {
        counts = await queue.getJobCounts()
      })

      expect(counts).toMatchObject({ waiting: 1, active: 1 })

      await queue.close()
    })

    test('a lease left behind by a dead process is not treated as active', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const jobId = await queue.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:42' } })
      // A pid that cannot be running: the owner died without releasing its lease.
      fs.writeFileSync(activePath, JSON.stringify({
        jobIds: [jobId],
        since: Date.now(),
        pid: 0x7ffffffe,
        host: os.hostname(),
      }), 'utf8')

      await queue.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:42' } })

      expect(readJson(queuePath)[0].coalesceNext).toBeUndefined()

      await queue.close()
    })

    test('a starting consumer clears a lease no running consumer owns', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const jobId = await queue.enqueue({ value: 1 })
      fs.writeFileSync(activePath, JSON.stringify({
        jobIds: [jobId],
        since: Date.now(),
        pid: process.pid,
        host: os.hostname(),
      }), 'utf8')

      expect((await queue.getJobCounts()).active).toBe(1)

      await queue.process(() => {}, { limit: 10 })

      expect(fs.existsSync(activePath)).toBe(false)
      expect(readJson(queuePath)).toEqual([])

      await queue.close()
    })

    test('clear and scoped removal free the key for later enqueues', async () => {
      const queue = createQueue<{ tenantId: string; value: number }>(queueName, 'local')

      const first = await queue.enqueue({ tenantId: 'tenant-1', value: 1 }, { coalesce: { key: 'order-totals:42' } })
      await queue.clear()
      const second = await queue.enqueue({ tenantId: 'tenant-1', value: 2 }, { coalesce: { key: 'order-totals:42' } })
      expect(second).not.toBe(first)

      await queue.removeQueuedJobsByScope!({ tenantId: 'tenant-1' })
      const third = await queue.enqueue({ tenantId: 'tenant-1', value: 3 }, { coalesce: { key: 'order-totals:42' } })
      expect(third).not.toBe(second)
      expect(readJson(queuePath)).toHaveLength(1)

      await queue.close()
    })

    // Deduplication exists to remove work. Rewriting queue.json on a dropped enqueue would rename
    // the file, wake the consumer's watcher for a job that does not exist, and rewrite every stored
    // job to record nothing.
    test('a dropped enqueue does not rewrite the queue file', async () => {
      const queue = createQueue<Payload>(queueName, 'local')

      await queue.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:42' } })
      const before = fs.statSync(queuePath)

      await queue.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:42' } })
      await queue.enqueue({ value: 3 }, { coalesce: { key: 'order-totals:42' } })

      const after = fs.statSync(queuePath)
      expect(after.ino).toBe(before.ino)
      expect(after.mtimeMs).toBe(before.mtimeMs)

      await queue.close()
    })

    test('an unparsable lease survives enqueue until the next worker starts', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      await queue.enqueue({ value: 1 }, { coalesce: { key: 'order-totals:42' } })
      fs.writeFileSync(activePath, 'not json at all', 'utf8')

      await expect(queue.enqueue({ value: 2 }, { coalesce: { key: 'order-totals:42' } }))
        .resolves.toEqual(expect.any(String))
      expect(fs.readFileSync(activePath, 'utf8')).toBe('not json at all')
      expect(queueLoggerError).toHaveBeenCalledWith(
        'Failed to parse the active-job lease',
        expect.objectContaining({ err: expect.any(Error) }),
      )
      await expect(queue.process(() => {}, { limit: 1 })).resolves.toMatchObject({ processed: 1, failed: 0 })
      expect(fs.existsSync(activePath)).toBe(false)
      expect(await queue.getJobCounts()).toMatchObject({ waiting: 0, active: 0, completed: 1 })

      await queue.close()
    })

    test('records written before coalescing existed still process', async () => {
      const queue = createQueue<Payload>(queueName, 'local')
      const runs: number[] = []
      fs.mkdirSync(queueDir, { recursive: true })
      fs.writeFileSync(queuePath, JSON.stringify([
        { id: 'legacy-1', payload: { value: 1 }, createdAt: new Date().toISOString() },
      ]), 'utf8')

      await queue.process((job) => { runs.push(job.payload.value) }, { limit: 10 })
      expect(runs).toEqual([1])

      await queue.close()
    })

    test('a continuous worker collapses a producer burst into one follow-up run', async () => {
      const baseDir = path.join(tmp, 'coalesce-continuous')
      const consumer = createQueue<Payload>(queueName, 'local', { baseDir, pollInterval: 20 })
      const producer = createQueue<Payload>(queueName, 'local', { baseDir })
      const coalesce = { coalesce: { key: 'order-totals:42' } }
      const runs: number[] = []

      let releaseFirst!: () => void
      const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve })
      let firstStarted!: () => void
      const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve })
      let resolveSecondRun!: (value: number) => void
      const secondRun = new Promise<number>((resolve) => { resolveSecondRun = resolve })

      try {
        await consumer.process(async (job) => {
          runs.push(job.payload.value)
          if (runs.length === 1) {
            firstStarted()
            await firstReleased
            return
          }
          resolveSecondRun(job.payload.value)
        })

        await producer.enqueue({ value: 1 }, coalesce)
        await within(firstStartedPromise, 2000)
        for (let value = 2; value <= 6; value++) {
          await producer.enqueue({ value }, coalesce)
        }
        releaseFirst()

        await expect(within(secondRun, 2000)).resolves.toBe(6)
        expect(runs).toEqual([1, 6])
      } finally {
        releaseFirst()
        await consumer.close()
        await producer.close()
      }
    })
  })
})

describe('Queue - local strategy - introspection (#3105)', () => {
  const origCwd = process.cwd()
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-'))
    process.chdir(tmp)
  })

  afterEach(() => {
    process.chdir(origCwd)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  test('getProcessingStats reports an honest empty/partial result (no completed-job store is retained)', async () => {
    const queue = createQueue('test-queue', 'local')

    const stats = await queue.getProcessingStats!()

    expect(stats).toEqual({ sampleSize: 0, fidelity: 'partial' })
  })

  test('getInFlightJobsSummary reports waiting jobs oldest-first with a non-negative ageMs, and never reads payload', async () => {
    const queue = createQueue<{ secret: string }>('test-queue', 'local')
    await queue.enqueue({ secret: 'first' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await queue.enqueue({ secret: 'second' })

    const inFlight = await queue.getInFlightJobsSummary!({ state: 'waiting', limit: 10 })

    expect(inFlight).toHaveLength(2)
    expect(inFlight[0].state).toBe('waiting')
    expect(inFlight[0].ageMs).toBeGreaterThanOrEqual(inFlight[1].ageMs!)
    expect(JSON.stringify(inFlight)).not.toContain('secret')

    await queue.close()
  })

  test('getInFlightJobsSummary clamps a client-supplied limit to the server cap', async () => {
    const queue = createQueue<{ n: number }>('test-queue', 'local')
    for (let i = 0; i < 5; i++) await queue.enqueue({ n: i })

    const inFlight = await queue.getInFlightJobsSummary!({ state: 'waiting', limit: 2 })

    expect(inFlight).toHaveLength(2)

    await queue.close()
  })

  test('getRecentJobs returns pending jobs newest-first, bounded, including the raw payload (Tier 2 only)', async () => {
    const queue = createQueue<{ secret: string }>('test-queue', 'local')
    await queue.enqueue({ secret: 'first' })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const secondId = await queue.enqueue({ secret: 'second' })

    const jobs = await queue.getRecentJobs!({ limit: 1 })

    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ id: secondId, data: { secret: 'second' } })

    await queue.close()
  })

  test('getRecentJobs resolves a single job by id', async () => {
    const queue = createQueue<{ secret: string }>('test-queue', 'local')
    await queue.enqueue({ secret: 'first' })
    const targetId = await queue.enqueue({ secret: 'target' })

    const jobs = await queue.getRecentJobs!({ id: targetId, limit: 50 })

    expect(jobs).toEqual([expect.objectContaining({ id: targetId, data: { secret: 'target' } })])

    await queue.close()
  })

  test('getRecentJobs returns an empty array for an unknown id', async () => {
    const queue = createQueue('test-queue', 'local')

    await expect(queue.getRecentJobs!({ id: 'missing', limit: 10 })).resolves.toEqual([])

    await queue.close()
  })
})

describe('Queue - local strategy - introspection state, type and bounds (#3105)', () => {
  const origCwd = process.cwd()
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-'))
    process.chdir(tmp)
  })

  afterEach(() => {
    process.chdir(origCwd)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  })

  test('waiting and delayed partition the pending jobs — no job is listed under both', async () => {
    const queue = createQueue<{ n: number }>('test-queue', 'local')
    const waitingId = await queue.enqueue({ n: 1 })
    const delayedId = await queue.enqueue({ n: 2 }, { delayMs: 60_000 })

    const waiting = await queue.getInFlightJobsSummary!({ state: 'waiting', limit: 10 })
    const delayed = await queue.getInFlightJobsSummary!({ state: 'delayed', limit: 10 })

    expect(waiting.map((job) => job.id)).toEqual([waitingId])
    expect(delayed.map((job) => job.id)).toEqual([delayedId])
    expect(delayed[0].state).toBe('delayed')

    await queue.close()
  })

  test('getRecentJobs reports each pending job under its real state and returns nothing for unretained states', async () => {
    const queue = createQueue<{ n: number }>('test-queue', 'local')
    const waitingId = await queue.enqueue({ n: 1 })
    const delayedId = await queue.enqueue({ n: 2 }, { delayMs: 60_000 })

    const all = await queue.getRecentJobs!({ limit: 10 })
    expect(all.map((job) => [job.id, job.state])).toEqual([[delayedId, 'delayed'], [waitingId, 'waiting']])
    await expect(queue.getRecentJobs!({ state: 'waiting', limit: 10 })).resolves.toEqual([
      expect.objectContaining({ id: waitingId, state: 'waiting' }),
    ])
    await expect(queue.getRecentJobs!({ state: 'delayed', limit: 10 })).resolves.toEqual([
      expect.objectContaining({ id: delayedId, state: 'delayed' }),
    ])
    for (const state of ['failed', 'completed', 'active'] as const) {
      await expect(queue.getRecentJobs!({ state, limit: 10 })).resolves.toEqual([])
    }
    // A direct id reports the actual state with no state query.
    await expect(queue.getRecentJobs!({ id: delayedId, limit: 1 })).resolves.toEqual([
      expect.objectContaining({ id: delayedId, state: 'delayed' }),
    ])

    await queue.close()
  })

  test('filters by the payload-free job type', async () => {
    const queue = createQueue<{ jobType: string }>('test-queue', 'local')
    await queue.enqueue({ jobType: 'index' })
    const purgeId = await queue.enqueue({ jobType: 'purge' })

    const waiting = await queue.getInFlightJobsSummary!({ state: 'waiting', type: 'purge', limit: 10 })
    const recent = await queue.getRecentJobs!({ type: 'purge', limit: 10 })

    expect(waiting.map((job) => [job.id, job.type])).toEqual([[purgeId, 'purge']])
    expect(recent.map((job) => job.id)).toEqual([purgeId])

    await queue.close()
  })

  test('zero and negative windows return empty without reading the queue file', async () => {
    const queue = createQueue<{ n: number }>('test-queue', 'local')
    await queue.enqueue({ n: 1 })
    const readSpy = jest.spyOn(fs.promises, 'readFile')

    await expect(queue.getInFlightJobsSummary!({ state: 'waiting', limit: 0 })).resolves.toEqual([])
    await expect(queue.getInFlightJobsSummary!({ state: 'waiting', limit: -5 })).resolves.toEqual([])
    await expect(queue.getRecentJobs!({ limit: 0 })).resolves.toEqual([])

    expect(readSpy).not.toHaveBeenCalled()
    readSpy.mockRestore()
    await queue.close()
  })

  test('refuses to scan a backlog above the bounded-work ceiling instead of reading it all', async () => {
    const queue = createQueue<{ n: number }>('test-queue', 'local')
    await queue.enqueue({ n: 1 })
    const queueFile = path.join('.mercato', 'queue', 'test-queue', 'queue.json')
    // Pad the file past the 8 MiB introspection ceiling without a valid-JSON scan being needed.
    fs.writeFileSync(queueFile, JSON.stringify([{ id: 'big', payload: { pad: 'x'.repeat(9 * 1024 * 1024) }, createdAt: new Date().toISOString() }]))
    const readSpy = jest.spyOn(fs.promises, 'readFile')

    try {
      await expect(queue.getInFlightJobsSummary!({ state: 'waiting', limit: 5 })).rejects.toBeInstanceOf(QueueIntrospectionUnavailableError)
      await expect(queue.getRecentJobs!({ limit: 5 })).rejects.toBeInstanceOf(QueueIntrospectionUnavailableError)
      expect(readSpy.mock.calls.map(([target]) => path.basename(String(target)))).not.toContain('queue.json')
    } finally {
      readSpy.mockRestore()
      await queue.close()
    }
  })

  test('reads the queue file and active lease under the same lock when introspecting', async () => {
    const queue = createQueue<{ n: number }>('test-queue', 'local')
    await queue.enqueue({ n: 1 })
    const lockDir = path.join(tmp, '.mercato', 'queue', 'test-queue', 'queue.lock')
    const seen = new Set<string>()
    const realReadFile = fs.promises.readFile
    const readFileSpy = jest.spyOn(fs.promises, 'readFile').mockImplementation(async (target, options) => {
      if (typeof target === 'string' && ['queue.json', 'active.json'].includes(path.basename(target))) {
        expect(fs.existsSync(lockDir)).toBe(true)
        seen.add(path.basename(target))
      }
      return realReadFile(target, options)
    })

    try {
      await expect(queue.getInFlightJobsSummary!({ state: 'waiting', limit: 5 })).resolves.toHaveLength(1)
      expect(seen).toEqual(new Set(['queue.json', 'active.json']))
    } finally {
      readFileSpy.mockRestore()
      await queue.close()
    }
  })
})
