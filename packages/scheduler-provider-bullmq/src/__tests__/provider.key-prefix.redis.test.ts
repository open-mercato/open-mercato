import { randomUUID } from 'node:crypto'
import { Queue, Worker } from 'bullmq'
import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'
import { resolveQueueRedisConnection } from '@open-mercato/queue/factory'
import { openCompatBullmqQueue } from '@open-mercato/scheduler/modules/scheduler/lib/triggerProviderOps'
import { createBullmqTriggerProvider } from '../index.js'

const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

describeWithRedis('BullMQ scheduler trigger prefix parity', () => {
  it('delivers native recurrence to the configured worker and exposes it to compatibility readers', async () => {
    const previousEnv = process.env
    const queueName = `scheduler-prefix-${randomUUID()}`
    const scheduleId = randomUUID()
    process.env = { ...previousEnv, REDIS_KEY_PREFIX: 'scheduler-parity', QUEUE_REDIS_URL: redisUrl }
    const connection = resolveQueueRedisConnection()
    const options = bullMQOptions({ connection })
    const queue = new Queue(queueName, options)
    const defaultQueue = new Queue(queueName, bullMQOptions({ connection }, {}))
    const provider = createBullmqTriggerProvider({ queueName })
    const worker = new Worker(queueName, async () => undefined, { ...options, autorun: false })
    const compatQueue = await openCompatBullmqQueue(queueName)

    try {
      const completed = new Promise<string>((resolve, reject) => {
        worker.once('completed', (job) => resolve(job.name))
        worker.once('error', reject)
      })
      await provider.reconcile({
        kind: 'upsert',
        schedule: {
          scheduleId,
          scopeType: 'system',
          tenantId: null,
          organizationId: null,
          triggerRevision: 1,
          scheduleType: 'interval',
          scheduleValue: '1m',
          timezone: 'UTC',
          nextRunAt: null,
        },
      })
      expect(await compatQueue.getJobScheduler?.(`schedule-${scheduleId}`)).toBeTruthy()
      expect(await defaultQueue.getJobScheduler(`schedule-${scheduleId}`)).toBeUndefined()
      const [delayedJob] = await queue.getDelayed()
      if (delayedJob) await delayedJob.promote()
      const completion = Promise.race([completed, worker.run()])
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const jobName = await Promise.race([
          completion,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('[internal] Prefixed worker did not receive the recurrence')), 8000)
          }),
        ])
        expect(jobName).toBe(`schedule-${scheduleId}`)
      } finally {
        if (timer) clearTimeout(timer)
      }
    } finally {
      process.env = previousEnv
      await Promise.allSettled([worker.close(), compatQueue.close(), provider.close()])
      try {
        await Promise.all([queue.obliterate({ force: true }), defaultQueue.obliterate({ force: true })])
      } finally {
        await Promise.allSettled([queue.close(), defaultQueue.close()])
      }
    }
  }, 20_000)
})
