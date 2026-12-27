const createQueueMock = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  createQueue: (...args: unknown[]) => createQueueMock(...args),
}))

jest.mock('@open-mercato/queue/factory', () => ({
  ...jest.requireActual('@open-mercato/queue/factory'),
  createQueue: (...args: unknown[]) => createQueueMock(...args),
}))

import { createEventBus } from '@open-mercato/events/index'
import { getRegisteredDefaultQueueProviderOptions } from '@open-mercato/queue/driver-runtime'
import { runWorker } from '@open-mercato/queue/worker/runner'
import { resetDeferredShutdownForTests } from '@open-mercato/shared/lib/runtime/deferred-shutdown'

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
    resetDeferredShutdownForTests()
    process.env.REDIS_URL = 'redis://localhost:6379'
    delete process.env.OM_EVENTS_SHARED_PRODUCER
  })

  afterEach(() => {
    delete process.env.REDIS_URL
    delete process.env.OM_EVENTS_SHARED_PRODUCER
    delete (globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY]
    delete (globalThis as Record<string, unknown>)[PRODUCER_SHUTDOWN_KEY]
    resetDeferredShutdownForTests()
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

  test('kill switch OM_EVENTS_SHARED_PRODUCER=0 restores per-bus producers and closes them on deferred shutdown', async () => {
    process.env.OM_EVENTS_SHARED_PRODUCER = '0'
    const { enableDeferredShutdown, runDeferredShutdownHooks } = await import('@open-mercato/shared/lib/runtime/deferred-shutdown')
    enableDeferredShutdown()
    const busA = createEventBus({ resolve, queueStrategy: 'async' })
    const busB = createEventBus({ resolve, queueStrategy: 'async' })

    await busA.emit('demo.event.happened', { id: 1 }, { persistent: true })
    await busB.emit('demo.event.happened', { id: 2 }, { persistent: true })

    expect(createQueueMock).toHaveBeenCalledTimes(2)
    expect((globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY]).toBeUndefined()

    const q0 = createQueueMock.mock.results[0].value as { close: jest.Mock }
    const q1 = createQueueMock.mock.results[1].value as { close: jest.Mock }
    expect(q0.close).not.toHaveBeenCalled()
    expect(q1.close).not.toHaveBeenCalled()

    await runDeferredShutdownHooks()
    expect(q0.close).toHaveBeenCalledTimes(1)
    expect(q1.close).toHaveBeenCalledTimes(1)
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

  test('defers closing the shared producer on SIGTERM until an in-flight worker job drains (#12336)', async () => {
    const jobStarted = Promise.withResolvers<void>()
    const releaseJob = Promise.withResolvers<void>()
    const jobFinished = Promise.withResolvers<void>()
    let closedProducer = false
    const sharedProducer = {
      id: 0,
      name: 'events',
      strategy: 'async' as const,
      enqueue: jest.fn(async () => {
        if (closedProducer) throw new Error('Connection is closed')
        return 'job-ok'
      }),
      clear: jest.fn(async () => ({ removed: 0 })),
      close: jest.fn(async () => {
        closedProducer = true
      }),
      process: jest.fn(),
      getJobCounts: jest.fn(),
    }

    let registeredHandler: ((job: unknown, ctx: unknown) => Promise<void>) | undefined
    const workerQueue = {
      name: 'events-worker',
      strategy: 'local' as const,
      enqueue: jest.fn(async () => 'worker-job'),
      process: jest.fn(async (handler) => {
        registeredHandler = handler as (job: unknown, ctx: unknown) => Promise<void>
        return { processed: 0, failed: 0 }
      }),
      clear: jest.fn(async () => ({ removed: 0 })),
      close: jest.fn(async () => {
        await jobFinished.promise
      }),
      getJobCounts: jest.fn(async () => ({ waiting: 0, active: 0, completed: 0, failed: 0 })),
    }
    createQueueMock.mockReset()
    createQueueMock.mockImplementation((queueName: string) =>
      queueName === 'events' ? sharedProducer : workerQueue,
    )

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    try {
      const initialSigterm = process.listenerCount('SIGTERM')
      const bus = createEventBus({ resolve, queueStrategy: 'async' })

      await runWorker({
        queueName: 'events-worker',
        strategy: 'local',
        background: true,
        gracefulShutdown: true,
        handler: async () => {
          // Prime the shared producer before SIGTERM.
          await bus.emit('demo.before.sigterm', { step: 1 }, { persistent: true })
          jobStarted.resolve()
          await releaseJob.promise
          // Emit again AFTER SIGTERM while the job is draining — must reuse the still-open producer.
          await bus.emit('demo.during.drain', { step: 2 }, { persistent: true })
          jobFinished.resolve()
        },
      })

      const jobPromise = registeredHandler!({ id: 'job-1', payload: {} }, { jobId: 'job-1' })
      await jobStarted.promise

      const workerSigterm = process.listeners('SIGTERM')[initialSigterm] as (() => void) | undefined
      expect(workerSigterm).toBeDefined()
      workerSigterm?.()
      await new Promise<void>((resolveTick) => setImmediate(resolveTick))

      expect(sharedProducer.close).not.toHaveBeenCalled()

      releaseJob.resolve()
      await jobPromise
      await new Promise<void>((resolveTick) => setImmediate(resolveTick))
      await new Promise<void>((resolveTick) => setImmediate(resolveTick))

      // Both emits succeeded on the single shared producer (no leaked replacement producer).
      expect(sharedProducer.enqueue).toHaveBeenCalledTimes(2)
      expect(createQueueMock.mock.calls.filter((call) => call[0] === 'events')).toHaveLength(1)
      expect(sharedProducer.close).toHaveBeenCalledTimes(1)
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      exitSpy.mockRestore()
    }
  })

  test('closes the shared producer immediately on SIGTERM in non-worker mode and preserves CLI signal re-raise', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    delete (globalThis as Record<string, unknown>).__openMercatoBroadcastCoalescerShutdown__
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true)

    try {
      const bus = createEventBus({ resolve, queueStrategy: 'async' })
      await bus.emit('demo.cli.event', { id: 1 }, { persistent: true })

      const registry = (globalThis as Record<string, unknown>)[PRODUCER_QUEUE_KEY] as Map<string, { close: jest.Mock }>
      const shared = [...registry.values()][0]

      // Both broadcast coalescer and deferred-shutdown use process.once, so firing them
      // leaves listenerCount('SIGTERM') === 0 (matching Node's once semantics) and re-raises.
      const addedListeners = process.listeners('SIGTERM').slice(initialSigterm) as Array<() => void>
      for (const listener of addedListeners) {
        process.off('SIGTERM', listener)
      }
      for (const listener of addedListeners) {
        listener()
      }
      await new Promise<void>((resolveTick) => setImmediate(resolveTick))

      expect(shared.close).toHaveBeenCalledTimes(1)
      expect(registry.size).toBe(0)
      expect((globalThis as Record<string, unknown>)[PRODUCER_SHUTDOWN_KEY]).toBeUndefined()
      expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
      if (initialSigterm === 0) {
        expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGTERM')
      }
    } finally {
      killSpy.mockRestore()
      delete (globalThis as Record<string, unknown>).__openMercatoBroadcastCoalescerShutdown__
    }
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
