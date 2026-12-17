import crypto from 'node:crypto'
import { Queue as BullQueue } from 'bullmq'
import IORedis from 'ioredis'
import { bullMQOptions } from '../bullmqOptions'
import { createQueue } from '../factory'
import { pruneFailedQueues } from '../prune-failed'
import { ABANDONED_JOB_REASONS, discoverAsyncQueuesWithFailedJobs } from '../strategies/async'
import { parseRedisUrl } from '@open-mercato/shared/lib/redis/connection'
import { resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'

/**
 * Real-Redis integration suite for WP7 Phase 6 failed-job retention.
 *
 * Skips unless QUEUE_TEST_REDIS_URL points at a disposable Redis server:
 *
 *   docker run -d --rm --name om-queue-test-redis -p 6579:6379 redis:7-alpine
 *   QUEUE_TEST_REDIS_URL=redis://127.0.0.1:6579/0 yarn workspace @open-mercato/queue test:redis
 *
 * Every test uses a unique fixture queue name and obliterates it in `finally`.
 */
const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

async function waitUntil(
  condition: () => Promise<boolean> | boolean,
  describeExpected: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`[internal] Timed out after ${timeoutMs}ms waiting for ${describeExpected}`)
    }
    await new Promise((resolve) => { setTimeout(resolve, 25) })
  }
}

function createGate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

/**
 * Backdates a real failed BullMQ job's `finishedOn` hash field and `:failed` ZSET score
 * in Redis so retention cutoffs are exercised deterministically without sleeping days.
 */
async function backdateFailedJobInRedis(
  client: IORedis,
  queueName: string,
  jobId: string,
  finishedOnMs: number,
  options?: { failedReason?: string; prefix?: string },
): Promise<void> {
  const prefix = options?.prefix ?? 'bull'
  const jobKey = `${prefix}:${queueName}:${jobId}`
  const failedKey = `${prefix}:${queueName}:failed`

  await client.hset(jobKey, 'finishedOn', String(finishedOnMs))
  if (options?.failedReason !== undefined) {
    await client.hset(jobKey, 'failedReason', options.failedReason)
  }
  await client.zadd(failedKey, String(finishedOnMs), jobId)
}

describeWithRedis('Queue - async failed-job retention (real BullMQ + Redis)', () => {
  let previousRedisUrl: string | undefined
  let previousRetentionHours: string | undefined
  let previousKeyPrefix: string | undefined
  let redisClient: IORedis

  beforeAll(() => {
    previousRedisUrl = process.env.REDIS_URL
    process.env.REDIS_URL = redisUrl
    redisClient = new IORedis(redisUrl as string, { maxRetriesPerRequest: null })
  })

  afterAll(async () => {
    await redisClient.quit()
    if (previousRedisUrl === undefined) delete process.env.REDIS_URL
    else process.env.REDIS_URL = previousRedisUrl
  })

  beforeEach(() => {
    previousRetentionHours = process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    previousKeyPrefix = process.env.REDIS_KEY_PREFIX
    delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    delete process.env.REDIS_KEY_PREFIX
    resetRetentionWindowWarnings()
  })

  afterEach(() => {
    if (previousRetentionHours === undefined) delete process.env.QUEUE_FAILED_JOB_RETENTION_HOURS
    else process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = previousRetentionHours
    if (previousKeyPrefix === undefined) delete process.env.REDIS_KEY_PREFIX
    else process.env.REDIS_KEY_PREFIX = previousKeyPrefix
  })

  it('removes old failed jobs, preserves young, unacknowledged abandoned, waiting, delayed, and active jobs, and runs without a worker', async () => {
    const queueName = `queue-failed-ret-${crypto.randomUUID()}`
    const connection = parseRedisUrl(redisUrl!)
    const rawQueue = new BullQueue(queueName, bullMQOptions({ connection }))
    const producer = createQueue<{ label: string }>(queueName, 'async', { attempts: 1 })
    const setupWorker = createQueue<{ label: string }>(queueName, 'async', { attempts: 1, concurrency: 2 })
    const activeGate = createGate()
    let activeJobStarted = false

    try {
      // Seed four failed jobs using a temporary worker (then close it so standalone pruning runs with NO worker).
      let failedCount = 0
      await setupWorker.process(async (job) => {
        if (job.payload.label.startsWith('fail-')) {
          failedCount += 1
          throw new Error(`simulated failure: ${job.payload.label}`)
        }
      })

      const oldNormalId = await producer.enqueue({ label: 'fail-old-normal' }, { jobId: 'fail-old-normal' })
      const youngNormalId = await producer.enqueue({ label: 'fail-young-normal' }, { jobId: 'fail-young-normal' })
      const oldUnackedAbandonedId = await producer.enqueue({ label: 'fail-old-unacked' }, { jobId: 'fail-old-unacked' })
      const oldAckedAbandonedId = await producer.enqueue({ label: 'fail-old-acked' }, { jobId: 'fail-old-acked' })

      await waitUntil(async () => {
        const counts = await producer.getJobCounts()
        return failedCount >= 4 && counts.failed === 4
      }, 'all 4 fixture jobs to enter the failed set')

      await setupWorker.close()

      // Verify newly enqueued jobs carry the default age + count removeOnFail policy.
      const storedOldJob = await rawQueue.getJob(oldNormalId)
      expect(storedOldJob?.opts.removeOnFail).toEqual({ age: 168 * 3600, count: 1000 })

      // Mark oldAckedAbandoned as acknowledged (as onJobAbandoned does after reporting).
      const ackedJob = await rawQueue.getJob(oldAckedAbandonedId)
      expect(ackedJob).toBeDefined()
      await ackedJob!.updateData({
        ...ackedJob!.data,
        metadata: { ...(ackedJob!.data.metadata ?? {}), abandonReportedAt: '2026-12-01T00:00:00.000Z' },
      })

      const nowMs = Date.now()
      const oldTs = nowMs - 200 * 3_600_000
      const youngTs = nowMs - 2 * 3_600_000

      await backdateFailedJobInRedis(redisClient, queueName, oldNormalId, oldTs)
      await backdateFailedJobInRedis(redisClient, queueName, youngNormalId, youngTs)
      await backdateFailedJobInRedis(redisClient, queueName, oldUnackedAbandonedId, oldTs, {
        failedReason: ABANDONED_JOB_REASONS[0],
      })
      await backdateFailedJobInRedis(redisClient, queueName, oldAckedAbandonedId, oldTs, {
        failedReason: ABANDONED_JOB_REASONS[0],
      })

      // Also enqueue pending (waiting) and delayed (retryable-like) jobs while NO worker is running.
      const waitingId = await producer.enqueue({ label: 'waiting-job' }, { jobId: 'waiting-job' })
      const delayedId = await producer.enqueue({ label: 'delayed-job' }, { jobId: 'delayed-job', delayMs: 60_000 })

      // 1) Dry-run via standalone pruneFailedQueues (NO worker running) must remove nothing.
      const dryRunReport = await pruneFailedQueues({
        queueName,
        strategy: 'async',
        dryRun: true,
      })
      expect(dryRunReport.totalEligible).toBe(2)
      expect(dryRunReport.totalRemoved).toBe(0)
      expect(dryRunReport.totalSkippedUnacknowledgedAbandoned).toBe(1)
      expect(await rawQueue.getJob(oldNormalId)).toBeDefined()

      // 2) Real run via standalone pruneFailedQueues (NO worker running) removes only old normal + old acked abandoned.
      const pruneReport = await pruneFailedQueues({
        queueName,
        strategy: 'async',
      })
      expect(pruneReport.totalEligible).toBe(2)
      expect(pruneReport.totalRemoved).toBe(2)
      expect(pruneReport.totalSkippedUnacknowledgedAbandoned).toBe(1)

      expect(await rawQueue.getJob(oldNormalId)).toBeUndefined()
      expect(await rawQueue.getJob(oldAckedAbandonedId)).toBeUndefined()
      expect(await rawQueue.getJob(youngNormalId)).toBeDefined()
      expect(await rawQueue.getJob(oldUnackedAbandonedId)).toBeDefined()
      expect(await rawQueue.getJob(waitingId)).toBeDefined()
      expect(await rawQueue.getJob(delayedId)).toBeDefined()

      // 3) Verify an in-flight active job is also preserved while pruning runs.
      const activeWorker = createQueue<{ label: string }>(queueName, 'async', { concurrency: 1 })
      try {
        await activeWorker.process(async (job) => {
          if (job.payload.label === 'waiting-job') {
            activeJobStarted = true
            await activeGate.wait
          }
        })
        await waitUntil(() => activeJobStarted, 'active job to enter handler')

        const whileActiveReport = await pruneFailedQueues({ queueName, strategy: 'async' })
        expect(whileActiveReport.totalRemoved).toBe(0)
        expect(await (await rawQueue.getJob(waitingId))?.getState()).toBe('active')
        expect(await rawQueue.getJob(delayedId)).toBeDefined()
      } finally {
        activeGate.open()
        await activeWorker.close()
      }
    } finally {
      activeGate.open()
      await setupWorker.close()
      await producer.clear()
      await producer.close()
      await rawQueue.close()
    }
  }, 60_000)

  it('keeps count-only retention (1000) and skips age pruning when QUEUE_FAILED_JOB_RETENTION_HOURS=0', async () => {
    process.env.QUEUE_FAILED_JOB_RETENTION_HOURS = '0'
    const queueName = `queue-failed-zero-${crypto.randomUUID()}`
    const connection = parseRedisUrl(redisUrl!)
    const rawQueue = new BullQueue(queueName, bullMQOptions({ connection }))
    const producer = createQueue<{ label: string }>(queueName, 'async', { attempts: 1 })
    const worker = createQueue<{ label: string }>(queueName, 'async', { attempts: 1 })

    try {
      await worker.process(async () => {
        throw new Error('forced failure')
      })

      const jobId = await producer.enqueue({ label: 'zero-mode-old' }, { jobId: 'zero-mode-old' })
      await waitUntil(async () => (await producer.getJobCounts()).failed === 1, 'job to fail')
      await worker.close()

      const stored = await rawQueue.getJob(jobId)
      expect(stored?.opts.removeOnFail).toBe(1000)

      await backdateFailedJobInRedis(redisClient, queueName, jobId, Date.now() - 500 * 3_600_000)

      const report = await pruneFailedQueues({ queueName, strategy: 'async' })
      expect(report.retentionHours).toBeNull()
      expect(report.totalRemoved).toBe(0)
      expect(await rawQueue.getJob(jobId)).toBeDefined()
    } finally {
      await worker.close()
      await producer.clear()
      await producer.close()
      await rawQueue.close()
    }
  }, 60_000)

  it('discovers retired/quiet queues via --all under REDIS_KEY_PREFIX without a worker and runs worker startup sweep', async () => {
    const keyPrefix = `om-ret-${crypto.randomUUID().slice(0, 8)}`
    process.env.REDIS_KEY_PREFIX = keyPrefix
    const bullPrefix = `${keyPrefix}:bull`

    const retiredQueueName = `retired-queue-${crypto.randomUUID().slice(0, 8)}`
    const startupQueueName = `startup-queue-${crypto.randomUUID().slice(0, 8)}`
    const connection = parseRedisUrl(redisUrl!)

    const rawRetired = new BullQueue(retiredQueueName, bullMQOptions({ connection }))
    const rawStartup = new BullQueue(startupQueueName, bullMQOptions({ connection }))
    const retiredProducer = createQueue<{ tag: string }>(retiredQueueName, 'async', { attempts: 1 })
    const retiredSeeder = createQueue<{ tag: string }>(retiredQueueName, 'async', { attempts: 1 })
    const startupProducer = createQueue<{ tag: string }>(startupQueueName, 'async', { attempts: 1 })
    const startupSeeder = createQueue<{ tag: string }>(startupQueueName, 'async', { attempts: 1 })
    const startupWorker = createQueue<{ tag: string }>(startupQueueName, 'async', { attempts: 1 })

    try {
      await retiredSeeder.process(async () => { throw new Error('retired fail') })
      const retiredOldId = await retiredProducer.enqueue({ tag: 'retired-old' }, { jobId: 'retired-old' })
      await waitUntil(async () => (await retiredProducer.getJobCounts()).failed === 1, 'retired job to fail')
      await retiredSeeder.close()

      await startupSeeder.process(async () => { throw new Error('startup fail') })
      const startupOldId = await startupProducer.enqueue({ tag: 'startup-old' }, { jobId: 'startup-old' })
      const startupYoungId = await startupProducer.enqueue({ tag: 'startup-young' }, { jobId: 'startup-young' })
      await waitUntil(async () => (await startupProducer.getJobCounts()).failed === 2, 'startup jobs to fail')
      await startupSeeder.close()

      const oldTs = Date.now() - 250 * 3_600_000
      const youngTs = Date.now() - 1 * 3_600_000
      await backdateFailedJobInRedis(redisClient, retiredQueueName, retiredOldId, oldTs, { prefix: bullPrefix })
      await backdateFailedJobInRedis(redisClient, startupQueueName, startupOldId, oldTs, { prefix: bullPrefix })
      await backdateFailedJobInRedis(redisClient, startupQueueName, startupYoungId, youngTs, { prefix: bullPrefix })

      // Verify Redis SCAN discovery finds both queues under our isolated prefix without writing discovery keys.
      const discovered = await discoverAsyncQueuesWithFailedJobs()
      expect(discovered).toEqual(expect.arrayContaining([retiredQueueName, startupQueueName]))
      expect(await redisClient.keys(`${bullPrefix}:__om_prune_discovery__:*`)).toEqual([])

      // Standalone --all (with empty knownQueueNames and NO worker running) reaches the retired queue.
      const retiredOnlyReport = await pruneFailedQueues({
        all: true,
        strategy: 'async',
        knownQueueNames: [],
        dryRun: true,
      })
      expect(retiredOnlyReport.queues.map((entry) => entry.queue)).toEqual(
        expect.arrayContaining([retiredQueueName, startupQueueName]),
      )

      // Prune ONLY retired queue via --queue, leaving startupQueue for worker startup sweep test.
      const retiredPrune = await pruneFailedQueues({ queueName: retiredQueueName, strategy: 'async' })
      expect(retiredPrune.totalRemoved).toBe(1)
      expect(await rawRetired.getJob(retiredOldId)).toBeUndefined()

      // Starting a worker on startupQueue automatically runs the startup failed-job sweep.
      await startupWorker.process(async () => {})
      await waitUntil(async () => (await rawStartup.getJob(startupOldId)) === undefined, 'startup sweep to prune old failed job')
      expect(await rawStartup.getJob(startupYoungId)).toBeDefined()
    } finally {
      await startupWorker.close()
      await retiredSeeder.close()
      await startupSeeder.close()
      await retiredProducer.clear()
      await retiredProducer.close()
      await startupProducer.clear()
      await startupProducer.close()
      await rawRetired.close()
      await rawStartup.close()
    }
  }, 60_000)
})
