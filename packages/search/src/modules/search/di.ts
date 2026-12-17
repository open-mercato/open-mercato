import { asValue } from 'awilix'
import { createPgVectorPool } from '../../vector/drivers/pgvector/pool'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { getRedisUrlOrThrow } from '@open-mercato/shared/lib/redis/connection'
import { EmbeddingService, createPgVectorDriver, createChromaDbDriver, createQdrantDriver } from '../../vector'
import type { PgPool } from '../../vector/drivers/pgvector'
import { createVectorIndexingQueue, type VectorIndexJobPayload } from '../../queue/vector-indexing'
import { createFulltextIndexingQueue, type FulltextIndexJobPayload } from '../../queue/fulltext-indexing'
import { createEmbeddingProviderProbe } from './lib/provider-probe'
import type { Queue } from '@open-mercato/queue'

const VECTOR_DRIVERS_KEY = '__omSearchVectorDrivers__'
const VECTOR_INDEX_QUEUE_KEY = '__omSearchVectorIndexQueue__'
const FULLTEXT_INDEX_QUEUE_KEY = '__omSearchFulltextIndexQueue__'
const PG_POOL_KEY = '__omSearchVectorPgPool__'
const SHUTDOWN_KEY = '__omSearchSingletonsShutdown__'

type SearchSingletonCache = {
<<<<<<< HEAD
  [EMBEDDING_SERVICE_KEY]?: EmbeddingService
  [VECTOR_DRIVERS_KEY]?: ReturnType<typeof createPgVectorDriver>[]
=======
  [VECTOR_DRIVERS_KEY]?: VectorDriver[]
  [VECTOR_STORE_RESOLVER_KEY]?: VectorStoreResolver
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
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
  queueConnection: { connection: { url: string } } | undefined
} {
  const queueStrategy = (process.env.QUEUE_STRATEGY || 'local') as 'local' | 'async'
  const queueConnection = queueStrategy === 'async'
    ? { connection: { url: getRedisUrlOrThrow('QUEUE') } }
    : undefined
  return { queueStrategy, queueConnection }
}

function getOrCreateSingletons(): {
<<<<<<< HEAD
  embeddingService: EmbeddingService
  drivers: ReturnType<typeof createPgVectorDriver>[]
=======
  resolver: VectorStoreResolver
  drivers: VectorDriver[]
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
  vectorIndexQueue: Queue<VectorIndexJobPayload>
  fulltextIndexQueue: Queue<FulltextIndexJobPayload>
} {
  const g = getSearchGlobals()

  if (
    g[VECTOR_DRIVERS_KEY] &&
    g[VECTOR_INDEX_QUEUE_KEY] &&
    g[FULLTEXT_INDEX_QUEUE_KEY]
  ) {
    return {
<<<<<<< HEAD
      embeddingService: g[EMBEDDING_SERVICE_KEY],
=======
      resolver: g[VECTOR_STORE_RESOLVER_KEY],
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
      drivers: g[VECTOR_DRIVERS_KEY],
      vectorIndexQueue: g[VECTOR_INDEX_QUEUE_KEY],
      fulltextIndexQueue: g[FULLTEXT_INDEX_QUEUE_KEY],
    }
  }

<<<<<<< HEAD
  const embeddingService = new EmbeddingService()
=======
  const runtimeResolver = getActiveVectorStoreResolver({
    compatPlaceholders: createCompatPlaceholders(),
  })

  let resolver: VectorStoreResolver
  let drivers: VectorDriver[]
  let primaryDriver: VectorDriver
  let usesRuntimeProviders = false

  if (runtimeResolver) {
    resolver = runtimeResolver
    drivers = runtimeResolver.getCompatDrivers()
    primaryDriver = runtimeResolver.getDefaultBinding().driver
    usesRuntimeProviders = true
  } else {
    resolvePgVectorStorage()
    let pgPool: PgPool | undefined
    const dbUrl = process.env.DATABASE_URL
    if (dbUrl) {
      pgPool = createPgVectorPool(dbUrl)
      g[PG_POOL_KEY] = pgPool
    }
    const stock = createStockVectorStoreResolver(pgPool)
    resolver = stock.resolver
    drivers = stock.drivers
    primaryDriver = stock.primaryDriver
  }

  const { queueStrategy, queueConnection } = buildQueueOptions()
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))

  // Create the pgvector pool separately so we can close it in the shutdown hook
  let pgPool: PgPool | undefined
  const dbUrl = process.env.DATABASE_URL
  if (dbUrl) {
    pgPool = createPgVectorPool(dbUrl)
    g[PG_POOL_KEY] = pgPool
  }

<<<<<<< HEAD
  const drivers = [
    createPgVectorDriver(pgPool ? { pool: pgPool } : {}),
    createChromaDbDriver(),
    createQdrantDriver(),
  ]

  const { queueStrategy, queueConnection } = buildQueueOptions()

  const vectorIndexQueue: Queue<VectorIndexJobPayload> = createVectorIndexingQueue(
    queueStrategy,
    queueConnection,
  )

  const fulltextIndexQueue: Queue<FulltextIndexJobPayload> = createFulltextIndexingQueue(
    queueStrategy,
    queueConnection,
  )

  g[EMBEDDING_SERVICE_KEY] = embeddingService
=======
  g[VECTOR_STORE_RESOLVER_KEY] = resolver
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
  g[VECTOR_DRIVERS_KEY] = drivers
  g[VECTOR_INDEX_QUEUE_KEY] = vectorIndexQueue
  g[FULLTEXT_INDEX_QUEUE_KEY] = fulltextIndexQueue

  if (!g[SHUTDOWN_KEY]) {
<<<<<<< HEAD
    const shutdown = () => {
      // L2: chromadb/qdrant drivers use stateless HTTP clients — no persistent
      // connection to close. Only the pg.Pool and BullMQ queues need teardown.
      g[PG_POOL_KEY]?.end().catch(() => {})
      g[VECTOR_INDEX_QUEUE_KEY]?.close().catch(() => {})
      g[FULLTEXT_INDEX_QUEUE_KEY]?.close().catch(() => {})
=======
    const shutdown = async () => {
      const resolverToClose = g[VECTOR_STORE_RESOLVER_KEY]
      const vectorQueue = g[VECTOR_INDEX_QUEUE_KEY]
      const fulltextQueue = g[FULLTEXT_INDEX_QUEUE_KEY]
      delete g[VECTOR_STORE_RESOLVER_KEY]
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
        closeSafely(!usesRuntimeProviders && resolverToClose ? () => resolverToClose.close() : undefined),
        closeSafely(() => closeVectorStoreProviders()),
        closeSafely(vectorQueue ? () => vectorQueue.close() : undefined),
        closeSafely(fulltextQueue ? () => fulltextQueue.close() : undefined),
      ])
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
    }
    process.once('SIGTERM', shutdown)
    process.once('SIGINT', shutdown)
    g[SHUTDOWN_KEY] = true
  }

<<<<<<< HEAD
  return { embeddingService, drivers, vectorIndexQueue, fulltextIndexQueue }
=======
  return { resolver, drivers, vectorIndexQueue, fulltextIndexQueue }
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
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
<<<<<<< HEAD
 * These four are process-scoped singletons (globalThis) to avoid per-request pg.Pool
=======
 * Drivers and queues are process-scoped singletons (globalThis) to avoid per-request pg.Pool
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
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
<<<<<<< HEAD
      vectorEmbeddingService: asValue(new EmbeddingService()),
      vectorDrivers: asValue([
        createPgVectorDriver(),
        createChromaDbDriver(),
        createQdrantDriver(),
      ]),
      vectorIndexQueue: asValue(createVectorIndexingQueue(queueStrategy, queueConnection)),
      fulltextIndexQueue: asValue(createFulltextIndexingQueue(queueStrategy, queueConnection)),
=======
      vectorEmbeddingService: asScopedService(() => new EmbeddingService()),
      vectorStoreResolver: asFunction(() => {
        const bundle = resolveOrCreateVectorStoreBundle()
        if (bundle.usesRuntimeProviders) {
          registerDeferredShutdownHook('search:vector-providers', closeVectorStoreProviders)
        } else {
          ownedResolver = bundle.resolver
        }
        return bundle.resolver
      })
        .singleton()
        .disposer(async (resolver) => {
          if (resolver === ownedResolver) await resolver.close()
        }),
      vectorDrivers: asFunction(({ vectorStoreResolver }: { vectorStoreResolver: VectorStoreResolver }) =>
        vectorStoreResolver.getCompatDrivers(),
      )
        .proxy()
        .singleton(),
      vectorIndexQueue: asFunction(() => createVectorIndexingQueue(queueStrategy, queueConnection))
        .singleton()
        .disposer((queue) => queue.close()),
      fulltextIndexQueue: asFunction(() => createFulltextIndexingQueue(queueStrategy, queueConnection))
        .singleton()
        .disposer((queue) => queue.close()),
      embeddingProviderProbe: asScopedService(createEmbeddingProviderProbe),
      searchPrivacyHandler: asScopedService((scope) =>
        createSearchPrivacyHandler({
          searchService: tryResolve<SearchPrivacyServiceLike>(scope, 'searchService'),
          searchIndexer: tryResolve<SearchPrivacyIndexerLike>(scope, 'searchIndexer'),
        }),
      ),
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
    })
    return
  }

<<<<<<< HEAD
  const { embeddingService, drivers, vectorIndexQueue, fulltextIndexQueue } = getOrCreateSingletons()

  container.register({
    vectorEmbeddingService: asValue(embeddingService),
=======
  const { resolver, drivers, vectorIndexQueue, fulltextIndexQueue } = getOrCreateSingletons()

  container.register({
    vectorEmbeddingService: asScopedService(() => new EmbeddingService()),
    vectorStoreResolver: asValue(resolver),
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
    vectorDrivers: asValue(drivers),
    vectorIndexQueue: asValue(vectorIndexQueue),
    fulltextIndexQueue: asValue(fulltextIndexQueue),
    embeddingProviderProbe: asValue(createEmbeddingProviderProbe(container)),
  })
}
