import { getQueueRedisConnectionOptions, resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { asFunction, asValue } from 'awilix'
import type { VectorDriver } from '../../vector/types'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { EmbeddingService, createPgVectorDriver, createChromaDbDriver, createQdrantDriver } from '../../vector'
import {
  closeVectorStoreProviders,
  createBindingFromCompatDriver,
  createStaticVectorStoreResolver,
  getActiveVectorStoreResolver,
  type VectorStoreResolver,
} from '../../vector/provider'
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
const VECTOR_STORE_RESOLVER_KEY = '__omSearchVectorStoreResolver__'
const VECTOR_INDEX_QUEUE_KEY = '__omSearchVectorIndexQueue__'
const FULLTEXT_INDEX_QUEUE_KEY = '__omSearchFulltextIndexQueue__'
const PG_POOL_KEY = '__omSearchVectorPgPool__'
const SHUTDOWN_KEY = '__omSearchSingletonsShutdown__'
const SEARCH_SINGLETONS_SHUTDOWN_HOOK_ID = 'search:singletons'

type SearchSingletonCache = {
  [EMBEDDING_SERVICE_KEY]?: EmbeddingService
  [VECTOR_DRIVERS_KEY]?: VectorDriver[]
  [VECTOR_STORE_RESOLVER_KEY]?: VectorStoreResolver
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

function createCompatPlaceholders(): { chromadb: VectorDriver; qdrant: VectorDriver } {
  return {
    chromadb: createChromaDbDriver(),
    qdrant: createQdrantDriver(),
  }
}

function createStockVectorStoreResolver(pool?: PgPool): {
  resolver: VectorStoreResolver
  drivers: VectorDriver[]
  primaryDriver: VectorDriver
} {
  const pgDriver = createPgVectorDriver(pool ? { pool } : {})
  try {
    const placeholders = createCompatPlaceholders()
    const defaultBinding = createBindingFromCompatDriver({
      driver: pgDriver,
      providerId: 'open-mercato/pgvector',
      label: 'PostgreSQL (pgvector)',
      packageName: '@open-mercato/vector-store-pgvector',
      qualified: true,
      describeConfigFields: (env = process.env) => [
        {
          name: 'DATABASE_URL',
          set: Boolean(env.DATABASE_URL?.trim()),
          hint: 'PostgreSQL connection string with the pgvector extension installed',
          required: true,
        },
        {
          name: 'SEARCH_PGVECTOR_SCHEMA',
          set: Boolean(env.SEARCH_PGVECTOR_SCHEMA?.trim()),
          hint: 'Optional schema for vector_search storage (defaults to public)',
          required: false,
        },
        {
          name: 'SEARCH_PGVECTOR_DIMENSION',
          set: Boolean(env.SEARCH_PGVECTOR_DIMENSION?.trim()),
          hint: 'Optional expected embedding vector dimension (defaults to 1536)',
          required: false,
        },
      ],
    })
    const resolver = createStaticVectorStoreResolver({
      defaultBinding,
      selectionMode: 'default',
      compatPlaceholders: placeholders,
    })
    return {
      resolver,
      drivers: resolver.getCompatDrivers(),
      primaryDriver: pgDriver,
    }
  } catch (error) {
    void pgDriver.close?.().catch((cleanupError: unknown) =>
      reportSearchError('SearchModule', cleanupError, 'search.pool_cleanup_failed'),
    )
    throw error
  }
}

function resolveOrCreateVectorStoreBundle(pool?: PgPool): {
  resolver: VectorStoreResolver
  drivers: VectorDriver[]
  primaryDriver: VectorDriver
  usesRuntimeProviders: boolean
} {
  const runtimeResolver = getActiveVectorStoreResolver({
    compatPlaceholders: createCompatPlaceholders(),
  })
  if (runtimeResolver) {
    return {
      resolver: runtimeResolver,
      drivers: runtimeResolver.getCompatDrivers(),
      primaryDriver: runtimeResolver.getDefaultBinding().driver,
      usesRuntimeProviders: true,
    }
  }
  const stock = createStockVectorStoreResolver(pool)
  return { ...stock, usesRuntimeProviders: false }
}

function getOrCreateSingletons(): {
  embeddingService: EmbeddingService
  resolver: VectorStoreResolver
  drivers: VectorDriver[]
  vectorIndexQueue: Queue<VectorIndexJobPayload>
  fulltextIndexQueue: Queue<FulltextIndexJobPayload>
} {
  const g = getSearchGlobals()

  if (
    g[EMBEDDING_SERVICE_KEY] &&
    g[VECTOR_DRIVERS_KEY] &&
    g[VECTOR_STORE_RESOLVER_KEY] &&
    g[VECTOR_INDEX_QUEUE_KEY] &&
    g[FULLTEXT_INDEX_QUEUE_KEY]
  ) {
    return {
      embeddingService: g[EMBEDDING_SERVICE_KEY],
      resolver: g[VECTOR_STORE_RESOLVER_KEY],
      drivers: g[VECTOR_DRIVERS_KEY],
      vectorIndexQueue: g[VECTOR_INDEX_QUEUE_KEY],
      fulltextIndexQueue: g[FULLTEXT_INDEX_QUEUE_KEY],
    }
  }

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
  const embeddingService = new EmbeddingService()

  let vectorIndexQueue: Queue<VectorIndexJobPayload> | undefined
  let fulltextIndexQueue: Queue<FulltextIndexJobPayload>
  try {
    vectorIndexQueue = createVectorIndexingQueue(queueStrategy, queueConnection)
    fulltextIndexQueue = createFulltextIndexingQueue(queueStrategy, queueConnection)
  } catch (error) {
    if (!usesRuntimeProviders) {
      void primaryDriver.close?.().catch((cleanupError: unknown) =>
        reportSearchError('SearchModule', cleanupError, 'search.pool_cleanup_failed'),
      )
    }
    void vectorIndexQueue?.close().catch((cleanupError: unknown) =>
      reportSearchError('SearchModule', cleanupError, 'search.queue_cleanup_failed'),
    )
    throw error
  }

  g[EMBEDDING_SERVICE_KEY] = embeddingService
  g[VECTOR_STORE_RESOLVER_KEY] = resolver
  g[VECTOR_DRIVERS_KEY] = drivers
  g[VECTOR_INDEX_QUEUE_KEY] = vectorIndexQueue
  g[FULLTEXT_INDEX_QUEUE_KEY] = fulltextIndexQueue

  if (!g[SHUTDOWN_KEY]) {
    const shutdown = async () => {
      const resolverToClose = g[VECTOR_STORE_RESOLVER_KEY]
      const vectorQueue = g[VECTOR_INDEX_QUEUE_KEY]
      const fulltextQueue = g[FULLTEXT_INDEX_QUEUE_KEY]
      delete g[EMBEDDING_SERVICE_KEY]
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
    }
    registerDeferredShutdownHook(SEARCH_SINGLETONS_SHUTDOWN_HOOK_ID, shutdown)
    g[SHUTDOWN_KEY] = true
  }

  return { embeddingService, resolver, drivers, vectorIndexQueue, fulltextIndexQueue }
}

/**
 * Register search module dependencies.
 *
 * This registers:
 * - vectorEmbeddingService: EmbeddingService for creating embeddings
 * - vectorStoreResolver: Shared resolver for the deployment's active vector store provider
 * - vectorDrivers: Compatibility array of vector database drivers (active default at index 0)
 * - vectorIndexQueue: Queue for vector indexing jobs
 * - fulltextIndexQueue: Queue for fulltext indexing jobs
 *
 * These are process-scoped singletons (globalThis) to avoid per-request pg.Pool
 * creation, DDL re-runs, and BullMQ/ioredis connection leaks. Disable with
 * SEARCH_DISABLE_SINGLETON_CACHE=1.
 */
export function register(container: AppContainer) {
  if (!isSingletonCacheEnabled()) {
    const { queueStrategy, queueConnection } = buildQueueOptions()

    let ownedResolver: VectorStoreResolver | undefined
    container.register({
      vectorEmbeddingService: asValue(new EmbeddingService()),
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
    })
    return
  }

  const { embeddingService, resolver, drivers, vectorIndexQueue, fulltextIndexQueue } = getOrCreateSingletons()

  container.register({
    vectorEmbeddingService: asValue(embeddingService),
    vectorStoreResolver: asValue(resolver),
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
