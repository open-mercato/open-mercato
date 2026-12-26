import { resolveConfiguredResultFilter } from './lib/result-visibility'
import { resolveEntityIndexStrategies } from './lib/entity-strategy-policy'
import { asValue, type AwilixContainer } from 'awilix'
import { asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import type { Kysely } from 'kysely'
import type { FullTextSearchDriver } from './fulltext/types'
import { SearchService } from './service'
import {
  TokenSearchStrategy,
  type TokenStrategyReadDatabase,
  type TokenStrategyWriteDatabase,
} from './strategies/token.strategy'
import { VectorSearchStrategy, type EmbeddingService } from './strategies/vector.strategy'
import { FullTextSearchStrategy } from './strategies/fulltext.strategy'
import { createFulltextDriver } from './fulltext/drivers'
import { SearchIndexer } from './indexer/search-indexer'
import type {
  SearchStrategy,
  ResultMergeConfig,
  SearchModuleConfig,
  SearchFieldPolicy,
  SearchEntityConfig,
  PresenterEnricherFn,
} from './types'
import type { VectorDriver } from './vector/types'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { SearchStrategyId } from '@open-mercato/shared/modules/search'
import type { Queue } from '@open-mercato/queue'
import type { FulltextIndexJobPayload } from './queue/fulltext-indexing'
import type { VectorIndexJobPayload } from './queue/vector-indexing'
import type { EncryptionMapEntry } from './lib/field-policy'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
<<<<<<< HEAD
import { createPresenterEnricher } from './lib/presenter-enricher'
import { createEncryptionMapResolver } from './lib/encryption-map-resolver'
=======
import { createPresenterEnricher, type PresenterEnricherDatabase } from './lib/presenter-enricher'
import { createEncryptionMapResolver, type EncryptionMapsDatabase } from './lib/encryption-map-resolver'
import { resolveFulltextEncryptionPolicy } from './lib/fulltext-encryption'
>>>>>>> 0c535e44b2 (fix(db): repair read-replica routing for CRUD, search, and RLS recovery (#13663))
import {
  createEncryptedCustomFieldKeysResolver,
  type CustomFieldDefinitionsDatabase,
  type EncryptedCustomFieldKeysResolver,
} from './lib/encrypted-custom-field-resolver'
import { reportSearchError } from './lib/debug'
import { runOutsideReadRouting } from '@open-mercato/shared/lib/db/read-routing'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import {
  ACCESS_SCOPE_FIELD_HOOK_DI_KEY,
  ACCESS_SCOPE_QUERY_HOOK_DI_KEY,
  type AccessScopeFieldHook,
  type AccessScopeQueryHook,
} from '@open-mercato/shared/lib/access/types'

export { createEncryptionMapResolver } from './lib/encryption-map-resolver'
export {
  createEncryptedCustomFieldKeysResolver,
  type EncryptedCustomFieldKeysResolver,
} from './lib/encrypted-custom-field-resolver'

type KyselyEntityManager = {
  getKysely<Database>(options?: { type?: 'read' | 'write' }): Kysely<Database>
}

function assertKyselyEntityManager(em: unknown): KyselyEntityManager {
  if (!em || typeof (em as { getKysely?: unknown }).getKysely !== 'function') {
    throw new Error('EntityManager does not expose getKysely()')
  }
  return em as KyselyEntityManager
}

function resolveReadKysely<Database>(em: KyselyEntityManager): Kysely<Database> {
  return em.getKysely<Database>({ type: 'read' })
}

function createLazyEncryptionMapResolver(em: KyselyEntityManager): (entityId: EntityId) => Promise<EncryptionMapEntry[]> {
  return (entityId) =>
    // Encryption maps always read from the primary without pinning a read-replica scope.
    createEncryptionMapResolver(runOutsideReadRouting(() => em.getKysely<EncryptionMapsDatabase>()))(entityId)
}

function createLazyEncryptedCustomFieldKeysResolver(em: KyselyEntityManager): EncryptedCustomFieldKeysResolver {
  return (...args) => createEncryptedCustomFieldKeysResolver(em.getKysely<CustomFieldDefinitionsDatabase>())(...args)
}

const FULLTEXT_DRIVER_KEY = '__omSearchFulltextDriver__'

type SearchModuleGlobals = {
  [FULLTEXT_DRIVER_KEY]?: FullTextSearchDriver
}

type GenerationFulltextDriverCache = SearchModuleGlobals & {
  fieldPolicyResolver: (entityId: EntityId) => SearchFieldPolicy | undefined
}

function getSearchModuleGlobals(): SearchModuleGlobals {
  return globalThis as unknown as SearchModuleGlobals
}

/**
 * Check if encrypted fields should be excluded from search indexing.
 * Controlled by SEARCH_EXCLUDE_ENCRYPTED_FIELDS environment variable.
 * Default: false (index all fields including decrypted data)
 */
function shouldExcludeEncryptedFields(): boolean {
  const raw = (process.env.SEARCH_EXCLUDE_ENCRYPTED_FIELDS ?? '').toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

function createUnavailableEncryptedCustomFieldKeysResolver(): EncryptedCustomFieldKeysResolver {
  return async () => {
    throw new Error('[internal] Custom-field definitions are unavailable; refusing to index potentially encrypted custom fields')
  }
}

function createUnavailableEncryptionMapResolver(): (entityId: EntityId) => Promise<EncryptionMapEntry[]> {
  return async () => {
    throw new Error('[internal] Encryption map lookup is unavailable; refusing to index potentially encrypted fields')
  }
}

/**
 * Optional registration: an Awilix container answers through `hasRegistration`, so a registered
 * service that fails to construct still throws; minimal containers without it resolve or yield null.
 */
function resolveOptional<T>(container: SearchContainer, name: string): T | null {
  const registry = container as SearchContainer & { hasRegistration?: (registrationName: string) => boolean }
  if (typeof registry.hasRegistration === 'function') {
    return registry.hasRegistration(name) ? container.resolve<T>(name) ?? null : null
  }
  try {
    return container.resolve<T>(name) ?? null
  } catch {
    return null
  }
}

/**
 * Container interface - minimal subset needed for registration.
 */
export interface SearchContainer {
  resolve<T = unknown>(name: string): T
  register(registrations: Record<string, unknown>): void
}

/**
 * Configuration options for search module registration.
 */
export type SearchModuleOptions = {
  /** Override default strategies to use */
  defaultStrategies?: SearchStrategyId[]
  /** Override merge configuration */
  mergeConfig?: ResultMergeConfig
  /** Skip token strategy registration */
  skipTokens?: boolean
  /** Skip vector strategy registration */
  skipVector?: boolean
  /** Skip fulltext strategy registration */
  skipFulltext?: boolean
  /** Module configurations (from generated/search.generated.ts) */
  moduleConfigs?: SearchModuleConfig[]
}

/**
 * Register the search module in the DI container.
 *
 * This creates and registers:
 * - SearchService instance
 * - All configured search strategies
 *
 * @param container - Awilix container
 * @param options - Optional configuration overrides
 */
export function registerSearchModule(
  container: SearchContainer,
  options?: SearchModuleOptions,
): void {
  const services = createSearchServices(container, options)
  container.register({
    searchService: asValue(services.searchService),
    searchStrategies: asValue(services.searchStrategies),
    searchIndexer: asValue(services.searchIndexer),
  })
}

export function registerScopedSearchModule(root: AwilixContainer, options?: SearchModuleOptions): void {
  const fieldPolicies = new Map<EntityId, SearchFieldPolicy | undefined>()
  for (const moduleConfig of options?.moduleConfigs ?? []) {
    for (const entityConfig of moduleConfig.entities) {
      if (entityConfig.enabled !== false) fieldPolicies.set(entityConfig.entityId as EntityId, entityConfig.fieldPolicy)
    }
  }
  const fulltextDriverCache: GenerationFulltextDriverCache = {
    fieldPolicyResolver: (entityId) => fieldPolicies.get(entityId),
  }
  const instances = new WeakMap<AwilixContainer, ReturnType<typeof createSearchServices>>()
  const resolveServices = (caller: AwilixContainer) => {
    let services = instances.get(caller)
    if (!services) {
      services = createSearchServices(caller, options, false, fulltextDriverCache)
      instances.set(caller, services)
    }
    return services
  }
  root.register({
    searchService: asScopedService((caller) => resolveServices(caller).searchService),
    searchStrategies: asScopedService((caller) => resolveServices(caller).searchStrategies),
    searchIndexer: asScopedService((caller) => resolveServices(caller).searchIndexer),
  })
}

function createSearchServices(
  container: SearchContainer,
  options?: SearchModuleOptions,
  cacheFulltextDriver = true,
  generationFulltextDriverCache?: GenerationFulltextDriverCache,
) {
  const moduleConfigs = (options?.moduleConfigs ?? []).map((moduleConfig) => ({
    ...moduleConfig,
    entities: moduleConfig.entities.map((entityConfig) => {
      const buildSource = entityConfig.buildSource
      return buildSource
        ? { ...entityConfig, buildSource: (ctx: Parameters<typeof buildSource>[0]) => buildSource.call(entityConfig, { ...ctx, container }) }
        : entityConfig
    }),
  }))
  // Resolve encryption service for decrypting presenter data
  let encryptionService: TenantDataEncryptionService | null = null
  try {
    encryptionService = container.resolve<TenantDataEncryptionService>('tenantEncryptionService')
  } catch {
    // Encryption service not available, presenters won't be decrypted
  }

  let kmsService: KmsService | null = null
  try {
    kmsService = container.resolve<KmsService>('kmsService')
  } catch {
    // KMS service not available in this container
  }

  const strategies: SearchStrategy[] = []

  // Token strategy (always available unless explicitly skipped)
  if (!options?.skipTokens) {
    try {
      const em = assertKyselyEntityManager(container.resolve<unknown>('em'))
      strategies.push(new TokenSearchStrategy(() => em.getKysely<TokenStrategyWriteDatabase>(), {
        encryptionService,
        kmsService,
        readDb: () => resolveReadKysely<TokenStrategyReadDatabase>(em),
      }))
    } catch {
      // Kysely not available via em, skipping TokenSearchStrategy
    }
  }

  // Vector strategy (requires embedding service and driver)
  // Note: We register even if not currently available - availability is checked at search time
  // via isAvailable(). The embedding config may be loaded later from the database.
  if (!options?.skipVector) {
    try {
      const embeddingService = container.resolve<EmbeddingService>('vectorEmbeddingService')
      const drivers = container.resolve<VectorDriver[]>('vectorDrivers')
      const primaryDriver = drivers?.[0]

      if (embeddingService && primaryDriver) {
        strategies.push(new VectorSearchStrategy(embeddingService, primaryDriver, { encryptionService }))
      }
    } catch {
      // Vector module not available, skipping VectorSearchStrategy
    }
  }

  // Build entity config map for field policy resolution
  const entityConfigMap = new Map<EntityId, SearchEntityConfig>()
  for (const moduleConfig of moduleConfigs) {
    for (const entityConfig of moduleConfig.entities) {
      if (entityConfig.enabled !== false) {
        entityConfigMap.set(entityConfig.entityId as EntityId, entityConfig)
      }
    }
  }

  // Fulltext strategy (requires driver configuration, e.g., MEILISEARCH_HOST)
<<<<<<< HEAD
  if (!options?.skipFulltext) {
    const excludeEncrypted = shouldExcludeEncryptedFields()
=======
  if (!options?.skipFulltext && options?.fulltextProvider) {
    const { driver, definition } = options.fulltextProvider
    let encryptionMapResolver: ((entityId: EntityId) => Promise<EncryptionMapEntry[]>) | undefined
    if (resolveFulltextEncryptionPolicy().value) {
      try {
        const em = assertKyselyEntityManager(container.resolve<EntityManager>('em'))
        encryptionMapResolver = createLazyEncryptionMapResolver(em)
      } catch (error) {
        reportSearchError('SearchModule', error, 'search.encryption_map_resolver_unavailable')
        encryptionMapResolver = createUnavailableEncryptionMapResolver()
      }
    }
    strategies.push(new FullTextSearchStrategy(driver, {
      fieldPolicyResolver: (entityId) => entityConfigMap.get(entityId)?.fieldPolicy,
      encryptionMapResolver,
    }, definition.capabilities, options.fulltextProvider.probe))
  } else if (!options?.skipFulltext && options?.fulltextProvider === undefined) {
    const excludeEncrypted = resolveFulltextEncryptionPolicy().value
>>>>>>> 0c535e44b2 (fix(db): repair read-replica routing for CRUD, search, and RLS recovery (#13663))
    const singletonCacheEnabled = (cacheFulltextDriver || !!generationFulltextDriverCache)
      && process.env.SEARCH_DISABLE_SINGLETON_CACHE !== '1'
    const g = generationFulltextDriverCache ?? getSearchModuleGlobals()

    // The fulltext driver is safe to memoize only when SEARCH_EXCLUDE_ENCRYPTED_FIELDS is
    // OFF — in that case the driver holds no request-scoped Kysely reference. When the flag
    // is ON the encryptionMapResolver captures a per-request db handle and must stay
    // per-request to avoid cross-request data leaks.
    const canMemoize = singletonCacheEnabled && !excludeEncrypted

    let fulltextDriver: FullTextSearchDriver | null = canMemoize
      ? (g[FULLTEXT_DRIVER_KEY] ?? null)
      : null

    if (!fulltextDriver) {
      let encryptionMapResolver: ((entityId: EntityId) => Promise<EncryptionMapEntry[]>) | undefined
      if (excludeEncrypted) {
        try {
          const em = assertKyselyEntityManager(container.resolve<unknown>('em'))
          encryptionMapResolver = createLazyEncryptionMapResolver(em)
        } catch {
          encryptionMapResolver = createUnavailableEncryptionMapResolver()
        }
      }

      fulltextDriver = createFulltextDriver({
        fieldPolicyResolver: generationFulltextDriverCache?.fieldPolicyResolver ?? ((entityId: EntityId): SearchFieldPolicy | undefined => {
          const config = entityConfigMap.get(entityId)
          return config?.fieldPolicy
        }),
        encryptionMapResolver,
      })

      if (canMemoize && fulltextDriver) {
        g[FULLTEXT_DRIVER_KEY] = fulltextDriver
      }
    }

    if (fulltextDriver) {
      strategies.push(new FullTextSearchStrategy(fulltextDriver))
    }
  }

  // Determine default strategies based on what's available
  const defaultStrategies = options?.defaultStrategies ?? determineDefaultStrategies(strategies)

  // Try to resolve queryEngine for reindex support and presenter enrichment
  let queryEngine: QueryEngine | undefined
  try {
    queryEngine = container.resolve<QueryEngine>('queryEngine')
  } catch {
    // QueryEngine not available, reindex will be disabled
  }

  // Create presenter enricher for database-based presenter resolution
  let presenterEnricher: PresenterEnricherFn | undefined
  try {
    const em = assertKyselyEntityManager(container.resolve<unknown>('em'))
    presenterEnricher = createPresenterEnricher(
      () => resolveReadKysely<PresenterEnricherDatabase>(em),
      entityConfigMap,
      queryEngine,
      encryptionService,
    )
  } catch {
    // Kysely not available, presenter enrichment disabled
  }

  // Create search service
  const searchService = new SearchService({
    strategies,
    resolveEntityStrategies: (entityId) => resolveEntityIndexStrategies(entityId, moduleConfigs),
    resolveResultFilter: (entityId) => resolveConfiguredResultFilter(entityConfigMap.get(entityId as EntityId)),
    defaultStrategies,
    fallbackStrategy: 'tokens',
    mergeConfig: options?.mergeConfig ?? {
      duplicateHandling: 'highest_score',
      strategyWeights: {
        fulltext: 1.2,
        vector: 1.0,
        tokens: 0.8,
      },
    },
    presenterEnricher,
    resolveAccessHooks: () => ({
      queryHook: resolveOptional<AccessScopeQueryHook>(container, ACCESS_SCOPE_QUERY_HOOK_DI_KEY),
      fieldHook: resolveOptional<AccessScopeFieldHook>(container, ACCESS_SCOPE_FIELD_HOOK_DI_KEY),
    }),
    resolveEntityTable: (entityId) => {
      const em = resolveOptional<Parameters<typeof resolveRegisteredEntityTableName>[0]>(container, 'em')
      return em ? resolveRegisteredEntityTableName(em, entityId) : null
    },
    resolveSearchableEntityTypes: () => Array.from(entityConfigMap.keys()),
  })

  // Try to resolve fulltextIndexQueue for queue-based reindexing
  let fulltextQueue: Queue<FulltextIndexJobPayload> | undefined
  try {
    fulltextQueue = container.resolve<Queue<FulltextIndexJobPayload>>('fulltextIndexQueue')
  } catch {
    // Queue not available, queue-based fulltext reindex will be disabled
  }

  // Try to resolve vectorIndexQueue for queue-based vector reindexing
  let vectorQueue: Queue<VectorIndexJobPayload> | undefined
  try {
    vectorQueue = container.resolve<Queue<VectorIndexJobPayload>>('vectorIndexQueue')
  } catch {
    // Queue not available, queue-based vector reindex will be disabled
  }

  let encryptedCustomFieldKeysResolver: EncryptedCustomFieldKeysResolver
  try {
    const em = assertKyselyEntityManager(container.resolve<KyselyEntityManager>('em'))
    encryptedCustomFieldKeysResolver = createLazyEncryptedCustomFieldKeysResolver(em)
  } catch (error) {
    reportSearchError('SearchModule', error, 'search.custom_field_definitions_unavailable')
    encryptedCustomFieldKeysResolver = createUnavailableEncryptedCustomFieldKeysResolver()
  }

  const searchIndexer = new SearchIndexer(searchService, moduleConfigs, {
    queryEngine,
    fulltextQueue,
    vectorQueue,
    encryptedCustomFieldKeysResolver,
    resolveExcludedIndexFields: async (entityId, tenantId) => {
      const queryHook = resolveOptional<AccessScopeQueryHook>(container, ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
      if (!queryHook?.excludedIndexFields) return []
      return queryHook.excludedIndexFields(entityId, tenantId)
    },
  })

  return { searchService, searchStrategies: strategies, searchIndexer }
}

/**
 * Determine default strategy order based on available strategies.
 * Prefers fulltext > vector > tokens.
 */
function determineDefaultStrategies(strategies: SearchStrategy[]): SearchStrategyId[] {
  const available = new Set(strategies.map((s) => s.id))
  const defaults: SearchStrategyId[] = []

  if (available.has('fulltext')) defaults.push('fulltext')
  if (available.has('vector')) defaults.push('vector')
  if (available.has('tokens')) defaults.push('tokens')

  return defaults.length > 0 ? defaults : ['tokens']
}

/**
 * Helper to add a custom strategy to an existing SearchService.
 *
 * @param container - DI container
 * @param strategy - Strategy to add
 */
export function addSearchStrategy(container: SearchContainer, strategy: SearchStrategy): void {
  const service = container.resolve<SearchService>('searchService')
  service.registerStrategy(strategy)

  const strategies = container.resolve<SearchStrategy[]>('searchStrategies')
  strategies.push(strategy)
}
