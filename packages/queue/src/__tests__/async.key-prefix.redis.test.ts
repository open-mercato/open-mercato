import crypto from 'node:crypto'
import IORedis from 'ioredis'

import { createQueue } from '../factory'
import type { Queue } from '../types'

/**
 * Two deployments sharing one Redis must not see each other's jobs once each sets its own
 * `REDIS_KEY_PREFIX`. Opt-in like `async.coalescing.redis.test.ts`: skipped unless
 * QUEUE_TEST_REDIS_URL points at a disposable Redis. Only keys under the two random test
 * prefixes are created and they are deleted in teardown.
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

async function scanKeys(client: IORedis, pattern: string): Promise<string[]> {
  const keys: string[] = []
  let cursor = '0'
  do {
    const [next, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 500)
    cursor = next
    keys.push(...batch)
  } while (cursor !== '0')
  return keys
}

function withPrefix<T>(prefix: string, create: () => T): T {
  const previous = process.env.REDIS_KEY_PREFIX
  process.env.REDIS_KEY_PREFIX = prefix
  try {
    return create()
  } finally {
    if (previous === undefined) delete process.env.REDIS_KEY_PREFIX
    else process.env.REDIS_KEY_PREFIX = previous
  }
}

describeWithRedis('Queue - REDIS_KEY_PREFIX isolation on a shared Redis', () => {
  const runId = crypto.randomUUID().slice(0, 8)
  const prefixA = `itest-a-${runId}`
  const prefixB = `itest-b-${runId}`
  const connection = { url: redisUrl as string }
  const queues: Array<Queue<unknown>> = []
  let client: IORedis

  beforeAll(() => {
    client = new IORedis(redisUrl as string, { maxRetriesPerRequest: null })
  })

  afterEach(async () => {
    await Promise.all(queues.splice(0).map((queue) => queue.close().catch(() => undefined)))
  })

  afterAll(async () => {
    const leftovers = [
      ...(await scanKeys(client, `${prefixA}:*`)),
      ...(await scanKeys(client, `${prefixB}:*`)),
    ]
    if (leftovers.length > 0) await client.del(...leftovers)
    await client.quit()
  })

  function track<T>(queue: Queue<T>): Queue<T> {
    queues.push(queue as Queue<unknown>)
    return queue
  }

  it('delivers a job only to the worker sharing its prefix', async () => {
    const queueName = `itest-generic-${runId}`
    const producerA = track(withPrefix(prefixA, () => createQueue<{ value: string }>(queueName, 'async', { connection })))
    const consumerA = track(withPrefix(prefixA, () => createQueue<{ value: string }>(queueName, 'async', { connection })))
    const consumerB = track(withPrefix(prefixB, () => createQueue<{ value: string }>(queueName, 'async', { connection })))
    const receivedA: string[] = []
    const receivedB: string[] = []
    await consumerB.process(async (job) => { receivedB.push(job.payload.value) })
    await consumerA.process(async (job) => { receivedA.push(job.payload.value) })

    await producerA.enqueue({ value: 'for-a' })

    await waitUntil(() => receivedA.length === 1, 'the itest-a worker to process the job')
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(receivedA).toEqual(['for-a'])
    expect(receivedB).toEqual([])
    expect(await client.exists(`${prefixA}:bull:${queueName}:id`)).toBe(1)
    expect(await client.exists(`${prefixB}:bull:${queueName}:id`)).toBe(0)
    expect(await scanKeys(client, `bull:${queueName}:*`)).toEqual([])
  })

  it('stores scheduler-execution jobs only under the producing prefix', async () => {
    const producerA = track(withPrefix(prefixA, () => createQueue<{ scheduleId: string }>('scheduler-execution', 'async', { connection })))
    await producerA.enqueue({ scheduleId: `itest-${runId}` }, { delayMs: 60_000 })

    expect(await scanKeys(client, `${prefixA}:bull:scheduler-execution:*`)).not.toEqual([])
    expect(await scanKeys(client, `${prefixB}:bull:scheduler-execution:*`)).toEqual([])
  })
})
