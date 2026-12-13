import { getQueueRedisConnectionOptions, resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { asFunction, asValue } from 'awilix'
import type { VectorDriver } from '../../vector/types'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { EmbeddingService, createPgVectorDriver, createChromaDbDriver, createQdrantDriver } from '../../vector'
import { resolvePgVectorStorage } from '../../vector/drivers/pgvector/storage'
import { createPgVectorPool } from '../../vector/drivers/pgvector/pool'
import { reportSearchError } from '../../lib/debug'
import type { PgPool } from '../../vector/drivers/pgvector'
import { createVectorIndexingQueue, type VectorIndexJobPayload } from '../../queue/vector-indexing'
import { createFulltextIndexingQueue, type FulltextIndexJobPayload } from '../../queue/fulltext-indexing'
import { createEmbeddingProviderProbe } from './lib/provider-probe'
import { createSearchPrivacyHandler, type SearchPrivacyIndexerLike, type SearchPrivacyServiceLike } from './lib/privacy'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { AsyncQueueOptions, Queue } from '@open-mercato/queue'

const EMBEDDING_SERVICE_KEY = '__omSearchEmbeddingService__'
const VECTOR_DRIVERS_KEY = '__omSearchVectorDrivers__'
const VECTOR_INDEX_QUEUE_KEY = '__omSearchVectorIndexQueue__'
const FULLTEXT_INDEX_QUEUE_KEY = '__omSearchFulltextIndexQueue__'
const PG_POOL_KEY = '__omSearchVectorPgPool__'
const SHUTDOWN_KEY = '__omSearchSingletonsShutdown__'
const SEARCH_SINGLETONS_SHUTDOWN_HOOK_ID = 'search:singletons'

type SearchSingletonCache = {
  [EMBEDDING_SERVICE_KEY]?: EmbeddingService
  [VECTOR_DRIVERS_KEY]?: VectorDriver[]
  [VECTOR_INDEX_QUEUE_KEY]?: Queue<VectorIndexJobPayload>
  [FULLTEXT_INDEX_QUEUE_KEY]?: Queue<FulltextIndexJobPayload>
  [PG_POOL_KEY]?: PgPool
  [SHUTDOWN_KEY]?: boolean
}

function getSearchGlobals(): SearchSingletonCache {
  // L1: these globals are NOT cleared on HMR — module re-evaluation hits the
  // cache-hit fast-path so no new connections are opened. Restart the dev server
  // (or set SEARCH_DISABLE_SINGLETON_CACHE=1) when a clean slate is needed.
  return globalThis as unknown as SearchSingletonCache
}

function isSingletonCacheEnabled(): boolean {
  return process.env.SEARCH_DISABLE_SINGLETON_CACHE !== '1'
}

function buildQueueOptions(): {
  queueStrategy: 'local' | 'async'
  queueConnection: Pick<AsyncQueueOptions, 'connection'> | undefined
} {
  const queueStrategy = (resolveQueueStrategySetting()) as 'local' | 'async'
  const queueConnection = queueStrategy === 'async'
    ? { connection: getQueueRedisConnectionOptions() }
    : undefined
  return { queueStrategy, queueConnection }
}

function createVectorDrivers(pool?: PgPool): [ReturnType<typeof createPgVectorDriver>, VectorDriver, VectorDriver] {
  const pgDriver = createPgVectorDriver(pool ? { pool } : {})
  try {
    return [pgDriver, createChromaDbDriver(), createQdrantDriver()]
  } catch (error) {
    void pgDriver.close().catch((cleanupError: unknown) => reportSearchError('SearchModule', cleanupError, 'search.pool_cleanup_failed'))
    throw error
  }
}

function getOrCreateSingletons(): {
  embeddingService: EmbeddingService
  drivers: VectorDriver[]
  vectorIndexQueue: Queue<VectorIndexJobPayload>
  fulltextIndexQueue: Queue<FulltextIndexJobPayload>
} {
  const g = getSearchGlobals()

  if (
    g[EMBEDDING_SERVICE_KEY] &&
    g[VECTOR_DRIVERS_KEY] &&
    g[VECTOR_INDEX_QUEUE_KEY] &&
    g[FULLTEXT_INDEX_QUEUE_KEY]
  ) {
    return {
      embeddingService: g[EMBEDDING_SERVICE_KEY],
      drivers: g[VECTOR_DRIVERS_KEY],
      vectorIndexQueue: g[VECTOR_INDEX_QUEUE_KEY],
      fulltextIndexQueue: g[FULLTEXT_INDEX_QUEUE_KEY],
    }
  }

  resolvePgVectorStorage()
  const { queueStrategy, queueConnection } = buildQueueOptions()
  const embeddingService = new EmbeddingService()

  let pgPool: PgPool | undefined
  const dbUrl = process.env.DATABASE_URL
  if (dbUrl) {
    pgPool = createPgVectorPool(dbUrl)
    g[PG_POOL_KEY] = pgPool
  }

  const drivers = createVectorDrivers(pgPool)
  const pgDriver = drivers[0]
  let vectorIndexQueue: Queue<VectorIndexJobPayload> | undefined
  let fulltextIndexQueue: Queue<FulltextIndexJobPayload>
  try {
    vectorIndexQueue = createVectorIndexingQueue(queueStrategy, queueConnection)
    fulltextIndexQueue = createFulltextIndexingQueue(queueStrategy, queueConnection)
  } catch (error) {
    void pgDriver.close().catch((cleanupError: unknown) => reportSearchError('SearchModule', cleanupError, 'search.pool_cleanup_failed'))
    void vectorIndexQueue?.close().catch((cleanupError: unknown) => reportSearchError('SearchModule', cleanupError, 'search.queue_cleanup_failed'))
    throw error
  }

  g[EMBEDDING_SERVICE_KEY] = embeddingService
  g[VECTOR_DRIVERS_KEY] = drivers
  g[VECTOR_INDEX_QUEUE_KEY] = vectorIndexQueue
  g[FULLTEXT_INDEX_QUEUE_KEY] = fulltextIndexQueue

  if (!g[SHUTDOWN_KEY]) {
    const shutdown = async () => {
      // L2: chromadb/qdrant drivers use stateless HTTP clients — no persistent
      // connection to close. Only the pg.Pool and BullMQ queues need teardown.
      const driversToClose = g[VECTOR_DRIVERS_KEY] ?? []
      const vectorQueue = g[VECTOR_INDEX_QUEUE_KEY]
      const fulltextQueue = g[FULLTEXT_INDEX_QUEUE_KEY]
      delete g[EMBEDDING_SERVICE_KEY]
      delete g[VECTOR_DRIVERS_KEY]
      delete g[VECTOR_INDEX_QUEUE_KEY]
      delete g[FULLTEXT_INDEX_QUEUE_KEY]
      delete g[PG_POOL_KEY]
      delete g[SHUTDOWN_KEY]
      const closeSafely = (closeFn: (() => Promise<void> | void) | undefined): Promise<void> => {
        if (!closeFn) return Promise.resolve()
        try {
          return Promise.resolve(closeFn()).catch(() => {})
        } catch {
          return Promise.resolve()
        }
      }
      await Promise.allSettled([
        ...driversToClose.map((driver) => closeSafely(driver.close ? () => driver.close!() : undefined)),
        closeSafely(vectorQueue ? () => vectorQueue.close() : undefined),
        closeSafely(fulltextQueue ? () => fulltextQueue.close() : undefined),
      ])
    }
    registerDeferredShutdownHook(SEARCH_SINGLETONS_SHUTDOWN_HOOK_ID, shutdown)
    g[SHUTDOWN_KEY] = true
  }

  return { embeddingService, drivers, vectorIndexQueue, fulltextIndexQueue }
}

/**
 * Register search module dependencies.
 *
 * This registers:
 * - vectorEmbeddingService: EmbeddingService for creating embeddings
 * - vectorDrivers: Array of vector database drivers (pgvector, chromadb, qdrant)
 * - vectorIndexQueue: Queue for vector indexing jobs
 * - fulltextIndexQueue: Queue for fulltext indexing jobs
 *
 * These four are process-scoped singletons (globalThis) to avoid per-request pg.Pool
 * creation, DDL re-runs, and BullMQ/ioredis connection leaks. Disable with
 * SEARCH_DISABLE_SINGLETON_CACHE=1.
 *
 * Note: VectorIndexService is no longer registered here. Use SearchIndexer instead,
 * which is registered in the main search module DI (packages/search/src/di.ts).
 */
export function register(container: AppContainer) {
  if (!isSingletonCacheEnabled()) {
    const { queueStrategy, queueConnection } = buildQueueOptions()

    container.register({
      vectorEmbeddingService: asValue(new EmbeddingService()),
      vectorDrivers: asFunction(() => createVectorDrivers()).singleton().disposer(async (drivers) => {
        await Promise.all(drivers.map((driver) => driver.close?.()))
      }),
      vectorIndexQueue: asFunction(() => createVectorIndexingQueue(queueStrategy, queueConnection)).singleton().disposer((queue) => queue.close()),
      fulltextIndexQueue: asFunction(() => createFulltextIndexingQueue(queueStrategy, queueConnection)).singleton().disposer((queue) => queue.close()),
      searchPrivacyHandler: asScopedService((scope) =>
        createSearchPrivacyHandler({
          searchService: tryResolve<SearchPrivacyServiceLike>(scope, 'searchService'),
          searchIndexer: tryResolve<SearchPrivacyIndexerLike>(scope, 'searchIndexer'),
        }),
      ),
    })
    return
  }

  const { embeddingService, drivers, vectorIndexQueue, fulltextIndexQueue } = getOrCreateSingletons()

  container.register({
    vectorEmbeddingService: asValue(embeddingService),
    vectorDrivers: asValue(drivers),
    vectorIndexQueue: asValue(vectorIndexQueue),
    fulltextIndexQueue: asValue(fulltextIndexQueue),
    embeddingProviderProbe: asScopedService(createEmbeddingProviderProbe),
    searchPrivacyHandler: asScopedService((scope) =>
      createSearchPrivacyHandler({
        searchService: tryResolve<SearchPrivacyServiceLike>(scope, 'searchService'),
        searchIndexer: tryResolve<SearchPrivacyIndexerLike>(scope, 'searchIndexer'),
      }),
    ),
  })
}

defineProcessDiRegistrar(register)
