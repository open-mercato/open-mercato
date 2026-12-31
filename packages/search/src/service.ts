import { filterResultsByVisibility } from './lib/result-visibility'
import type {
  SearchStrategy,
  SearchStrategyId,
  SearchOptions,
  SearchResult,
  SearchServiceOptions,
  ResultMergeConfig,
  IndexableRecord,
  PresenterEnricherFn,
} from './types'
import { resolveEntityIndexStrategies } from './lib/entity-strategy-policy'
import { mergeAndRankResults, searchResultMergeKey } from './lib/merger'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { preferFullMatches } from '@open-mercato/shared/lib/search/partialMatch'
import { reportSearchError, searchError } from './lib/debug'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { PresenterEnricherContext } from '@open-mercato/shared/modules/search'
import { fieldHookAppliesTo } from '@open-mercato/shared/lib/access/types'
import {
  isResultReadableUnderAccess,
  planSearchAccess,
  resolveSearchAccessSubject,
  strategyOptionsForAccess,
  type SearchAccessPlan,
} from './lib/search-access'

function preferFullTokenMatches(results: SearchResult[]): SearchResult[] {
  const kept = new Set(preferFullMatches(results.filter((result) => result.source === 'tokens')))
  return results.filter((result) => result.source !== 'tokens' || kept.has(result))
}

/**
 * Default merge configuration.
 */
const DEFAULT_MERGE_CONFIG: ResultMergeConfig = {
  duplicateHandling: 'highest_score',
}

const TOKEN_VISIBILITY_RETRY_LIMIT = 100

/**
 * Cache TTL for strategy availability checks.
 * Short window so connectivity changes (Meilisearch up/down) propagate quickly,
 * long enough to skip per-request RTT to remote backends on hot paths.
 */
const STRATEGY_AVAILABILITY_CACHE_TTL_MS = 2_000

/** @internal Marks the optional method returning a strategy's backend availability cache key. */
export const STRATEGY_AVAILABILITY_CACHE_KEY = Symbol.for('@open-mercato/search.strategyAvailabilityCacheKey.v1')
const GLOBAL_AVAILABILITY_CACHE_KEY = Symbol.for('@open-mercato/search.strategyAvailabilityCache.v1')

/** @internal */
export type StrategyAvailabilityCacheKey = {
  /** Stable object or function identity representing the underlying driver or health probe. */
  target: object
  /** Optional sub-key separating availability preconditions that share the same target. */
  variant?: string
}

type StrategyWithAvailabilityCacheKey = SearchStrategy & {
  [STRATEGY_AVAILABILITY_CACHE_KEY]?: () => StrategyAvailabilityCacheKey
}

type AvailabilityCacheEntry = {
  value: boolean
  expiresAt: number
}

type AvailabilitySlot = {
  entries: Map<string, AvailabilityCacheEntry>
  inflight: Map<string, Promise<boolean>>
}

type AvailabilityStore = WeakMap<object, AvailabilitySlot>

function isAvailabilitySingletonCacheEnabled(): boolean {
  return !parseBooleanWithDefault(process.env.SEARCH_DISABLE_SINGLETON_CACHE, false)
}

function getProcessAvailabilityStore(): AvailabilityStore {
  const globals = globalThis as Record<PropertyKey, unknown>
  let store = globals[GLOBAL_AVAILABILITY_CACHE_KEY] as AvailabilityStore | undefined
  if (!store) {
    store = new WeakMap<object, AvailabilitySlot>()
    globals[GLOBAL_AVAILABILITY_CACHE_KEY] = store
  }
  return store
}

function getOrCreateAvailabilitySlot(store: AvailabilityStore, target: object): AvailabilitySlot {
  let slot = store.get(target)
  if (!slot) {
    slot = {
      entries: new Map(),
      inflight: new Map(),
    }
    store.set(target, slot)
  }
  return slot
}

function resolveStrategyAvailabilityCacheKey(strategy: SearchStrategy): { target: object; variant: string } {
  const resolver = (strategy as StrategyWithAvailabilityCacheKey)[STRATEGY_AVAILABILITY_CACHE_KEY]
  if (typeof resolver === 'function') {
    try {
      const key = resolver.call(strategy)
      if (key && key.target && (typeof key.target === 'object' || typeof key.target === 'function')) {
        return { target: key.target, variant: key.variant ?? '' }
      }
    } catch (error) {
      reportSearchError('SearchService', error, 'search.availability_cache_key_failed', {
        strategyId: strategy.id,
      })
      return { target: strategy, variant: '' }
    }
  }
  return { target: strategy, variant: '' }
}

function invalidateStrategyAvailability(store: AvailabilityStore, strategy: SearchStrategy): void {
  const { target } = resolveStrategyAvailabilityCacheKey(strategy)
  // Delete the whole backend slot so every variant (e.g. embedding-ready / embedding-unavailable) re-probes.
  store.delete(target)
}

/**
 * Maximum records indexed at once when bulkIndex falls back to per-record writes
 * for a strategy that has no bulkIndex implementation (currently the vector
 * strategy, whose index() performs an embedding-provider round trip per record).
 * A whole reindex page arrives in one bulkIndex call, so an unbounded fan-out
 * would burst hundreds of concurrent provider requests from a single job.
 */
const BULK_INDEX_FALLBACK_CONCURRENCY = 4

/**
 * Map items through an async worker with a fixed number of in-flight calls.
 * Rejects with the first error, matching Promise.all semantics.
 */
async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return

  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const currentIndex = nextIndex++
      if (currentIndex >= items.length) return
      await worker(items[currentIndex])
    }
  })

  await Promise.all(runners)
}

function normalizeOrganizationFilter(options: SearchOptions): string[] | null {
  const single = typeof options.organizationId === 'string' ? options.organizationId.trim() : ''
  if (single) return [single]
  if (!Array.isArray(options.organizationIds)) return null

  const values = Array.from(new Set(
    options.organizationIds
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter((value) => value.length > 0),
  ))
  return values
}

/**
 * A result with no organization passes only for an entity type declared through
 * `registerTenantGlobalEntityTypes()`: a platform-wide catalogue is indexed once with no
 * organization, so an organization-scoped search would otherwise never return it. Every
 * other organization-less result is still dropped.
 */
function filterResultsByOrganizationScope(
  results: SearchResult[],
  options: SearchOptions,
  isTenantGlobalEntityType: (entityType: string) => boolean,
): SearchResult[] {
  const organizationIds = normalizeOrganizationFilter(options)
  if (!organizationIds) return results
  if (organizationIds.length === 0) return []

  const allowed = new Set(organizationIds)
  return results.filter((result) => {
    const organizationId = typeof result.organizationId === 'string' ? result.organizationId.trim() : ''
    if (organizationId.length > 0) return allowed.has(organizationId)
    return isTenantGlobalEntityType(result.entityId)
  })
}

/**
 * SearchService orchestrates multiple search strategies, executing searches in parallel
 * and merging results using the RRF algorithm.
 *
 * Features:
 * - Parallel strategy execution for optimal performance
 * - Graceful degradation when strategies fail
 * - Result merging with configurable weights
 * - Strategy availability checking
 *
 * @example
 * ```typescript
 * const service = new SearchService({
 *   strategies: [tokenStrategy, vectorStrategy, fulltextStrategy],
 *   defaultStrategies: ['fulltext', 'vector', 'tokens'],
 *   mergeConfig: {
 *     duplicateHandling: 'highest_score',
 *     strategyWeights: { fulltext: 1.2, vector: 1.0, tokens: 0.8 },
 *   },
 * })
 *
 * const results = await service.search('john doe', { tenantId: 'tenant-123' })
 * ```
 */
export class SearchService {
  private readonly strategies: Map<SearchStrategyId, SearchStrategy>
  private readonly defaultStrategies: SearchStrategyId[]
  private readonly fallbackStrategy: SearchStrategyId | undefined
  private readonly mergeConfig: ResultMergeConfig
  private readonly presenterEnricher?: PresenterEnricherFn
  private readonly resolveEntityStrategies?: SearchServiceOptions['resolveEntityStrategies']
  private readonly resolveResultFilter?: SearchServiceOptions['resolveResultFilter']
  private readonly resolveAccessHooks?: SearchServiceOptions['resolveAccessHooks']
  private readonly resolveEntityTable?: SearchServiceOptions['resolveEntityTable']
  private readonly resolveSearchableEntityTypes?: SearchServiceOptions['resolveSearchableEntityTypes']
  private readonly availabilityStore: AvailabilityStore
  private readonly availabilityCacheTtlMs: number

  constructor(options: SearchServiceOptions = {}) {
    this.strategies = new Map()
    for (const strategy of options.strategies ?? []) {
      this.strategies.set(strategy.id, strategy)
    }
    this.defaultStrategies = options.defaultStrategies ?? ['tokens']
    this.fallbackStrategy = options.fallbackStrategy
    this.mergeConfig = options.mergeConfig ?? DEFAULT_MERGE_CONFIG
    this.presenterEnricher = options.presenterEnricher
    this.resolveEntityStrategies = options.resolveEntityStrategies
    this.resolveResultFilter = options.resolveResultFilter
    this.resolveAccessHooks = options.resolveAccessHooks
    this.resolveEntityTable = options.resolveEntityTable
    this.resolveSearchableEntityTypes = options.resolveSearchableEntityTypes
    this.availabilityStore = isAvailabilitySingletonCacheEnabled()
      ? getProcessAvailabilityStore()
      : new WeakMap<object, AvailabilitySlot>()
    this.availabilityCacheTtlMs = options.availabilityCacheTtlMs ?? STRATEGY_AVAILABILITY_CACHE_TTL_MS
  }

  /**
   * Get all registered strategies.
   */
  getStrategies(): SearchStrategy[] {
    return Array.from(this.strategies.values())
  }

  /**
   * Execute a search query across configured strategies.
   *
   * @param query - Search query string
   * @param options - Search options with tenant, filters, etc.
   * @returns Merged and ranked search results
   */
  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const organizationIds = normalizeOrganizationFilter(options)
    if (organizationIds && organizationIds.length === 0) {
      return []
    }

    const allowedFields = options.fields !== undefined
      ? Array.from(new Set(
          options.fields
            .map((value) => (typeof value === 'string' ? value.trim() : ''))
            .filter((value) => value.length > 0),
        ))
      : undefined
    if (allowedFields !== undefined && allowedFields.length === 0) {
      return []
    }
    if (allowedFields !== undefined) {
      options = { ...options, fields: allowedFields }
    }

    const strategyIds = options.strategies ?? this.defaultStrategies
    const honorsFilter = (strategy: SearchStrategy) =>
      (!options.indexDocFilter || strategy.supportsIndexDocFilter === true)
      && (options.fields === undefined || strategy.supportsFieldFilter === true)
    const activeStrategies = (await this.getAvailableStrategies(strategyIds)).filter(honorsFilter)

    if (activeStrategies.length === 0) {
      // Try fallback strategy if defined
      if (this.fallbackStrategy) {
        const fallback = (await this.getAvailableStrategies([this.fallbackStrategy])).filter(honorsFilter)
        if (fallback.length > 0) {
          activeStrategies.push(...fallback)
        }
      }
    }

    if (activeStrategies.length === 0) {
      return []
    }

    const { resolveQueryIndexSearchScope, filterQueryIndexSearchRecords } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    if (options.entityTypes?.length) {
      const entityTypes = options.entityTypes.filter((entityType) => !scope.blockedEntityTypes.includes(entityType))
      if (!entityTypes.length) return []
      options = { ...options, entityTypes }
    }

    const accessHooks = this.resolveAccessHooks?.() ?? null
    const accessSubject = accessHooks?.queryHook || accessHooks?.fieldHook ? resolveSearchAccessSubject(options) : null
    const accessPlan = accessHooks?.queryHook
      ? await planSearchAccess({
          options,
          queryHook: accessHooks.queryHook,
          subject: accessSubject,
          resolveEntityTable: this.resolveEntityTable,
          resolveSearchableEntityTypes: this.resolveSearchableEntityTypes,
        })
      : null

    // Execute searches in parallel with graceful degradation
    const results = await Promise.allSettled(
      activeStrategies.map((strategy) => this.executeAccessScopedSearch(strategy, query, options, accessPlan)),
    )

    // Collect successful results, log failures
    const allResults: SearchResult[] = []
    for (const result of results) {
      if (result.status === 'rejected' && isEncryptionUnavailableError(result.reason)) throw result.reason
    }
    for (let i = 0; i < results.length; i++) {
      const result = results[i]
      if (result.status === 'fulfilled') {
        allResults.push(...result.value)
      } else {
        const strategy = activeStrategies[i]
        searchError('SearchService', 'Strategy search failed', {
          strategyId: strategy?.id,
          error: result.reason instanceof Error ? result.reason.message : result.reason,
        })
      }
    }

    // Merge and rank results
    const globalTypes = new Set(scope.tenantGlobalEntityTypes)
    const isTenantGlobalEntityType = (entityType: string) => globalTypes.has(entityType)
    const persistedSources = new Set(['tokens', 'vector', 'fulltext'])
    const candidates = allResults.filter((result) => persistedSources.has(result.source))
      .map((result) => ({ entityId: result.entityId, recordId: result.recordId, tenantId: options.tenantId, organizationId: result.organizationId ?? null, result }))
    const allowed = await filterQueryIndexSearchRecords(undefined, scope, candidates)
    const allowedResults = new Set(allowed.map((candidate) => candidate.result))
    const safeResults = allResults.filter((result) => !scope.blockedEntityTypes.includes(result.entityId) && (!persistedSources.has(result.source) || allowedResults.has(result)))
    const seenCatalogueHits = new Set<string>()
    const scoped = filterResultsByOrganizationScope(safeResults, options, isTenantGlobalEntityType)
      .flatMap((result) => {
        if (!isTenantGlobalEntityType(result.entityId)) return [result]
        const key = JSON.stringify([result.source, result.entityId, result.recordId])
        if (seenCatalogueHits.has(key)) return []
        seenCatalogueHits.add(key)
        return [{ ...result, organizationId: null }]
      })
    const merged = mergeAndRankResults(scoped, this.mergeConfig)
    const readable = await this.filterResultsByVisibility(merged, options)
    const readableKeys = new Set(readable.map(searchResultMergeKey))
    const readableRows = scoped.filter((result) => readableKeys.has(searchResultMergeKey(result)))
    const preferredRows = preferFullTokenMatches(readableRows)
    const visible = preferredRows.length === readableRows.length
      ? readable
      : mergeAndRankResults(preferredRows, this.mergeConfig)

    const pageSize = options.limit
    if (
      visible.length === 0 && merged.length > 0 && options.viewer && options.offset === undefined
      && pageSize && pageSize <= TOKEN_VISIBILITY_RETRY_LIMIT
      && allResults.filter((result) => result.source === 'tokens').length === pageSize
    ) {
      const nextPage = await this.search(query, {
        ...options,
        strategies: ['tokens'],
        offset: pageSize,
        limit: TOKEN_VISIBILITY_RETRY_LIMIT,
      })
      return nextPage.filter((result) => result.source === 'tokens').slice(0, pageSize)
    }

    // Enrich results missing presenter or navigation metadata
    const fieldHook = accessHooks?.fieldHook ?? null
    const enricherContext: PresenterEnricherContext | undefined = fieldHook && accessSubject
      ? {
          projectDocs: async (entityId, docs) => (
            fieldHookAppliesTo(fieldHook, entityId) ? fieldHook.projectRows(entityId, accessSubject, docs) : docs
          ),
        }
      : undefined
    return this.enrichResultsWithPresenter(visible, options.tenantId, options.organizationId, enricherContext)
  }

  /**
   * Run one strategy under the request's access plan: restricted entity types reach it only when it
   * applies access terms itself, and results it returns for unreadable types are dropped.
   */
  private async executeAccessScopedSearch(
    strategy: SearchStrategy,
    query: string,
    options: SearchOptions,
    accessPlan: SearchAccessPlan | null,
  ): Promise<SearchResult[]> {
    if (!accessPlan) return this.executeStrategySearch(strategy, query, options)
    const strategyOptions = strategyOptionsForAccess(strategy, options, accessPlan)
    if (!strategyOptions) return []
    const found = await this.executeStrategySearch(strategy, query, strategyOptions)
    return found.filter((result) => isResultReadableUnderAccess(result, strategy, accessPlan))
  }

  /**
   * Apply each entity's `filterResults` hook. Entities without the hook pass
   * through; an entity with the hook loses every result when the search has no
   * viewer or the hook throws (fail closed).
   */
  private async filterResultsByVisibility(results: SearchResult[], options: SearchOptions): Promise<SearchResult[]> {
    return filterResultsByVisibility(results, options, this.resolveResultFilter)
  }

  /**
   * Recompute configured presenters at request time and fill missing presenter
   * or navigation data for unconfigured results.
   */
  private async enrichResultsWithPresenter(
    results: SearchResult[],
    tenantId: string,
    organizationId?: string | null,
    context?: PresenterEnricherContext,
  ): Promise<SearchResult[]> {
    // If no enricher configured, return as-is
    if (!this.presenterEnricher) return results

    try {
      return context
        ? await this.presenterEnricher(results, tenantId, organizationId, context)
        : await this.presenterEnricher(results, tenantId, organizationId)
    } catch (error) {
      if (isEncryptionUnavailableError(error)) throw error
      if (!context?.projectDocs) return results
      searchError('SearchService', 'Presenter enrichment failed under field projection', {
        error: error instanceof Error ? error.message : error,
      })
      reportSearchError('SearchService', error, 'search.presenter_projection_failed')
      return []
    }
  }

  /**
   * Index a record across all available strategies, or a single strategy when provided.
   *
   * @param record - Record to index
   * @param strategyId - Restrict writes to this strategy when provided
   */
  async index(record: IndexableRecord, strategyId?: SearchStrategyId): Promise<void> {
    const strategies = (
      await this.getAvailableStrategies(strategyId === undefined ? undefined : [strategyId])
    ).filter((strategy) => this.isIndexStrategyAllowed(record.entityId, strategy.id))

    if (strategies.length === 0) {
      return
    }

    const results = await Promise.allSettled(
      strategies.map((strategy) => this.executeStrategyIndex(strategy, record)),
    )

    this.throwOnStrategyFailures('index', strategies, results, {
      entityId: record.entityId,
      recordId: record.recordId,
    })
  }

  /**
   * Delete a record from all strategies.
   *
   * @param entityId - Entity type identifier
   * @param recordId - Record primary key
   * @param tenantId - Tenant for isolation
   */
  async delete(
    entityId: string,
    recordId: string,
    tenantId: string,
    options?: { waitForFulltext?: boolean; requireAcknowledgement?: boolean },
  ): Promise<void> {
    const strategies = options?.requireAcknowledgement
      ? [...this.strategies.values()]
      : await this.getAvailableStrategies()
    const fulltext = options?.waitForFulltext || options?.requireAcknowledgement
      ? this.strategies.get('fulltext')
      : undefined
    if (fulltext && !strategies.includes(fulltext)) strategies.push(fulltext)

    const results = await Promise.allSettled(
      strategies.map(async (strategy) => {
        if (strategy === fulltext || options?.requireAcknowledgement) {
          if ('deleteAndWait' in strategy && typeof strategy.deleteAndWait === 'function') {
            await strategy.deleteAndWait(entityId, recordId, tenantId)
            return
          }
          if (strategy === fulltext) throw new Error('[internal] Full-text strategy cannot acknowledge deletion')
        }
        await this.executeStrategyDelete(strategy, entityId, recordId, tenantId)
      }),
    )

    this.throwOnStrategyFailures('delete', strategies, results, { entityId, recordId })
  }

  /**
   * Bulk index multiple records.
   *
   * @param records - Records to index
   * @param strategyId - Restrict writes to this strategy when provided
   */
  async bulkIndex(records: IndexableRecord[], strategyId?: SearchStrategyId): Promise<void> {
    if (records.length === 0) return

    const strategies = await this.getAvailableStrategies(strategyId === undefined ? undefined : [strategyId])

    const results = await Promise.allSettled(
      strategies.map((strategy) => {
        const allowedRecords = records.filter((record) => this.isIndexStrategyAllowed(record.entityId, strategy.id))
        if (allowedRecords.length === 0) return Promise.resolve()
        if (strategy.bulkIndex) {
          return strategy.bulkIndex(allowedRecords)
        }
        // Fallback to individual indexing, bounded so a strategy without a batch
        // implementation cannot turn one batch job into hundreds of concurrent writes.
        return mapWithConcurrency(allowedRecords, BULK_INDEX_FALLBACK_CONCURRENCY, (record) =>
          this.executeStrategyIndex(strategy, record),
        )
      }),
    )

    // Collect failures and throw if any occurred
    const failures: Array<{ strategyId: string; error: string }> = []
    for (let i = 0; i < results.length; i++) {
      const result = results[i]
      if (result.status === 'rejected') {
        const strategy = strategies[i]
        const errorMessage = result.reason instanceof Error ? result.reason.message : result.reason
        failures.push({
          strategyId: strategy?.id || 'unknown',
          error: errorMessage,
        })
        searchError('SearchService', 'Strategy bulkIndex failed', {
          strategyId: strategy?.id,
          recordCount: records.length,
          error: errorMessage,
        })
      }
    }

    if (failures.length > 0) {
      throw new Error(
        `Bulk indexing failed for ${failures.length} strategy(ies): ${failures
          .map((f) => `${f.strategyId} (${f.error})`)
          .join(', ')}`
      )
    }
  }

  /**
   * Purge all records for an entity type.
   *
   * @param entityId - Entity type to purge
   * @param tenantId - Tenant for isolation
   */
  async purge(entityId: string, tenantId: string, organizationId?: string | null): Promise<void> {
    const strategies = await this.getAvailableStrategies()

    const results = await Promise.allSettled(
      strategies.map((strategy) => {
        if (strategy.purge) {
          return strategy.purge(entityId, tenantId, organizationId)
        }
        return Promise.resolve()
      }),
    )

    this.throwOnStrategyFailures('purge', strategies, results, { entityId })
  }

  /**
   * Inspect the settled results of a per-strategy write operation, log every
   * rejection, and re-throw an aggregated error when any strategy failed.
   *
   * Write operations (index/delete/purge) must surface failures to the caller
   * so the queue worker re-throws and the job is retried. Swallowing rejections
   * here causes silent, permanent index gaps on transient failures such as
   * Postgres connection-pool exhaustion (issue #3103). Successful strategies
   * still commit their work; only the aggregated failure propagates.
   */
  private throwOnStrategyFailures(
    operation: 'index' | 'delete' | 'purge',
    strategies: SearchStrategy[],
    results: PromiseSettledResult<unknown>[],
    context: { entityId: string; recordId?: string },
  ): void {
    const failures: Array<{ strategyId: string; reason: unknown }> = []

    for (let i = 0; i < results.length; i++) {
      const result = results[i]
      if (result.status === 'rejected') {
        const strategy = strategies[i]
        failures.push({ strategyId: strategy?.id || 'unknown', reason: result.reason })
        searchError('SearchService', `Strategy ${operation} failed`, {
          strategyId: strategy?.id,
          entityId: context.entityId,
          recordId: context.recordId,
          error: result.reason instanceof Error ? result.reason.message : result.reason,
        })
      }
    }

    if (failures.length === 0) return

    const summary = `Search ${operation} failed for ${failures.length} strategy(ies): ${failures
      .map((failure) => {
        const message = failure.reason instanceof Error ? failure.reason.message : String(failure.reason)
        return `${failure.strategyId} (${message})`
      })
      .join(', ')}`

    throw new AggregateError(
      failures.map((failure) => failure.reason),
      summary,
    )
  }

  /**
   * Register a new strategy at runtime.
   *
   * @param strategy - Strategy to register
   */
  registerStrategy(strategy: SearchStrategy): void {
    const previous = this.strategies.get(strategy.id)
    if (previous && previous !== strategy) {
      invalidateStrategyAvailability(this.availabilityStore, previous)
    }
    this.strategies.set(strategy.id, strategy)
    invalidateStrategyAvailability(this.availabilityStore, strategy)
  }

  /**
   * Unregister a strategy.
   *
   * @param strategyId - Strategy ID to remove
   */
  unregisterStrategy(strategyId: SearchStrategyId): void {
    const previous = this.strategies.get(strategyId)
    this.strategies.delete(strategyId)
    if (previous) {
      invalidateStrategyAvailability(this.availabilityStore, previous)
    }
  }

  /**
   * Invalidate the strategy availability cache.
   * Call after manual reconnects or env changes when callers must observe the
   * current backend state immediately rather than waiting for TTL expiry.
   */
  invalidateAvailabilityCache(strategyId?: SearchStrategyId): void {
    if (strategyId) {
      const strategy = this.strategies.get(strategyId)
      if (strategy) {
        invalidateStrategyAvailability(this.availabilityStore, strategy)
      }
      return
    }
    for (const strategy of this.strategies.values()) {
      invalidateStrategyAvailability(this.availabilityStore, strategy)
    }
  }

  /**
   * Get all registered strategy IDs.
   */
  getRegisteredStrategies(): SearchStrategyId[] {
    return Array.from(this.strategies.keys())
  }

  /**
   * Get a specific strategy by ID.
   *
   * @param strategyId - Strategy ID to retrieve
   * @returns The strategy if registered, undefined otherwise
   */
  getStrategy(strategyId: SearchStrategyId): SearchStrategy | undefined {
    return this.strategies.get(strategyId)
  }

  /**
   * Get the default strategies list.
   */
  getDefaultStrategies(): SearchStrategyId[] {
    return [...this.defaultStrategies]
  }

  /**
   * Check if a specific strategy is available.
   *
   * @param strategyId - Strategy ID to check
   */
  async isStrategyAvailable(strategyId: SearchStrategyId): Promise<boolean> {
    const strategy = this.strategies.get(strategyId)
    if (!strategy) return false
    return this.checkStrategyAvailability(strategy)
  }

  /**
   * Resolve a strategy's availability via the short-lived TTL cache.
   * Coalesces concurrent callers onto a single in-flight probe to avoid
   * thundering-herd on remote backends.
   */
  private async checkStrategyAvailability(strategy: SearchStrategy): Promise<boolean> {
    const { target, variant } = resolveStrategyAvailabilityCacheKey(strategy)
    const slot = getOrCreateAvailabilitySlot(this.availabilityStore, target)
    const now = Date.now()
    if (this.availabilityCacheTtlMs > 0) {
      const cached = slot.entries.get(variant)
      if (cached && cached.expiresAt > now) return cached.value
    }

    const inflight = slot.inflight.get(variant)
    if (inflight) return inflight

    let probe: Promise<boolean> | undefined
    probe = (async () => {
      try {
        const value = await strategy.isAvailable()
        if (this.availabilityCacheTtlMs > 0 && this.availabilityStore.get(target) === slot) {
          slot.entries.set(variant, {
            value,
            expiresAt: Date.now() + this.availabilityCacheTtlMs,
          })
        }
        return value
      } catch {
        if (this.availabilityCacheTtlMs > 0 && this.availabilityStore.get(target) === slot) {
          slot.entries.set(variant, {
            value: false,
            expiresAt: Date.now() + this.availabilityCacheTtlMs,
          })
        }
        return false
      } finally {
        if (probe && slot.inflight.get(variant) === probe) {
          slot.inflight.delete(variant)
        }
      }
    })()
    slot.inflight.set(variant, probe)
    return probe
  }

  private isIndexStrategyAllowed(entityId: string, strategyId: SearchStrategyId): boolean {
    if (this.resolveEntityStrategies) {
      const allowedStrategies = this.resolveEntityStrategies(entityId)
      return allowedStrategies === undefined || allowedStrategies.includes(strategyId)
    }
    const allowedStrategies = resolveEntityIndexStrategies(entityId)
    return allowedStrategies === undefined || allowedStrategies.includes(strategyId)
  }

  /**
   * Get available strategies from the requested list.
   * Filters out strategies that are not registered or not available.
   * Probes run in parallel and reuse a short-lived per-strategy availability
   * cache, so hot paths pay the max latency of the slowest probe (or zero
   * when cached) instead of the sum of all probes.
   */
  private async getAvailableStrategies(ids?: SearchStrategyId[]): Promise<SearchStrategy[]> {
    const targetIds = ids ?? Array.from(this.strategies.keys())
    const candidates: SearchStrategy[] = []
    for (const id of targetIds) {
      const strategy = this.strategies.get(id)
      if (strategy) candidates.push(strategy)
    }

    const probes = await Promise.allSettled(
      candidates.map((strategy) => this.checkStrategyAvailability(strategy)),
    )

    const available: SearchStrategy[] = []
    for (let i = 0; i < probes.length; i++) {
      const probe = probes[i]
      if (probe.status === 'fulfilled' && probe.value) {
        available.push(candidates[i])
      }
    }

    return available.sort((a, b) => b.priority - a.priority)
  }

  /**
   * Execute search on a single strategy with error handling.
   */
  private async executeStrategySearch(
    strategy: SearchStrategy,
    query: string,
    options: SearchOptions,
  ): Promise<SearchResult[]> {
    await strategy.ensureReady()
    return strategy.search(query, options)
  }

  /**
   * Execute index on a single strategy with error handling.
   */
  private async executeStrategyIndex(
    strategy: SearchStrategy,
    record: IndexableRecord,
  ): Promise<void> {
    await strategy.ensureReady()
    return strategy.index(record)
  }

  /**
   * Execute delete on a single strategy with error handling.
   */
  private async executeStrategyDelete(
    strategy: SearchStrategy,
    entityId: string,
    recordId: string,
    tenantId: string,
  ): Promise<void> {
    await strategy.ensureReady()
    return strategy.delete(entityId, recordId, tenantId)
  }
}
