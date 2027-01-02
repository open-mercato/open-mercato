import { randomUUID } from 'node:crypto'
import { createQueue, type EnqueueOptions } from '@open-mercato/queue'
import { defaultElevenLabsJobEnqueuer } from '../lib/queue'

const mockEnqueue = jest.fn<Promise<string>, [Record<string, unknown>, EnqueueOptions?]>()
jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createModuleQueue: () => ({ enqueue: mockEnqueue }),
}))

const job = { tenantId: randomUUID(), organizationId: randomUUID(), conversationId: randomUUID() }
const { enqueuePostCallFallback } = defaultElevenLabsJobEnqueuer

it('coalesces outstanding client notifications separately from the later timeout', async () => {
  await enqueuePostCallFallback(job, 120_000)
  await enqueuePostCallFallback(job, 115_000, 'client')
  await enqueuePostCallFallback(job, 720_000, 'timeout')
  const [first, repeated, timeout] = mockEnqueue.mock.calls.map(([, options]) => options)
  expect(first).toEqual({ delayMs: 120_000, coalesce: { key: expect.any(String) } })
  expect(repeated?.coalesce).toEqual(first?.coalesce)
  expect(timeout?.coalesce).not.toEqual(first?.coalesce)
})

const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const testWithRedis = redisUrl ? it : it.skip

testWithRedis('accepts a repeated notification after BullMQ retains an exhausted fallback', async () => {
  const queue = createQueue<Record<string, unknown>>(`test-elevenlabs-${randomUUID()}`, 'async', {
    connection: { url: redisUrl }, attempts: 1,
  })
  mockEnqueue.mockImplementation((payload, options) => queue.enqueue(payload, options))
  const waitFor = async (state: 'failed' | 'completed') => {
    const deadline = Date.now() + 10_000
    while ((await queue.getJobCounts())[state] === 0) {
      if (Date.now() > deadline) throw new Error(`[internal] Timed out waiting for ${state} fallback`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  let attempts = 0
  try {
    await enqueuePostCallFallback(job, 0)
    await enqueuePostCallFallback(job, 0)
    expect((await queue.getJobCounts()).waiting).toBe(1)
    await queue.process(async () => {
      if (++attempts === 1) throw new Error('[internal] Remote conversation still processing')
    })
    await waitFor('failed')
    await enqueuePostCallFallback(job, 0)
    await waitFor('completed')
    expect(attempts).toBe(2)
    expect(await queue.getJobCounts()).toMatchObject({ failed: 1, completed: 1 })
  } finally {
    mockEnqueue.mockReset()
    await queue.close()
    await queue.clear()
    await queue.close()
  }
}, 30_000)
