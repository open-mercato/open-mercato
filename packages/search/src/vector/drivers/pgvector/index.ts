import { disposeDatabasePoolInstrumentation } from '@open-mercato/shared/lib/db/pool-instrumentation'
import {
  configureDatabasePool,
  databaseStorageMode,
  type DatabasePoolLifecycle,
} from '@open-mercato/shared/lib/db/runtime'
import { createPgVectorStoreAdapter } from '@open-mercato/vector-store-pgvector'
import {
  resolvePgVectorStorage,
  provisionPgVectorStorage,
  validatePgVectorStorage,
  type PgVectorStorageOptions,
} from './storage'
import { createPgVectorPool } from './pool'
import { reportSearchError, searchWarn } from '../../../lib/debug'
import {
  compileIndexDocFilterExists,
  compileSearchScopePredicate,
} from '../../../lib/index-doc-filter'
import { buildSearchAccessPredicate } from '../../../lib/access-restrictions'
import type { VectorDriver } from '../../types'
import type {
  SearchAccessRestriction,
  SearchIndexDocFilter,
} from '@open-mercato/shared/modules/search'

type PgPoolQueryResult<T> = { rows: T[]; rowCount?: number }
type PgPoolClient = {
  query<T = any>(text: string, params?: any[]): Promise<PgPoolQueryResult<T>>
  release(): void
}
export type PgPool = {
  connect(): Promise<PgPoolClient>
  query<T = any>(text: string, params?: any[]): Promise<PgPoolQueryResult<T>>
  end(): Promise<void>
}

export type PgVectorDriverOptions = PgVectorStorageOptions & {
  pool?: PgPool
  connectionString?: string
}

type PgVectorDriver = VectorDriver & { close(): Promise<void> }
const poolStorageKey = Symbol.for('@open-mercato/search.pgvectorPoolStorage.v1')
function poolStorage() {
  const globals = globalThis as typeof globalThis & {
    [poolStorageKey]?: WeakMap<object, { configuration: string; driver: PgVectorDriver }>
  }
  return (globals[poolStorageKey] ??= new WeakMap())
}

export function createDeferredPgVectorDriver(options: PgVectorDriverOptions): PgVectorDriver {
  resolvePgVectorStorage(options)
  if (!options.pool && !options.connectionString && !process.env.DATABASE_URL) {
    throw new Error('[vector.pgvector] DATABASE_URL is not configured')
  }

  let driver: PgVectorDriver | undefined
  let closed = false
  function active() {
    if (closed) throw new Error('[internal] Pgvector driver is closed')
    return driver ??= createPgVectorDriver(options)
  }

  return {
    id: 'pgvector',
    supportsIndexDocFilter: true,
    supportsAccessTerms: true,
    ensureReady: async () => active().ensureReady(),
    isHealthy: async () => active().isHealthy!(),
    getStatus: async () => active().getStatus!(),
    upsert: async (document) => active().upsert(document),
    delete: async (...args) => active().delete(...args),
    deleteForPrivacy: async (...args) => active().deleteForPrivacy!(...args),
    query: async (input) => active().query(input),
    getChecksum: async (...args) => active().getChecksum(...args),
    purge: async (...args) => active().purge!(...args),
    list: async (params) => active().list!(params),
    count: async (params) => active().count!(params),
    removeOrphans: async (params) => active().removeOrphans!(params),
    getTableDimension: async () => active().getTableDimension!(),
    recreateWithDimension: async (dimension) => active().recreateWithDimension!(dimension),
    async close() {
      if (closed) return
      closed = true
      await driver?.close()
    },
  }
}

export function createPgVectorDriver(opts: PgVectorDriverOptions = {}): PgVectorDriver {
  const storage = resolvePgVectorStorage(opts)
  const { tableName } = storage

  const pool: PgPool =
    opts.pool
    ?? (() => {
      const conn = opts.connectionString ?? process.env.DATABASE_URL
      if (!conn) {
        throw new Error('[vector.pgvector] DATABASE_URL is not configured')
      }
      return createPgVectorPool(conn)
    })()

  const configuration = JSON.stringify(storage.descriptor)
  const existing = poolStorage().get(pool)
  if (existing) {
    if (existing.configuration !== configuration) {
      throw new Error('[internal] Conflicting pgvector storage configuration for the same pool')
    }
    return existing.driver
  }

  let lifecycle: DatabasePoolLifecycle
  try {
    lifecycle = configureDatabasePool(pool, {
      id: `search.pgvector:${storage.schema}.${tableName}`,
      purpose: 'runtime',
      tables: storage.tables,
    })
  } catch (error) {
    disposeDatabasePoolInstrumentation(pool)
    void pool
      .end()
      .catch((cleanupError: unknown) =>
        reportSearchError('vector.pgvector', cleanupError, 'search.pool_cleanup_failed'),
      )
    throw error
  }

  let closed = false
  const closePoolAndLifecycle = async () => {
    if (closed) return
    closed = true
    try {
      await pool.end()
    } finally {
      lifecycle.dispose()
      disposeDatabasePoolInstrumentation(pool)
      poolStorage().delete(pool)
    }
  }

  const adapter = createPgVectorStoreAdapter({
    pool,
    ownsPool: false,
    storage: {
      schema: storage.schema,
      tableName: storage.tableName,
      tableIdent: storage.tableIdent,
      migrationsIdent: storage.migrationsIdent,
      dimension: storage.dimension,
      distanceMetric: storage.distanceMetric,
    },
    supportsIndexDocFilter: true,
    supportsAccessTerms: true,
    isValidateMode: () => databaseStorageMode(storage.descriptor) === 'validate',
    ensurePoolReady: async () => {
      if (closed) throw new Error('[internal] Pgvector driver is closed')
      try {
        await lifecycle.ready()
      } catch (error) {
        await closePoolAndLifecycle()
        throw error
      }
    },
    provisionStorage: async (client) => {
      await provisionPgVectorStorage(client, storage)
    },
    validateStorage: async (client) => {
      await validatePgVectorStorage(client, storage)
    },
    buildQueryClauses: async ({
      tableName: activeTableName,
      tenantId,
      nextParamIndex,
      indexDocFilter,
      accessRestrictions,
    }) => {
      const { resolveQueryIndexSearchScope, buildQueryIndexSearchScopePredicate } = await import(
        '@open-mercato/core/modules/query_index/lib/search-scope'
      )
      const scope = await resolveQueryIndexSearchScope()
      let paramCursor = nextParamIndex
      const sourceScopeClause = compileSearchScopePredicate(
        buildQueryIndexSearchScopePredicate(
          scope,
          {
            entityTypeRef: `${activeTableName}.entity_id`,
            recordIdRef: `${activeTableName}.record_id`,
            organizationIdRef: `${activeTableName}.organization_id`,
          },
          tenantId,
        ),
        paramCursor,
      )
      paramCursor += sourceScopeClause.parameters.length

      const indexDocClause = indexDocFilter
        ? compileIndexDocFilterExists(
            indexDocFilter as SearchIndexDocFilter,
            {
              entityTypeRef: `${activeTableName}.entity_id`,
              recordIdRef: `${activeTableName}.record_id`,
              tenantIdRef: `${activeTableName}.tenant_id`,
              tenantGlobalEntityTypes: scope.tenantGlobalEntityTypes,
            },
            paramCursor,
          )
        : null
      if (indexDocClause) paramCursor += indexDocClause.parameters.length

      const accessPredicate = buildSearchAccessPredicate(
        accessRestrictions as SearchAccessRestriction[] | undefined,
        {
          entityTypeRef: `${activeTableName}.entity_id`,
          recordIdRef: `${activeTableName}.record_id`,
        },
      )
      const accessClause = accessPredicate
        ? compileSearchScopePredicate(accessPredicate, paramCursor)
        : null

      return { sourceScopeClause, indexDocClause, accessClause }
    },
    onClose: closePoolAndLifecycle,
    warn: (message) => searchWarn('vector.pgvector', message),
  })

  const driver = adapter as unknown as PgVectorDriver
  poolStorage().set(pool, { configuration, driver })
  return driver
}
