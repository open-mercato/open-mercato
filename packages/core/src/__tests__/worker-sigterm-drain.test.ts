const mockPools: Array<{
  ended: boolean
  end: jest.Mock
  query: jest.Mock
  connect: jest.Mock
}> = []

jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => {
    const pool = {
      ended: false,
      end: jest.fn(async () => {
        pool.ended = true
      }),
      query: jest.fn(async (sql: string) => {
        if (pool.ended) throw new Error('Cannot use a pool after calling end on the pool')
        if (sql.includes('pg_extension')) return { rows: [{ exists: true }] }
        return { rows: [] }
      }),
      connect: jest.fn(async () => {
        if (pool.ended) throw new Error('Cannot use a pool after calling end on the pool')
        return {
          query: jest.fn(async () => ({ rows: [] })),
          release: jest.fn(),
        }
      }),
    }
    mockPools.push(pool)
    return pool
  }),
}))

const createQueueMock = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createQueue: (...args: unknown[]) => createQueueMock(...args),
}))

jest.mock('@open-mercato/queue/factory', () => ({
  ...jest.requireActual('@open-mercato/queue/factory'),
  createQueue: (...args: unknown[]) => createQueueMock(...args),
  resolveQueueStrategy: () => 'local',
  resolveQueueStrategySetting: () => 'local',
  getQueueRedisConnectionOptions: () => ({ url: 'redis://localhost:6379' }),
}))

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/db/runtime'),
  configureDatabasePool: jest.fn(() => ({
    ready: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  })),
  databaseStorageMode: jest.fn(() => 'provision'),
}))

jest.mock('@open-mercato/events/index', () => jest.requireActual('../../../events/src/index'), { virtual: true })
jest.mock('@open-mercato/search', () => ({
  registerSearchModule: jest.fn(),
  createSearchDeleteSubscriber: jest.fn(),
  searchDeleteMetadata: {},
}), { virtual: true })
jest.mock('@open-mercato/search/di', () => ({ registerScopedSearchModule: jest.fn() }), { virtual: true })

import { createContainer } from 'awilix'
import { runWorker } from '@open-mercato/queue/worker'
import type { Queue } from '@open-mercato/queue'
import { createEventBus } from '@open-mercato/events/index'
import { resetDeferredShutdownForTests } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { getCachedCacheService, getCachedRateLimiterService } from '../bootstrap'
import { register as registerSearchSingletons } from '../../../search/src/modules/search/di'
import type { VectorDriver } from '../../../search/src/vector/types'

const GLOBAL_KEYS = [
  '__openMercatoEventsProducerQueues__',
  '__openMercatoEventsProducerShutdown__',
  '__openMercatoBroadcastCoalescerShutdown__',
  '__omSearchEmbeddingService__',
  '__omSearchVectorDrivers__',
  '__omSearchVectorIndexQueue__',
  '__omSearchFulltextIndexQueue__',
  '__omSearchVectorPgPool__',
  '__omSearchSingletonsShutdown__',
  '__openMercatoCacheService__',
  '__openMercatoCacheShutdown__',
  '__openMercatoRateLimiterService__',
  '__openMercatoRateLimiterShutdown__',
] as const

function clearAllGlobals(): void {
  for (const key of GLOBAL_KEYS) {
    delete (globalThis as Record<string, unknown>)[key]
  }
}

describe('worker SIGTERM graceful drain across shared Redis/PG resources (#12336)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    mockPools.length = 0
    clearAllGlobals()
    resetDeferredShutdownForTests()
    process.env = {
      ...originalEnv,
      DATABASE_URL: 'postgres://localhost/test',
      REDIS_URL: 'redis://localhost:6379',
      CACHE_STRATEGY: 'memory',
    }
    delete process.env.OM_CACHE_SINGLETON
    delete process.env.OM_EVENTS_SHARED_PRODUCER
  })

  afterEach(() => {
    process.env = originalEnv
    clearAllGlobals()
    resetDeferredShutdownForTests()
  })

  it('lets an in-flight job finish, emit a persistent event, and run a pgvector query after SIGTERM before closing shared resources', async () => {
    const order: string[] = []
    const jobStarted = Promise.withResolvers<void>()
    const releaseJob = Promise.withResolvers<void>()
    const jobFinished = Promise.withResolvers<void>()

    let eventsProducerClosed = false
    const eventsProducerQueue = {
      name: 'events',
      strategy: 'async' as const,
      enqueue: jest.fn(async () => {
        if (eventsProducerClosed) throw new Error('Connection is closed')
        return 'event-job-1'
      }),
      clear: jest.fn(async () => ({ removed: 0 })),
      close: jest.fn(async () => {
        eventsProducerClosed = true
        order.push('close:events-producer')
      }),
      process: jest.fn(),
      getJobCounts: jest.fn(),
    }

    const searchQueues: Array<{ name: string; closed: boolean; close: jest.Mock }> = []
    let registeredHandler: ((job: unknown, ctx: unknown) => Promise<void>) | undefined
    const workerQueue: Queue<unknown> = {
      name: 'orders-worker',
      strategy: 'local',
      enqueue: jest.fn(async () => 'worker-job-1'),
      process: jest.fn(async (handler) => {
        registeredHandler = handler as (job: unknown, ctx: unknown) => Promise<void>
        return { processed: 0, failed: 0 }
      }),
      clear: jest.fn(async () => ({ removed: 0 })),
      close: jest.fn(async () => {
        order.push('worker.close:start')
        await jobFinished.promise
        order.push('worker.close:done')
      }),
      getJobCounts: jest.fn(async () => ({ waiting: 0, active: 0, completed: 0, failed: 0 })),
    }

    createQueueMock.mockImplementation((queueName: string) => {
      if (queueName === 'orders-worker') return workerQueue
      if (queueName === 'events') return eventsProducerQueue
      const q = {
        name: queueName,
        strategy: 'local' as const,
        closed: false,
        enqueue: jest.fn(async () => `${queueName}-job`),
        clear: jest.fn(async () => ({ removed: 0 })),
        close: jest.fn(async () => {
          q.closed = true
          order.push(`close:${queueName}`)
        }),
        process: jest.fn(),
        getJobCounts: jest.fn(),
      }
      searchQueues.push(q)
      return q
    })

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      order.push(`exit:${code ?? 0}`)
      return undefined as never
    }) as never)

    try {
      const initialSigterm = process.listenerCount('SIGTERM')
      const container = createContainer()
      const bus = createEventBus({
        resolve: ((name: string) => name) as never,
        queueStrategy: 'async',
      })

      await runWorker({
        queueName: 'orders-worker',
        strategy: 'local',
        background: true,
        gracefulShutdown: true,
        handler: async () => {
          try {
            const cache = getCachedCacheService()
            const rateLimiter = getCachedRateLimiterService()
            expect(cache).not.toBeNull()
            expect(rateLimiter).not.toBeNull()
            cache!.close = jest.fn(async () => { order.push('close:cache') })
            jest.spyOn(rateLimiter!, 'destroy').mockImplementation(async () => {
              order.push('close:rate-limiter')
            })

            registerSearchSingletons(container as never)
            const drivers = container.resolve('vectorDrivers') as VectorDriver[]
            const pgDriver = drivers[0]

            // Prime the shared BullMQ producer before SIGTERM arrives.
            await bus.emit('orders.job.started', { id: 1 }, { persistent: true })
            await cache!.set('inflight-key', 'ok')

            jobStarted.resolve()
            await releaseJob.promise

            // Runs AFTER SIGTERM arrived: both event emit and pgvector query must succeed.
            await bus.emit('orders.job.completed', { id: 1 }, { persistent: true })
            order.push('job.emit:ok')

            const rows = await pgDriver.query({
              vector: [0.1, 0.2],
              tenantId: 'tenant-1',
              limit: 5,
            })
            expect(rows).toEqual([])
            order.push('job.pgvector:ok')

            expect(await cache!.get('inflight-key')).toBe('ok')
          } catch (error) {
            jobStarted.reject(error)
            throw error
          } finally {
            jobFinished.resolve()
          }
        },
      })

      const jobPromise = registeredHandler!({ id: 'job-1', payload: {} }, { jobId: 'job-1' })
      await jobStarted.promise

      // Trigger SIGTERM while the job is running using Node's real signal dispatch
      // (removes process.once listeners like bus.ts's broadcast coalescer before invoking).
      const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true)
      try {
        expect(process.listenerCount('SIGTERM')).toBeGreaterThan(initialSigterm)
        process.emit('SIGTERM')
        await new Promise<void>((resolve) => setImmediate(resolve))

        // No shared resource may close while the in-flight job is still draining.
        expect(eventsProducerClosed).toBe(false)
        expect(mockPools[0].ended).toBe(false)
        expect(searchQueues.every((q) => !q.closed)).toBe(true)

        // Allow the in-flight job to complete its post-SIGTERM emit and pgvector query.
        releaseJob.resolve()
        await jobPromise
        await new Promise<void>((resolve) => setImmediate(resolve))
        await new Promise<void>((resolve) => setImmediate(resolve))

        // Worker owned SIGTERM, so bus.ts must not re-raise SIGTERM during worker shutdown.
        expect(killSpy).not.toHaveBeenCalled()
      } finally {
        killSpy.mockRestore()
      }

      // Both emits succeeded on the single shared producer; all resources closed after drain.
      expect(eventsProducerQueue.enqueue).toHaveBeenCalledTimes(2)
      expect(eventsProducerClosed).toBe(true)
      expect(mockPools[0].ended).toBe(true)
      expect(searchQueues.length).toBe(2)
      expect(searchQueues.every((q) => q.closed)).toBe(true)

      const drainDoneIdx = order.indexOf('worker.close:done')
      const exitIdx = order.indexOf('exit:0')
      expect(order.indexOf('job.emit:ok')).toBeLessThan(drainDoneIdx)
      expect(order.indexOf('job.pgvector:ok')).toBeLessThan(drainDoneIdx)
      expect(order.indexOf('close:events-producer')).toBeGreaterThan(drainDoneIdx)
      expect(order.indexOf('close:cache')).toBeGreaterThan(drainDoneIdx)
      expect(order.indexOf('close:rate-limiter')).toBeGreaterThan(drainDoneIdx)
      expect(order.indexOf('close:events-producer')).toBeLessThan(exitIdx)
      expect(order.indexOf('close:cache')).toBeLessThan(exitIdx)
      expect(order.indexOf('close:rate-limiter')).toBeLessThan(exitIdx)
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      exitSpy.mockRestore()
    }
  })
})
