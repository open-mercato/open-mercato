const createQueueMock = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  createQueue: (...args: unknown[]) => createQueueMock(...args),
}))

import { createEventBus } from '@open-mercato/events/index'
import { getRegisteredDefaultQueueProviderOptions } from '@open-mercato/queue/driver-runtime'

jest.mock('@open-mercato/queue/driver-runtime', () => ({
  ...jest.requireActual('@open-mercato/queue/driver-runtime'),
  getRegisteredDefaultQueueProviderOptions: jest.fn(),
}))

const PRODUCER_QUEUE_KEY = '__openMercatoEventsProducerQueues__'
const PRODUCER_SHUTDOWN_KEY = '__openMercatoEventsProducerShutdown__'

function makeFakeQueue(id: number) {
  return {
    id,
    name: 'events',
    strategy: 'async' as const,
    enqueue: jest.fn(async () => `job-${id}`),
    clear: jest.fn(async () => ({ removed: 0 })),
    close: jest.fn(async () => {}),
    process: jest.fn(),
    getJobCounts: jest.fn(),
  }
}

describe('persistent-events producer memoization (#2959)', () => {
  const resolve = ((name: string) => name) as never

  beforeEach(() => {
    createQueueMock.mockReset()
    jest.mocked(getRegisteredDefaultQueueProviderOptions).mockReset()
    let created = 0
    createQueueMock.mockImplementation(() => makeFakeQueue(created++))
    delete (globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY]
    delete (globalThis as Record<string, unknown>)[PRODUCER_SHUTDOWN_KEY]
    process.env.REDIS_URL = 'redis://localhost:6379'
    delete process.env.OM_EVENTS_SHARED_PRODUCER
  })

  afterEach(() => {
    delete process.env.REDIS_URL
    delete process.env.OM_EVENTS_SHARED_PRODUCER
    delete (globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY]
    delete (globalThis as Record<string, unknown>)[PRODUCER_SHUTDOWN_KEY]
  })

  test('async strategy reuses a single process-wide producer across buses', async () => {
    const busA = createEventBus({ resolve, queueStrategy: 'async' })
    const busB = createEventBus({ resolve, queueStrategy: 'async' })

    await busA.emit('demo.event.happened', { id: 1 }, { persistent: true })
    await busB.emit('demo.event.happened', { id: 2 }, { persistent: true })

    // The leak fix: only one producer queue (one Redis connection) is created
    // even though two separate request-scoped buses emitted persistent events.
    expect(createQueueMock).toHaveBeenCalledTimes(1)

    const registry = (globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY] as Map<string, { enqueue: jest.Mock }>
    expect(registry.size).toBe(1)
    const shared = [...registry.values()][0]
    expect(shared.enqueue).toHaveBeenCalledTimes(2)
  })

  test('uses the registered BullMQ connection before its lazy provider loads', async () => {
    const connection = { url: 'redis://configured-queue:6379/2' }
    jest.mocked(getRegisteredDefaultQueueProviderOptions).mockReturnValueOnce({
      settings: { connection },
    })
    const bus = createEventBus({ resolve, queueStrategy: 'async' })

    await bus.emit('demo.event.happened', { id: 1 }, { persistent: true })

    expect(createQueueMock).toHaveBeenCalledWith('events', 'async', { connection })
  })

  test('kill switch OM_EVENTS_SHARED_PRODUCER=0 restores per-bus producers', async () => {
    process.env.OM_EVENTS_SHARED_PRODUCER = '0'
    const busA = createEventBus({ resolve, queueStrategy: 'async' })
    const busB = createEventBus({ resolve, queueStrategy: 'async' })

    await busA.emit('demo.event.happened', { id: 1 }, { persistent: true })
    await busB.emit('demo.event.happened', { id: 2 }, { persistent: true })

    expect(createQueueMock).toHaveBeenCalledTimes(2)
    expect((globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY]).toBeUndefined()
  })

  test('separate Redis URLs get separate producers', async () => {
    const busA = createEventBus({ resolve, queueStrategy: 'async' })
    await busA.emit('demo.event.happened', { id: 1 }, { persistent: true })

    process.env.REDIS_URL = 'redis://other-host:6379'
    const busB = createEventBus({ resolve, queueStrategy: 'async' })
    await busB.emit('demo.event.happened', { id: 2 }, { persistent: true })

    expect(createQueueMock).toHaveBeenCalledTimes(2)
    const registry = (globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY] as Map<string, unknown>
    expect(registry.size).toBe(2)
  })

  test('local strategy is not memoized (no pooled connection to share)', async () => {
    const busA = createEventBus({ resolve, queueStrategy: 'local' })
    const busB = createEventBus({ resolve, queueStrategy: 'local' })

    await busA.emit('demo.event.happened', { id: 1 }, { persistent: true })
    await busB.emit('demo.event.happened', { id: 2 }, { persistent: true })

    expect(createQueueMock).toHaveBeenCalledTimes(2)
    expect((globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY]).toBeUndefined()
  })
})

describe('persistent enqueue options', () => {
  it('forwards stable identity and timeout without changing trusted scope or inline delivery', async () => {
    const queue = makeFakeQueue(1)
    createQueueMock.mockReturnValue(queue)
    const bus = createEventBus({ queueStrategy: 'local', resolve: ((name: string) => name) as never })
    const inline = jest.fn()
    bus.on('receipt.received', inline)
    const options = { persistent: true, tenantId: 'trusted-tenant', organizationId: 'trusted-org',
      enqueue: { jobId: 'receipt-event-one', timeoutMs: 125 } }
    await bus.emit('receipt.received', { tenantId: 'payload-tenant' }, options)
    expect(inline).toHaveBeenCalledTimes(1)
    expect(inline).toHaveBeenCalledWith({ tenantId: 'payload-tenant' }, expect.objectContaining({
      tenantId: 'trusted-tenant', organizationId: 'trusted-org',
    }))
    expect(queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      event: 'receipt.received', payload: { tenantId: 'payload-tenant' }, options,
    }), options.enqueue)
  })
})
