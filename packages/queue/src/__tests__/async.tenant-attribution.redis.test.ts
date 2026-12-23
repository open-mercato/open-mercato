import crypto from 'node:crypto'

import { createQueue } from '../factory'
import type { QueuedJob } from '../types'

/**
 * Proves tenant attribution against a real BullMQ server: the payload tenant is stored on
 * `metadata._tenant`, survives the Redis round trip, and a job enqueued by the handler without its
 * own tenant inherits it. Skipped unless a disposable Redis is pointed at explicitly:
 *
 *   docker run -d --rm --name om-queue-test-redis -p 6579:6379 redis:7-alpine
 *   QUEUE_TEST_REDIS_URL=redis://127.0.0.1:6579/0 yarn workspace @open-mercato/queue test:redis
 */
const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

async function waitUntil(condition: () => boolean, describeExpected: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`[internal] Timed out after ${timeoutMs}ms waiting for ${describeExpected}`)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
  }
}

describeWithRedis('Queue - async strategy tenant attribution (real BullMQ)', () => {
  const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  let previousRedisUrl: string | undefined

  beforeAll(() => {
    previousRedisUrl = process.env.REDIS_URL
    process.env.REDIS_URL = redisUrl
  })

  afterAll(() => {
    if (previousRedisUrl === undefined) delete process.env.REDIS_URL
    else process.env.REDIS_URL = previousRedisUrl
  })

  it('round-trips metadata._tenant and propagates it to jobs the handler enqueues', async () => {
    const suffix = crypto.randomUUID()
    const parents = createQueue<Record<string, unknown>>(`tenant-parents-${suffix}`, 'async', { concurrency: 1 })
    const children = createQueue<Record<string, unknown>>(`tenant-children-${suffix}`, 'async', { concurrency: 1 })
    const seen: Array<QueuedJob<Record<string, unknown>>> = []

    try {
      await parents.process(async (job) => {
        seen.push(job)
        await children.enqueue({ step: 'follow-up' })
      })
      await children.process(async (job) => {
        seen.push(job)
      })
      await parents.enqueue({ tenantId })

      await waitUntil(() => seen.length === 2, 'the parent and the chained child job to run')

      expect(seen[0].payload).toEqual({ tenantId })
      expect(seen[0].metadata?._tenant).toBe(tenantId)
      expect(seen[1].payload).toEqual({ step: 'follow-up' })
      expect(seen[1].metadata?._tenant).toBe(tenantId)
    } finally {
      await parents.clear().catch(() => undefined)
      await children.clear().catch(() => undefined)
      await parents.close()
      await children.close()
    }
  })
})
