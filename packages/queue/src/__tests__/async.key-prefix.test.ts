import { createQueue } from '../factory'
import { bullMQOptions, getBullMQPrefix } from '../index'
import { queueDriver, __resetPendingProbeBullMQCache } from '@open-mercato/queue-provider-bullmq'

const probeAsyncQueue = queueDriver.probe

const queueCtor = jest.fn()
const workerCtor = jest.fn()

jest.mock('bullmq', () => {
  class MockQueue {
    constructor(name: string, opts: unknown) {
      queueCtor(name, opts)
    }
    add = jest.fn(async () => ({ id: 'bull-job-id' }))
    close = jest.fn(async () => {})
    getJobCounts = jest.fn(async () => ({ waiting: 0, delayed: 0, active: 0 }))
  }
  class MockWorker {
    constructor(name: string, processor: unknown, opts: unknown) {
      workerCtor(name, processor, opts)
    }
    on = jest.fn()
    close = jest.fn(async () => {})
  }
  return { Queue: MockQueue, Worker: MockWorker }
})

const connection = { url: 'redis://127.0.0.1:6379/0' }

describe('Queue - REDIS_KEY_PREFIX', () => {
  const originalPrefix = process.env.REDIS_KEY_PREFIX

  beforeEach(() => {
    jest.clearAllMocks()
    __resetPendingProbeBullMQCache()
    delete process.env.REDIS_KEY_PREFIX
  })

  afterAll(() => {
    if (originalPrefix === undefined) delete process.env.REDIS_KEY_PREFIX
    else process.env.REDIS_KEY_PREFIX = originalPrefix
  })

  it('leaves BullMQ options untouched when the prefix is unset', async () => {
    const queue = createQueue('prefix-unset', 'async', { connection })
    await queue.enqueue({})
    await queue.process(async () => {})
    await probeAsyncQueue('prefix-unset', { connection })

    for (const [, opts] of [...queueCtor.mock.calls]) {
      expect(opts).not.toHaveProperty('prefix')
    }
    expect(workerCtor.mock.calls[0][2]).not.toHaveProperty('prefix')
    expect(getBullMQPrefix({})).toBeUndefined()
    const base = { connection }
    expect(bullMQOptions(base, {})).toBe(base)
  })

  it('passes the namespaced prefix to every BullMQ constructor when set', async () => {
    process.env.REDIS_KEY_PREFIX = 'om-stg'
    const queue = createQueue('prefix-set', 'async', { connection })
    await queue.enqueue({})
    await queue.process(async () => {})
    await probeAsyncQueue('prefix-set', { connection })

    expect(queueCtor).toHaveBeenCalledTimes(2)
    for (const [, opts] of queueCtor.mock.calls) {
      expect(opts).toEqual(expect.objectContaining({ prefix: 'om-stg:bull' }))
    }
    expect(workerCtor.mock.calls[0][2]).toEqual(expect.objectContaining({ prefix: 'om-stg:bull' }))
  })

  it('passes a Redis Cluster hash-tag prefix through verbatim', () => {
    expect(getBullMQPrefix({ REDIS_KEY_PREFIX: '{om-prod}' })).toBe('{om-prod}:bull')
    expect(bullMQOptions({ connection }, { REDIS_KEY_PREFIX: '{om-prod}:' })).toEqual({ connection, prefix: '{om-prod}:bull' })
  })

  it('captures the prefix when the queue is created', async () => {
    process.env.REDIS_KEY_PREFIX = 'first'
    const queue = createQueue('prefix-captured', 'async', { connection })
    process.env.REDIS_KEY_PREFIX = 'second'
    await queue.enqueue({})
    expect(queueCtor.mock.calls[0][1]).toEqual(expect.objectContaining({ prefix: 'first:bull' }))
  })
})
