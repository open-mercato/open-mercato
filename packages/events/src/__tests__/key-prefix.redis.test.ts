import crypto from 'node:crypto'
import IORedis from 'ioredis'

import { createEventBus } from '@open-mercato/events/index'
import { createQueue } from '@open-mercato/queue/factory'
import type { Queue } from '@open-mercato/queue/types'

/**
 * A persistent event emitted by one deployment must reach only the events worker of the
 * deployment sharing its `REDIS_KEY_PREFIX`. Opt-in: skipped unless QUEUE_TEST_REDIS_URL
 * points at a disposable Redis; only keys under two random test prefixes are created and
 * they are deleted in teardown.
 */
const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip
const PRODUCER_QUEUE_KEY = '__openMercatoEventsProducerQueues__'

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

async function withPrefix<T>(prefix: string, run: () => T | Promise<T>): Promise<T> {
  const previous = process.env.REDIS_KEY_PREFIX
  process.env.REDIS_KEY_PREFIX = prefix
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.REDIS_KEY_PREFIX
    else process.env.REDIS_KEY_PREFIX = previous
  }
}

describeWithRedis('Event bus - REDIS_KEY_PREFIX isolation on a shared Redis', () => {
  const runId = crypto.randomUUID().slice(0, 8)
  const prefixA = `itest-a-${runId}`
  const prefixB = `itest-b-${runId}`
  const previousQueueRedisUrl = process.env.QUEUE_REDIS_URL
  const consumers: Array<Queue<{ event: string; payload: unknown }>> = []
  let client: IORedis

  beforeAll(() => {
    process.env.QUEUE_REDIS_URL = redisUrl
    client = new IORedis(redisUrl as string, { maxRetriesPerRequest: null })
  })

  afterAll(async () => {
    await Promise.all(consumers.map((queue) => queue.close().catch(() => undefined)))
    const registry = (globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY]
    if (registry instanceof Map) {
      await Promise.all([...registry.values()].map((queue: Queue<unknown>) => queue.close().catch(() => undefined)))
      registry.clear()
    }
    const leftovers = [
      ...(await scanKeys(client, `${prefixA}:*`)),
      ...(await scanKeys(client, `${prefixB}:*`)),
    ]
    if (leftovers.length > 0) await client.del(...leftovers)
    await client.quit()
    if (previousQueueRedisUrl === undefined) delete process.env.QUEUE_REDIS_URL
    else process.env.QUEUE_REDIS_URL = previousQueueRedisUrl
  })

  it('queues a persistent event only for the events worker sharing the prefix', async () => {
    const connection = { url: redisUrl as string }
    const eventName = `itest.prefix_${runId}.emitted`
    const receivedA: string[] = []
    const receivedB: string[] = []
    const consumerA = await withPrefix(prefixA, () => createQueue<{ event: string; payload: unknown }>('events', 'async', { connection }))
    const consumerB = await withPrefix(prefixB, () => createQueue<{ event: string; payload: unknown }>('events', 'async', { connection }))
    consumers.push(consumerA, consumerB)
    await consumerB.process(async (job) => { receivedB.push(job.payload.event) })
    await consumerA.process(async (job) => { receivedA.push(job.payload.event) })

    const bus = createEventBus({ resolve: ((name: string) => name) as never, queueStrategy: 'async' })
    await withPrefix(prefixA, () => bus.emit(eventName, { id: runId }, { persistent: true }))

    await waitUntil(() => receivedA.includes(eventName), 'the itest-a events worker to receive the event')
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(receivedA).toEqual([eventName])
    expect(receivedB).toEqual([])
    expect(await client.exists(`${prefixB}:bull:events:id`)).toBe(0)
  })
})
