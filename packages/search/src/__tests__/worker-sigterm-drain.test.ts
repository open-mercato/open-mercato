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
        if (sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX') || sql.includes('INSERT INTO')) {
          return { rows: [] }
        }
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

const mockVectorQueues: Array<{ closed: boolean; close: jest.Mock }> = []
const mockFulltextQueues: Array<{ closed: boolean; close: jest.Mock }> = []

jest.mock('../queue/vector-indexing', () => ({
  createVectorIndexingQueue: jest.fn().mockImplementation(() => {
    const q = {
      name: 'vector-indexing',
      strategy: 'local',
      closed: false,
      enqueue: jest.fn(async () => {
        if (q.closed) throw new Error('Connection is closed')
        return 'vec-job-1'
      }),
      close: jest.fn(async () => {
        q.closed = true
      }),
    }
    mockVectorQueues.push(q)
    return q
  }),
}))

jest.mock('../queue/fulltext-indexing', () => ({
  createFulltextIndexingQueue: jest.fn().mockImplementation(() => {
    const q = {
      name: 'fulltext-indexing',
      strategy: 'local',
      closed: false,
      enqueue: jest.fn(async () => {
        if (q.closed) throw new Error('Connection is closed')
        return 'ft-job-1'
      }),
      close: jest.fn(async () => {
        q.closed = true
      }),
    }
    mockFulltextQueues.push(q)
    return q
  }),
}))

jest.mock('../vector/drivers/pgvector/storage', () => ({
  resolvePgVectorStorage: jest.fn(() => ({
    schema: 'public',
    tableName: 'vector_search',
    tableIdent: '"public"."vector_search"',
    migrationsIdent: '"public"."vector_search_migrations"',
    tables: ['vector_search'],
    descriptor: { schema: 'public', tableName: 'vector_search' },
  })),
  provisionPgVectorStorage: jest.fn(async () => {}),
  validatePgVectorStorage: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/db/runtime'),
  configureDatabasePool: jest.fn(() => ({
    ready: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  })),
  databaseStorageMode: jest.fn(() => 'provision'),
}))

jest.mock('../vector/drivers/chromadb', () => ({
  createChromaDbDriver: jest.fn(() => ({ id: 'chromadb' })),
}))

jest.mock('../vector/drivers/qdrant', () => ({
  createQdrantDriver: jest.fn(() => ({ id: 'qdrant' })),
}))

jest.mock('@open-mercato/queue/factory', () => ({
  createQueue: jest.fn(),
  resolveQueueStrategy: () => 'local',
  resolveQueueStrategySetting: () => 'local',
  getQueueRedisConnectionOptions: () => ({ url: 'redis://localhost:6379' }),
}))

import { createContainer } from 'awilix'
import { createQueue } from '@open-mercato/queue/factory'
import { runWorker } from '@open-mercato/queue/worker/runner'
import type { Queue } from '@open-mercato/queue'
import { resetDeferredShutdownForTests } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { register } from '../modules/search/di'
import type { VectorDriver } from '../vector/types'

const SINGLETON_KEYS = [
  '__omSearchEmbeddingService__',
  '__omSearchVectorDrivers__',
  '__omSearchVectorIndexQueue__',
  '__omSearchFulltextIndexQueue__',
  '__omSearchVectorPgPool__',
  '__omSearchSingletonsShutdown__',
] as const

function clearSingletonGlobals() {
  for (const key of SINGLETON_KEYS) {
    delete (globalThis as Record<string, unknown>)[key]
  }
}

function makeMockContainer() {
  return createContainer()
}

describe('search DI singletons under worker SIGTERM drain (#12336)', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    mockPools.length = 0
    mockVectorQueues.length = 0
    mockFulltextQueues.length = 0
    clearSingletonGlobals()
    resetDeferredShutdownForTests()
    process.env = { ...originalEnv, DATABASE_URL: 'postgres://localhost/test' }
  })

  afterEach(() => {
    process.env = originalEnv
    clearSingletonGlobals()
    resetDeferredShutdownForTests()
  })

  it('keeps pgvector pool and indexing queues open until the in-flight worker job drains, then closes and clears globals', async () => {
    const order: string[] = []
    const jobStarted = Promise.withResolvers<void>()
    const releaseJob = Promise.withResolvers<void>()
    const jobFinished = Promise.withResolvers<void>()

    const container = makeMockContainer()
    let registeredHandler: ((job: unknown, ctx: unknown) => Promise<void>) | undefined

    const fakeWorkerQueue: Queue<unknown> = {
      name: 'vector-indexing',
      strategy: 'local',
      enqueue: jest.fn(async () => 'id'),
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
    jest.mocked(createQueue).mockReturnValueOnce(fakeWorkerQueue)

    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      order.push(`exit:${code ?? 0}`)
      return undefined as never
    }) as never)

    try {
      const initialSigterm = process.listenerCount('SIGTERM')
      await runWorker({
        queueName: 'vector-indexing',
        background: true,
        gracefulShutdown: true,
        handler: async () => {
          try {
            register(container as never)
            const drivers = container.resolve('vectorDrivers') as VectorDriver[]
            const pgDriver = drivers[0]
            jobStarted.resolve()
            await releaseJob.promise
            // Runs AFTER SIGTERM arrived — must still succeed against the open pgvector pool.
            const rows = await pgDriver.query({
              vector: [0.1, 0.2],
              tenantId: 'tenant-1',
              limit: 5,
            })
            expect(rows).toEqual([])
            order.push('job.pgvector_query:ok')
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

      // Trigger SIGTERM while the job is mid-execution.
      const workerSigterm = process.listeners('SIGTERM')[initialSigterm] as (() => void) | undefined
      expect(workerSigterm).toBeDefined()
      workerSigterm?.()
      await new Promise<void>((resolve) => setImmediate(resolve))

      // Resources must still be open while the job drains.
      expect(mockPools[0].ended).toBe(false)
      expect(mockVectorQueues[0].closed).toBe(false)
      expect(mockFulltextQueues[0].closed).toBe(false)

      // Let the in-flight job finish its pgvector query.
      releaseJob.resolve()
      await jobPromise
      await new Promise<void>((resolve) => setImmediate(resolve))
      await new Promise<void>((resolve) => setImmediate(resolve))

      // Resources are closed AFTER the job finishes and BEFORE process.exit(0).
      expect(mockPools[0].ended).toBe(true)
      expect(mockVectorQueues[0].closed).toBe(true)
      expect(mockFulltextQueues[0].closed).toBe(true)
      expect(order).toEqual([
        'worker.close:start',
        'job.pgvector_query:ok',
        'worker.close:done',
        'exit:0',
      ])

      // Closed references are cleared from globalThis.
      for (const key of SINGLETON_KEYS) {
        expect((globalThis as Record<string, unknown>)[key]).toBeUndefined()
      }
    } finally {
      exitSpy.mockRestore()
    }
  })

  it('closes search singletons immediately on SIGTERM in non-worker (web/CLI) mode', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    const container = makeMockContainer()
    register(container as never)

    expect(mockPools[0].ended).toBe(false)
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)

    const listener = process.listeners('SIGTERM')[initialSigterm] as (() => void) | undefined
    if (listener) process.off('SIGTERM', listener)
    listener?.()
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(mockPools[0].ended).toBe(true)
    expect(mockVectorQueues[0].closed).toBe(true)
    expect(mockFulltextQueues[0].closed).toBe(true)
    for (const key of SINGLETON_KEYS) {
      expect((globalThis as Record<string, unknown>)[key]).toBeUndefined()
    }
  })
})
