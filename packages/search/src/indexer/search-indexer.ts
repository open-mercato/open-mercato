import { isEntityIndexStrategyAllowed } from '../lib/entity-strategy-policy'
import type { SearchService } from '../service'
import type {
  SearchModuleConfig,
  SearchEntityConfig,
  SearchBuildContext,
  IndexableRecord,
  SearchResultPresenter,
  SearchResultLink,
  SearchStrategyId,
} from '../types'
import type { FullTextSearchStrategy } from '../strategies/fulltext.strategy'
import { VECTOR_SOURCE_EXCLUDED } from '../strategies/vector.strategy'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { SortDir, type QueryEngine, type QueryOptions } from '@open-mercato/shared/lib/query/types'
import { queryExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'
import { searchIndexAccessSubject } from '../lib/search-access'
import type { Queue } from '@open-mercato/queue'
import type { FulltextIndexJobPayload } from '../queue/fulltext-indexing'
import type { VectorIndexJobPayload, VectorBatchRecord } from '../queue/vector-indexing'
import { reportSearchError, searchDebug, searchDebugWarn, searchError, searchWarn } from '../lib/debug'
import type { EncryptedCustomFieldKeysResolver } from '../lib/encrypted-custom-field-resolver'
import { withoutAccessExcludedFields } from '../lib/access-excluded-index-fields'
import { isSecretFieldName } from '../lib/secret-fields'
import { normalizeDefinitionKey } from '@open-mercato/shared/lib/crud/custom-field-definition-index'

/**
 * Maximum number of pages to process during reindex to prevent infinite loops.
 * At 50 records per page, this allows up to 500,000 records per entity.
 */
const MAX_PAGES = 10000

/**
 * Custom fields kept out of the build context: the normalized keys of encrypted
 * definitions, every custom field when they could not be resolved, or none.
 * Custom fields with a secret name are always kept out.
 */
type CustomFieldExclusion = Set<string> | 'all' | null

type CustomFieldExclusionLookup = (entityId: EntityId, tenantId: string | null) => Promise<CustomFieldExclusion>

function toPlaintextExcludedCustomFields(
  exclusion: CustomFieldExclusion,
): IndexableRecord['plaintextExcludedCustomFields'] {
  if (!exclusion) return undefined
  return exclusion === 'all' ? 'all' : Array.from(exclusion)
}

function mergeCustomFieldExclusions(exclusions: CustomFieldExclusion[]): CustomFieldExclusion {
  if (exclusions.includes('all')) return 'all'
  const sets = exclusions.filter((exclusion): exclusion is Set<string> => exclusion instanceof Set)
  if (!sets.length) return null
  if (sets.length === 1) return sets[0]
  return new Set(sets.flatMap((set) => Array.from(set)))
}

function isExcludedCustomField(key: string, exclusion: CustomFieldExclusion): boolean {
  if (isSecretFieldName(key)) return true
  if (!exclusion) return false
  if (exclusion === 'all') return true
  return exclusion.has(normalizeDefinitionKey(key))
}

function withoutExcludedRecordCustomFields(
  record: Record<string, unknown>,
  exclusion: CustomFieldExclusion,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {}
  let removed = false
  for (const [key, value] of Object.entries(record)) {
    const isCustomField = key.startsWith('cf:') || key.startsWith('cf_')
    if (isCustomField && isExcludedCustomField(key.slice(3), exclusion)) {
      removed = true
      continue
    }
    filtered[key] = value
  }
  return removed ? filtered : record
}

/**
 * Build callbacks may enrich the record they receive (for example with a hydrated parent);
 * those changes reach the indexed fields as they did before the record was filtered.
 */
function applyBuildRecordChanges(
  buildRecord: Record<string, unknown>,
  record: Record<string, unknown>,
  exclusion: CustomFieldExclusion,
): void {
  if (buildRecord === record) return
  for (const [key, value] of Object.entries(buildRecord)) {
    if (record[key] !== value) record[key] = value
  }
  for (const key of Object.keys(record)) {
    if (key in buildRecord) continue
    const isCustomField = key.startsWith('cf:') || key.startsWith('cf_')
    if (isCustomField && isExcludedCustomField(key.slice(3), exclusion)) continue
    delete record[key]
  }
}

function withoutExcludedCustomFields(
  customFields: Record<string, unknown>,
  exclusion: CustomFieldExclusion,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {}
  let removed = false
  for (const [key, value] of Object.entries(customFields)) {
    const isPrefixed = key.startsWith('cf:') || key.startsWith('cf_')
    if (isExcludedCustomField(key, exclusion) || (isPrefixed && isExcludedCustomField(key.slice(3), exclusion))) {
      removed = true
      continue
    }
    filtered[key] = value
  }
  return removed ? filtered : customFields
}

/**
 * Scoped reindexes clear only the reindexed entity's (or organization's) documents. A driver
 * that can do neither `purge` nor `listDocumentIds` would keep deleted records, and recreating
 * the whole tenant index instead would drop every other entity and organization, so such a
 * reindex fails up front.
 */
function canScopedPurge(fulltext: FullTextSearchStrategy): boolean {
  return typeof fulltext.canPurge !== 'function' || fulltext.canPurge()
}

function scopedPurgeUnsupportedError(fulltext: FullTextSearchStrategy): string {
  return `Fulltext driver "${fulltext.driverId}" cannot clear documents per entity (implement purge or listDocumentIds); reindex aborted to avoid keeping stale documents`
}

/**
 * Parameters for indexing a record.
 */
export type IndexRecordParams = {
  entityId: EntityId
  recordId: string
  tenantId: string
  organizationId?: string | null
  record: Record<string, unknown>
  customFields?: Record<string, unknown>
  strategyId?: SearchStrategyId
}

export type IndexRecordByIdParams = {
  entityId: EntityId
  recordId: string
  tenantId: string
  organizationId?: string | null
  strategyId?: SearchStrategyId
}

/**
 * Parameters for indexing a batch of records by id in a single bulk write.
 */
export type IndexRecordsByIdParams = {
  items: Array<{ entityId: EntityId; recordId: string }>
  tenantId: string
  organizationId?: string | null
  strategyId?: SearchStrategyId
}

/**
 * Parameters for deleting a record from the search index.
 */
export type DeleteRecordParams = {
  entityId: EntityId
  recordId: string
  tenantId: string
  requireAcknowledgement?: boolean
}

/**
 * Parameters for purging all records of an entity type.
 */
export type PurgeEntityParams = {
  entityId: EntityId
  tenantId: string
  organizationId?: string | null
}

/**
 * Parameters for reindexing an entity to fulltext search.
 */
export type ReindexEntityParams = {
  entityId: EntityId
  tenantId: string
  organizationId?: string | null
  /** Whether to clear this entity's documents (scoped to `organizationId` when set) first (default: true) */
  recreateIndex?: boolean
  /** Callback for progress tracking */
  onProgress?: (progress: ReindexProgress) => void
  /** Whether to use queue for batch processing (default: false) */
  useQueue?: boolean
}

/**
 * Parameters for reindexing all entities to fulltext search.
 */
export type ReindexAllParams = {
  tenantId: string
  organizationId?: string | null
  /** Whether to clear indexed documents first (default: true): the whole tenant index, or only `organizationId`'s documents when set */
  recreateIndex?: boolean
  /** Callback for progress tracking */
  onProgress?: (progress: ReindexProgress) => void
  /** Whether to use queue for batch processing (default: false) */
  useQueue?: boolean
}

type ReindexRun = {
  generation: string
  isActive: () => Promise<boolean>
  enqueue: (publish: (batchIndex?: number) => Promise<unknown>) => Promise<boolean>
}

/**
 * Progress information during reindex.
 */
export type ReindexProgress = {
  entityId: EntityId
  phase: 'starting' | 'fetching' | 'indexing' | 'complete'
  processed: number
  total?: number
}

/**
 * Result of a reindex operation.
 */
export type ReindexResult = {
  success: boolean
  entitiesProcessed: number
  recordsIndexed: number
  /** Number of records dropped due to missing id or other validation failures */
  recordsDropped?: number
  /** Number of jobs enqueued (when useQueue is true) */
  jobsEnqueued?: number
  errors: Array<{ entityId: EntityId; error: string }>
}

/**
 * Optional dependencies for SearchIndexer.
 */
export type SearchIndexerOptions = {
  queryEngine?: QueryEngine
  /** Queue for fulltext batch indexing */
  fulltextQueue?: Queue<FulltextIndexJobPayload>
  /** Queue for vector batch indexing */
  vectorQueue?: Queue<VectorIndexJobPayload>
  /**
   * Resolves the custom fields declared `encrypted` for an entity, so their values never reach
   * buildSource, formatResult, resolveUrl or resolveLinks and stay out of the plain text a
   * strategy stores or embeds. Without it, every custom field is left out of those callbacks.
   * `IndexableRecord.fields` keeps them for hash-only tokens.
   */
  encryptedCustomFieldKeysResolver?: EncryptedCustomFieldKeysResolver
  /**
   * Fields the record access hook keeps out of every index for an entity and tenant
   * (`AccessScopeQueryHook.excludedIndexFields`). They are removed from the record and custom
   * fields before any build callback runs, so they reach neither `fields` nor searchable text.
   * Changing the list requires a reindex of the entity type through the existing reindex job.
   */
  resolveExcludedIndexFields?: (entityId: EntityId, tenantId: string) => Promise<string[]>
}

/**
 * SearchIndexer orchestrates indexing operations by resolving entity configs
 * and building IndexableRecords for the SearchService.
 */
export class SearchIndexer {
  private readonly entityConfigMap: Map<EntityId, SearchEntityConfig>
  private readonly disabledEntityIds: Set<EntityId>
  private readonly queryEngine?: QueryEngine
  private readonly fulltextQueue?: Queue<FulltextIndexJobPayload>
  private readonly vectorQueue?: Queue<VectorIndexJobPayload>
  private readonly encryptedCustomFieldKeysResolver?: EncryptedCustomFieldKeysResolver
  private readonly resolveExcludedIndexFields?: (entityId: EntityId, tenantId: string) => Promise<string[]>

  constructor(
    private readonly searchService: SearchService,
    private readonly moduleConfigs: SearchModuleConfig[],
    options?: SearchIndexerOptions,
  ) {
    this.entityConfigMap = new Map()
    this.disabledEntityIds = new Set()
    this.queryEngine = options?.queryEngine
    this.fulltextQueue = options?.fulltextQueue
    this.vectorQueue = options?.vectorQueue
    this.encryptedCustomFieldKeysResolver = options?.encryptedCustomFieldKeysResolver
    this.resolveExcludedIndexFields = options?.resolveExcludedIndexFields
    if (!this.encryptedCustomFieldKeysResolver) {
      searchWarn('SearchIndexer', 'No encrypted custom-field resolver; excluding every custom field from build contexts')
      reportSearchError(
        'SearchIndexer',
        new Error('[internal] SearchIndexer has no encryptedCustomFieldKeysResolver; excluding every custom field from build contexts'),
        'search.encrypted_custom_fields_resolver_missing',
      )
    }
    for (const moduleConfig of moduleConfigs) {
      for (const entityConfig of moduleConfig.entities) {
        if (entityConfig.enabled !== false) {
          this.entityConfigMap.set(entityConfig.entityId as EntityId, entityConfig)
        } else {
          this.disabledEntityIds.add(entityConfig.entityId as EntityId)
        }
      }
    }
  }

  /**
   * Returns a lookup of the custom fields to keep out of build contexts, memoized per entity and
   * tenant for one indexing call or reindex run. A missing resolver or a failed resolution excludes
   * every custom field. Failed resolutions stay cached for the current operation and are retried by
   * the fresh lookup created for the next top-level indexing call.
   */
  private createCustomFieldExclusionLookup(): CustomFieldExclusionLookup {
    const resolver = this.encryptedCustomFieldKeysResolver
    const cache = new Map<string, Promise<CustomFieldExclusion>>()
    return (entityId, tenantId) => {
      if (!resolver) return Promise.resolve('all')
      const cacheKey = `${entityId}\u0000${tenantId ?? ''}`
      let pending = cache.get(cacheKey)
      if (!pending) {
        pending = Promise.resolve().then(() => resolver(entityId, tenantId)).catch((error): CustomFieldExclusion => {
          const resolutionError = error instanceof Error
            ? error
            : new Error('[internal] Encrypted custom-field resolver rejected with a non-Error value')
          searchWarn('SearchIndexer', 'Encrypted custom fields could not be resolved; excluding every custom field', {
            entityId,
            error: resolutionError.message,
          })
          reportSearchError('SearchIndexer', resolutionError, 'search.encrypted_custom_fields_unresolved', { entityId })
          return 'all'
        })
        cache.set(cacheKey, pending)
      }
      return pending
    }
  }

  /**
   * Returns a wrapped QueryEngine that forces skipAutoReindex: true on every query.
   * Used to prevent feedback loops when search indexing callbacks (buildSource, formatResult)
   * call queryEngine.query() to hydrate related entities. Encrypted and secret-named custom
   * fields are removed from the hydrated records, as from the indexed record itself, including
   * those joined in from `customFieldSources`. A query without a tenant is checked against every
   * tenant's definitions.
   */
  private createBuildQueryEngine(exclusions: CustomFieldExclusionLookup): QueryEngine | undefined {
    if (!this.queryEngine) return undefined
    const queryEngine = this.queryEngine
    const wrapped: QueryEngine = {
      query: async (entity, opts) => {
        const result = await queryEngine.query(entity, {
          ...opts,
          skipAutoReindex: true,
          accessSubject: opts?.accessSubject ?? searchIndexAccessSubject(opts?.tenantId),
        })
        const sourceEntityIds = [entity, ...(opts?.customFieldSources ?? []).map((source) => source.entityId)]
        const tenantId = opts?.tenantId ?? null
        const exclusion = mergeCustomFieldExclusions(
          await Promise.all(sourceEntityIds.map((sourceEntityId) => exclusions(sourceEntityId as EntityId, tenantId))),
        )
        if (!Array.isArray(result?.items)) return result
        return {
          ...result,
          items: result.items.map((item: Record<string, unknown>) => withoutExcludedRecordCustomFields(item, exclusion)),
        }
      },
    }
    return wrapped
  }

  /**
   * Get the entity config for a given entity ID.
   */
  getEntityConfig(entityId: EntityId): SearchEntityConfig | undefined {
    return this.entityConfigMap.get(entityId)
  }

  /**
   * Get all configured entity configs.
   */
  getAllEntityConfigs(): SearchEntityConfig[] {
    return Array.from(this.entityConfigMap.values())
  }

  /**
   * Check if an entity is explicitly disabled (`enabled: false`) in registered search configs.
   */
  isEntityDisabled(entityId: EntityId): boolean {
    return this.disabledEntityIds.has(entityId) && !this.entityConfigMap.has(entityId)
  }

  /**
   * Check if an entity is configured for search indexing.
   */
  isEntityEnabled(entityId: EntityId): boolean {
    const config = this.entityConfigMap.get(entityId)
    return config?.enabled !== false
  }

  /**
   * Check if an entity is allowed to be indexed by a specific search strategy.
   */
  isEntityStrategyAllowed(entityId: EntityId, strategyId: SearchStrategyId): boolean {
    return isEntityIndexStrategyAllowed(entityId, strategyId, this.moduleConfigs)
  }

  /**
   * Evaluate the entity's `shouldIndex` gate. Entities without the hook always pass;
   * a hook that throws counts as a rejection (fail closed).
   */
  private async passesIndexGate(
    config: SearchEntityConfig,
    buildContext: SearchBuildContext,
    entityId: EntityId,
    recordId: string,
  ): Promise<boolean> {
    if (!config.shouldIndex) return true
    try {
      return (await config.shouldIndex(buildContext)) === true
    } catch (error) {
      searchDebugWarn('SearchIndexer', 'shouldIndex failed, excluding record', {
        entityId,
        recordId,
        error: error instanceof Error ? error.message : error,
      })
      return false
    }
  }

  /**
   * Index a record in the search service.
   * Records rejected by the entity's `shouldIndex` gate are removed from every strategy instead.
   */
  async indexRecord(params: IndexRecordParams): Promise<void> {
    await this.indexRecordThroughGate(params, this.createCustomFieldExclusionLookup())
  }

  private async indexRecordThroughGate(
    params: IndexRecordParams,
    exclusions: CustomFieldExclusionLookup,
  ): Promise<'indexed' | 'excluded' | 'unconfigured'> {
    const built = await this.buildIndexableRecord(params, exclusions)
    if (built === 'unconfigured' || built === 'excluded') return built
    if (params.strategyId !== undefined) {
      await this.searchService.index(built, params.strategyId)
    } else {
      await this.searchService.index(built)
    }
    return 'indexed'
  }

  private async buildIndexableRecord(
    requested: IndexRecordParams,
    exclusions: CustomFieldExclusionLookup = this.createCustomFieldExclusionLookup(),
  ): Promise<IndexableRecord | 'unconfigured' | 'excluded'> {
    const config = this.entityConfigMap.get(requested.entityId)
    if (!config || config.enabled === false) {
      return 'unconfigured'
    }
    const params = await this.withoutAccessExcludedIndexFields(requested)

    const exclusion = await exclusions(params.entityId, params.tenantId)
    const buildContext: SearchBuildContext = {
      record: withoutExcludedRecordCustomFields(params.record, exclusion),
      customFields: withoutExcludedCustomFields(params.customFields ?? {}, exclusion),
      organizationId: params.organizationId,
      tenantId: params.tenantId,
      queryEngine: this.createBuildQueryEngine(exclusions),
    }

    if (!(await this.passesIndexGate(config, buildContext, params.entityId, params.recordId))) {
      await this.searchService.delete(params.entityId, params.recordId, params.tenantId)
      return 'excluded'
    }

    // Try buildSource first (provides text, presenter, links, checksumSource)
    let text: string | string[] | undefined = config.buildSource ? [] : undefined
    let presenter: SearchResultPresenter | undefined
    let url: string | undefined
    let links: SearchResultLink[] | undefined
    let checksumSource: unknown | undefined
    let vectorSourceExcluded = false

    if (config.buildSource) {
      try {
        const source = await config.buildSource(buildContext)
        vectorSourceExcluded = source === null
        if (source) {
          text = source.text ?? []
          if (source.presenter) presenter = source.presenter
          if (source.links) links = source.links
          if (source.checksumSource !== undefined) checksumSource = source.checksumSource
        }
      } catch (error) {
        searchDebugWarn('SearchIndexer', 'buildSource failed', {
          entityId: params.entityId,
          recordId: params.recordId,
          error: error instanceof Error ? error.message : error,
        })
      }
    }

    // Fall back to formatResult if no presenter from buildSource
    if (!presenter && config.formatResult) {
      try {
        const result = await config.formatResult(buildContext)
        if (result) presenter = result
      } catch (error) {
        searchDebugWarn('SearchIndexer', 'formatResult failed', {
          entityId: params.entityId,
          recordId: params.recordId,
          error: error instanceof Error ? error.message : error,
        })
      }
    }

    // Resolve URL if not already set
    if (!url && config.resolveUrl) {
      try {
        const result = await config.resolveUrl(buildContext)
        if (result) url = result
      } catch (error) {
        searchDebugWarn('SearchIndexer', 'resolveUrl failed', {
          entityId: params.entityId,
          recordId: params.recordId,
          error: error instanceof Error ? error.message : error,
        })
      }
    }

    // Resolve links if not already set
    if (!links && config.resolveLinks) {
      try {
        const result = await config.resolveLinks(buildContext)
        if (result) links = result
      } catch (error) {
        searchDebugWarn('SearchIndexer', 'resolveLinks failed', {
          entityId: params.entityId,
          recordId: params.recordId,
          error: error instanceof Error ? error.message : error,
        })
      }
    }

    applyBuildRecordChanges(buildContext.record, params.record, exclusion)

    return {
      entityId: params.entityId,
      recordId: params.recordId,
      tenantId: params.tenantId,
      organizationId: params.organizationId,
      fields: params.record,
      plaintextExcludedCustomFields: toPlaintextExcludedCustomFields(exclusion),
      presenter,
      url,
      links,
      text,
      checksumSource,
      ...(vectorSourceExcluded ? { [VECTOR_SOURCE_EXCLUDED]: true } : {}),
    }
  }

  private async withoutAccessExcludedIndexFields(params: IndexRecordParams): Promise<IndexRecordParams> {
    if (!this.resolveExcludedIndexFields) return params
    const excluded = new Set(await this.resolveExcludedIndexFields(params.entityId, params.tenantId))
    if (excluded.size === 0) return params
    return {
      ...params,
      record: withoutAccessExcludedFields(params.record, excluded, false),
      ...(params.customFields
        ? { customFields: withoutAccessExcludedFields(params.customFields, excluded, true) }
        : {}),
    }
  }

  /**
   * Index a record by ID (loads the record from database first).
   * Used by workers that only have record identifiers.
   */
  async indexRecordById(params: IndexRecordByIdParams): Promise<{ action: 'indexed' | 'skipped'; reason?: string }> {
    return this.indexRecordByIdWithExclusions(params, this.createCustomFieldExclusionLookup())
  }

  private async indexRecordByIdWithExclusions(
    params: IndexRecordByIdParams,
    exclusions: CustomFieldExclusionLookup,
  ): Promise<{ action: 'indexed' | 'skipped'; reason?: string }> {
    if (!this.queryEngine) {
      return { action: 'skipped', reason: 'queryEngine not available' }
    }

    const config = this.entityConfigMap.get(params.entityId)
    if (!config || config.enabled === false) {
      return { action: 'skipped', reason: 'entity not configured' }
    }

    if (
      params.strategyId !== undefined &&
      !isEntityIndexStrategyAllowed(params.entityId, params.strategyId, this.moduleConfigs)
    ) {
      return { action: 'skipped', reason: `strategy ${params.strategyId} not allowed` }
    }

    // Load record from database
    try {
      const result = await this.queryEngine.query(params.entityId, {
        tenantId: params.tenantId,
        organizationId: params.organizationId ?? undefined,
        filters: { id: params.recordId },
        includeCustomFields: true,
        page: { page: 1, pageSize: 1 },
        skipAutoReindex: true,
        accessSubject: searchIndexAccessSubject(params.tenantId),
      })

      const record = result.items[0] as Record<string, unknown> | undefined
      if (!record) {
        return { action: 'skipped', reason: 'record not found' }
      }

      // Extract custom fields
      const customFields: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(record)) {
        if (key.startsWith('cf:') || key.startsWith('cf_')) {
          customFields[key.slice(3)] = value
        }
      }

      const outcome = await this.indexRecordThroughGate({
        entityId: params.entityId,
        recordId: params.recordId,
        tenantId: params.tenantId,
        organizationId: params.organizationId,
        record,
        customFields,
        ...(params.strategyId !== undefined ? { strategyId: params.strategyId } : {}),
      }, exclusions)

      if (outcome === 'excluded') {
        return { action: 'skipped', reason: 'excluded by shouldIndex' }
      }
      return { action: 'indexed' }
    } catch (error) {
      searchError('SearchIndexer', 'Failed to load record for indexing', {
        entityId: params.entityId,
        recordId: params.recordId,
        error: error instanceof Error ? error.message : error,
      })
      throw error
    }
  }

  /**
   * Index a batch of records by id in a single bulk write.
   * Unlike calling indexRecordById() in a loop, this loads each record fresh
   * (same as indexRecordById) but flushes the whole batch through a single
   * searchService.bulkIndex() call. Strategies that implement bulkIndex then
   * collapse the batch into one write; strategies without it still write per
   * record, at the bounded concurrency SearchService applies.
   */
  async indexRecordsById(params: IndexRecordsByIdParams): Promise<{ indexed: number; skipped: number }> {
    const { items, tenantId, organizationId, strategyId } = params
    if (!this.queryEngine || items.length === 0) {
      return { indexed: 0, skipped: items.length }
    }

    const recordIdsByEntity = new Map<EntityId, string[]>()
    for (const item of items) {
      const list = recordIdsByEntity.get(item.entityId) ?? []
      list.push(item.recordId)
      recordIdsByEntity.set(item.entityId, list)
    }
    const exclusions = this.createCustomFieldExclusionLookup()

    const allRecords: IndexableRecord[] = []
    let skipped = 0

    for (const [entityId, recordIds] of recordIdsByEntity) {
      const config = this.entityConfigMap.get(entityId)
      if (!config || config.enabled === false) {
        skipped += recordIds.length
        continue
      }

      const uniqueRecordIds = Array.from(new Set(recordIds))
      try {
        const result = await queryExportContinuation<Record<string, unknown>>(
          this.queryEngine,
          entityId,
          {
            tenantId,
            organizationId: organizationId ?? undefined,
            filters: { id: { $in: uniqueRecordIds } },
            includeCustomFields: true,
            page: { page: 1, pageSize: uniqueRecordIds.length },
            skipAutoReindex: true,
            accessSubject: searchIndexAccessSubject(tenantId),
          },
          { allowPageOne: true },
        )

        const recordsById = new Map<string, Record<string, unknown>>()
        const unnamedRecords: Record<string, unknown>[] = []
        for (const row of result.items) {
          const rowId = row && typeof row === 'object' && row.id != null ? String(row.id) : ''
          if (rowId) {
            recordsById.set(rowId, row)
          } else if (row && typeof row === 'object') {
            unnamedRecords.push(row)
          }
        }

        const orderedRecords: Record<string, unknown>[] = []
        for (const recordId of uniqueRecordIds) {
          const matched = recordsById.get(recordId)
          if (matched) orderedRecords.push(matched)
        }
        orderedRecords.push(...unnamedRecords)

        if (orderedRecords.length === 0) {
          skipped += recordIds.length
          continue
        }

        const { records: built } = await this.buildIndexableRecords(
          entityId,
          tenantId,
          organizationId ?? null,
          orderedRecords,
          config,
          exclusions,
        )
        skipped += recordIds.length - built.length
        allRecords.push(...built)
      } catch (error) {
        skipped += recordIds.length
        searchError('SearchIndexer', 'Failed to load records for batch indexing', {
          entityId,
          recordCount: recordIds.length,
          error: error instanceof Error ? error.message : error,
        })
        reportSearchError('SearchIndexer', error, 'search.batch_index_load_failed', {
          entityId,
          recordCount: recordIds.length,
        })
      }
    }

    if (allRecords.length > 0) {
      if (strategyId === undefined) {
        await this.searchService.bulkIndex(allRecords)
      } else {
        await this.searchService.bulkIndex(allRecords, strategyId)
      }
    }

    return { indexed: allRecords.length, skipped }
  }

  /**
   * Delete a record from the search index.
   */
  async deleteRecord(params: DeleteRecordParams): Promise<void> {
    if (params.requireAcknowledgement) {
      await this.searchService.delete(params.entityId, params.recordId, params.tenantId, { requireAcknowledgement: true })
      return
    }
    // A type this indexer never indexes (unconfigured or `enabled: false`) has no documents of its
    // own. Some full-text backends key documents by the bare record id across all types, so
    // forwarding the delete could remove an unrelated record of another type that shares the id
    // (for example a client-chosen id). Acknowledged erasure deletes above stay unconditional.
    if (!this.entityConfigMap.has(params.entityId)) return
    await this.searchService.delete(params.entityId, params.recordId, params.tenantId)
  }

  /**
   * Purge all records of an entity type from the search index.
   */
  async purgeEntity(params: PurgeEntityParams): Promise<void> {
    await this.searchService.purge(params.entityId, params.tenantId, params.organizationId)
  }

  /**
   * Reindex an entity via all configured strategies (including vector).
   * This is the general reindex method that works with all search strategies.
   */
  async reindexEntity(params: {
    entityId: EntityId
    tenantId: string
    organizationId?: string | null
    purgeFirst?: boolean
  }): Promise<ReindexResult> {
    if (!this.queryEngine) {
      return {
        success: false,
        entitiesProcessed: 0,
        recordsIndexed: 0,
        errors: [{ entityId: params.entityId, error: 'Query engine not available' }],
      }
    }

    const config = this.entityConfigMap.get(params.entityId)
    if (!config || config.enabled === false) {
      return {
        success: false,
        entitiesProcessed: 0,
        recordsIndexed: 0,
        errors: [{ entityId: params.entityId, error: 'Entity not configured for search' }],
      }
    }

    const result: ReindexResult = {
      success: true,
      entitiesProcessed: 1,
      recordsIndexed: 0,
      errors: [],
    }

    // Optionally purge first
    if (params.purgeFirst) {
      try {
        await this.searchService.purge(params.entityId, params.tenantId, params.organizationId)
      } catch (error) {
        searchDebugWarn('SearchIndexer', 'Failed to purge entity before reindex', {
          entityId: params.entityId,
          error: error instanceof Error ? error.message : error,
        })
      }
    }

    // Paginate through all records
    const exclusions = this.createCustomFieldExclusionLookup()
    let page = 1
    const pageSize = 200
    let hasMore = true

    while (hasMore && page <= MAX_PAGES) {
      try {
        const queryResult = await this.queryEngine.query(params.entityId, {
          tenantId: params.tenantId,
          organizationId: params.organizationId ?? undefined,
          includeCustomFields: true,
          sort: [{ field: 'id', dir: SortDir.Asc }],
          page: { page, pageSize },
          skipAutoReindex: true,
          accessSubject: searchIndexAccessSubject(params.tenantId),
        })

        const items = queryResult.items as Record<string, unknown>[]
        if (items.length === 0) {
          hasMore = false
          break
        }

        // Build and index records
        const { records } = await this.buildIndexableRecords(
          params.entityId,
          params.tenantId,
          params.organizationId ?? null,
          items,
          config,
          exclusions,
        )

        // Bulk index records via SearchService (sends to all strategies)
        if (records.length > 0) {
          try {
            await this.searchService.bulkIndex(records)
            result.recordsIndexed += records.length
          } catch (error) {
            if (result.success) {
              result.success = false
              result.errors.push({
                entityId: params.entityId,
                error: error instanceof Error ? error.message : String(error),
              })
            }
            reportSearchError('SearchIndexer', error, 'search.reindex_write_failed', { entityId: params.entityId })
            searchDebugWarn('SearchIndexer', 'Failed to bulk index records', {
              entityId: params.entityId,
              recordCount: records.length,
              error: error instanceof Error ? error.message : error,
            })
          }
        }

        page++
        hasMore = items.length === pageSize
      } catch (error) {
        result.success = false
        result.errors.push({
          entityId: params.entityId,
          error: error instanceof Error ? error.message : String(error),
        })
        break
      }
    }

    return result
  }

  /**
   * Reindex all enabled entities via all configured strategies.
   */
  async reindexAll(params: {
    tenantId: string
    organizationId?: string | null
    purgeFirst?: boolean
  }): Promise<ReindexResult> {
    const result: ReindexResult = {
      success: true,
      entitiesProcessed: 0,
      recordsIndexed: 0,
      errors: [],
    }

    const enabledEntities = this.listEnabledEntities()

    for (const entityId of enabledEntities) {
      const entityResult = await this.reindexEntity({
        entityId,
        tenantId: params.tenantId,
        organizationId: params.organizationId,
        purgeFirst: params.purgeFirst,
      })

      result.entitiesProcessed++
      result.recordsIndexed += entityResult.recordsIndexed
      result.errors.push(...entityResult.errors)

      if (!entityResult.success) {
        result.success = false
      }
    }

    return result
  }

  /**
   * Bulk index multiple records.
   */
  async bulkIndexRecords(params: IndexRecordParams[]): Promise<void> {
    const indexableRecords: IndexableRecord[] = []
    const exclusions = this.createCustomFieldExclusionLookup()

    for (const param of params) {
      const built = await this.buildIndexableRecord(param, exclusions)
      if (built !== 'unconfigured' && built !== 'excluded') {
        indexableRecords.push(built)
      }
    }

    if (indexableRecords.length > 0) {
      try {
        await this.searchService.bulkIndex(indexableRecords)
      } catch (error) {
        throw new Error(
          `Failed to bulk index ${indexableRecords.length} records: ${
            error instanceof Error ? error.message : error
          }`
        )
      }
    }
  }

  /**
   * List all enabled entity IDs from the module configurations.
   */
  listEnabledEntities(): EntityId[] {
    return Array.from(this.entityConfigMap.keys())
  }

  /**
   * Get the fulltext strategy from the search service.
   */
  private getFulltextStrategy(): FullTextSearchStrategy | undefined {
    const strategy = this.searchService.getStrategy('fulltext')
    if (!strategy) return undefined
    return strategy as FullTextSearchStrategy
  }

  /**
   * Reindex a single entity type to fulltext search.
   * This fetches all records from the database and re-indexes them to fulltext only.
   *
   * When `useQueue` is true, batches are enqueued for background processing by workers.
   * When `useQueue` is false (default), batches are indexed directly (blocking).
   */
  async reindexEntityToFulltext(params: ReindexEntityParams & { run?: ReindexRun }): Promise<ReindexResult> {
    return this.reindexFulltextPages(params)
  }

  private async reindexFulltextPages(
    params: ReindexEntityParams & { run?: ReindexRun },
    resetTenantIndex?: () => Promise<void>,
  ): Promise<ReindexResult> {
    const result: ReindexResult = {
      success: true,
      entitiesProcessed: 0,
      recordsIndexed: 0,
      recordsDropped: 0,
      jobsEnqueued: 0,
      errors: [],
    }

    if (params.run && !await params.run.isActive()) return result
    if (!isEntityIndexStrategyAllowed(params.entityId, 'fulltext', this.moduleConfigs)) return result

    const fulltext = this.getFulltextStrategy()
    if (!fulltext) {
      result.success = false
      result.errors.push({ entityId: params.entityId, error: 'Fulltext strategy not available' })
      return result
    }

    // If useQueue is requested but no queue is available, return error
    if (params.useQueue && !this.fulltextQueue) {
      result.success = false
      result.errors.push({ entityId: params.entityId, error: 'Fulltext queue not configured for queue-based reindexing' })
      return result
    }

    if (!this.queryEngine) {
      result.success = false
      result.errors.push({ entityId: params.entityId, error: 'QueryEngine not available for reindexing' })
      return result
    }

    const config = this.entityConfigMap.get(params.entityId)
    if (!config) {
      result.success = false
      result.errors.push({ entityId: params.entityId, error: 'Entity not configured for search' })
      return result
    }

    try {
      params.onProgress?.({
        entityId: params.entityId,
        phase: 'starting',
        processed: 0,
      })

      if (params.recreateIndex !== false && !canScopedPurge(fulltext)) {
        result.success = false
        result.errors.push({ entityId: params.entityId, error: scopedPurgeUnsupportedError(fulltext) })
        return result
      }

      // Fetch and index records with keyset pagination
      const queue = this.fulltextQueue
      const useQueue = Boolean(params.useQueue && queue)
      const exclusions = useQueue ? null : this.createCustomFieldExclusionLookup()
      const pageSize = 200
      let lastId: string | null = null
      let batchNumber = 1
      let totalProcessed = 0
      let jobsEnqueued = 0

      for (;;) {
        params.onProgress?.({
          entityId: params.entityId,
          phase: 'fetching',
          processed: totalProcessed,
        })

        try {
          const queryOptions: QueryOptions = {
            tenantId: params.tenantId,
            organizationId: params.organizationId ?? undefined,
            ...(useQueue ? { fields: ['id'], decryptEncryptedFields: false } : {}),
            ...(lastId !== null ? { filters: { id: { $gt: lastId } } } : {}),
            sort: [{ field: 'id', dir: SortDir.Asc }],
            page: { page: 1, pageSize },
            skipAutoReindex: true,
            accessSubject: searchIndexAccessSubject(params.tenantId),
          }
          const queryResult = await queryExportContinuation<Record<string, unknown>>(
            this.queryEngine,
            params.entityId,
            queryOptions,
            { allowPageOne: true },
          )

          if (batchNumber === 1) {
            if (params.run && !await params.run.isActive()) break
            if (resetTenantIndex) await resetTenantIndex()
            else if (params.recreateIndex !== false && canScopedPurge(fulltext)) {
              await fulltext.purge(params.entityId, params.tenantId, params.organizationId ?? null)
            }
          }
          if (!queryResult.items.length) {
            break
          }

          let pageLastId: string | null = null
          for (const item of queryResult.items) {
            const rawId = item && typeof item === 'object' ? item.id : undefined
            const recordId = rawId != null ? String(rawId) : ''
            if (recordId) {
              pageLastId = recordId
            }
          }

          if (lastId !== null && (!pageLastId || pageLastId === lastId)) {
            searchWarn('SearchIndexer', 'Fulltext reindex keyset cursor did not advance; stopping pagination', {
              entityId: params.entityId,
              batchNumber,
              lastId,
              pageLastId,
            })
            break
          }

          params.onProgress?.({
            entityId: params.entityId,
            phase: 'indexing',
            processed: totalProcessed,
          })

          if (useQueue && queue) {
            // Enqueue batch for background processing - only pass minimal references.
            // Worker will load fresh data from the database and evaluate callbacks/gates.
            const batchRecords: Array<{ entityId: EntityId; recordId: string }> = []
            for (const item of queryResult.items) {
              const rawId = item && typeof item === 'object' ? item.id : undefined
              const recordId = rawId != null ? String(rawId) : ''
              if (!recordId) {
                searchDebugWarn('SearchIndexer', 'Skipping item without id', {
                  entityId: params.entityId,
                  itemKeys: item && typeof item === 'object' ? Object.keys(item) : [],
                })
                result.recordsDropped = (result.recordsDropped ?? 0) + 1
                continue
              }
              batchRecords.push({ entityId: params.entityId, recordId })
            }

            if (batchRecords.length > 0) {
              const publish = (batchIndex?: number) => queue.enqueue({
                jobType: 'batch-index',
                tenantId: params.tenantId,
                organizationId: params.organizationId,
                records: batchRecords,
                reindexGeneration: params.run?.generation ?? null,
                batchIndex,
              })
              if (params.run) {
                if (!await params.run.enqueue(publish)) break
              } else {
                await publish()
              }
              jobsEnqueued += 1
              totalProcessed += batchRecords.length
            }
          } else {
            // Direct indexing (blocking)
            const { records: indexableRecords, dropped } = await this.buildIndexableRecords(
              params.entityId,
              params.tenantId,
              params.organizationId ?? null,
              queryResult.items,
              config,
              exclusions ?? undefined,
            )
            result.recordsDropped = (result.recordsDropped ?? 0) + dropped

            if (indexableRecords.length > 0) {
              if (params.run && !await params.run.isActive()) break
              try {
                await fulltext.bulkIndex(indexableRecords)
                totalProcessed += indexableRecords.length
              } catch (indexError) {
                result.success = false
                reportSearchError('SearchIndexer', indexError, 'search.reindex_write_failed', { entityId: params.entityId, strategy: 'fulltext' })
                const errorMsg = indexError instanceof Error ? indexError.message : String(indexError)
                result.errors.push({
                  entityId: params.entityId,
                  error: `Batch ${batchNumber} failed: ${errorMsg}`,
                })
              }
            }
          }

          if (queryResult.items.length < pageSize || !pageLastId || (params.run && !await params.run.isActive())) {
            break
          }
          lastId = pageLastId
          batchNumber += 1
        } catch (queryError) {
          result.success = false
          reportSearchError('SearchIndexer', queryError, 'search.reindex_batch_failed', { entityId: params.entityId, strategy: 'fulltext' })
          if (batchNumber === 1) throw queryError
          const errorMsg = queryError instanceof Error ? queryError.message : String(queryError)
          result.errors.push({
            entityId: params.entityId,
            error: `Query failed: ${errorMsg}`,
          })
          break
        }
      }

      result.entitiesProcessed = 1
      result.recordsIndexed = totalProcessed
      result.jobsEnqueued = jobsEnqueued

      params.onProgress?.({
        entityId: params.entityId,
        phase: 'complete',
        processed: totalProcessed,
        total: totalProcessed,
      })
    } catch (error) {
      result.success = false
      result.errors.push({
        entityId: params.entityId,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    return result
  }

  /**
   * Reindex all enabled entities to fulltext search.
   *
   * When `useQueue` is true, batches are enqueued for background processing by workers.
   * When `useQueue` is false (default), batches are indexed directly (blocking).
   */
  async reindexAllToFulltext(params: ReindexAllParams & { run?: ReindexRun }): Promise<ReindexResult> {
    const result: ReindexResult = {
      success: true,
      entitiesProcessed: 0,
      recordsIndexed: 0,
      recordsDropped: 0,
      jobsEnqueued: 0,
      errors: [],
    }

    if (params.run && !await params.run.isActive()) return result
    const fulltext = this.getFulltextStrategy()
    if (!fulltext) {
      result.success = false
      result.errors.push({ entityId: 'all' as EntityId, error: 'Fulltext strategy not available' })
      return result
    }

    const clearIndex = params.recreateIndex !== false
    const organizationScoped = typeof params.organizationId === 'string' && params.organizationId.trim().length > 0
    let resetTenantIndex: (() => Promise<void>) | undefined
    if (clearIndex && !organizationScoped) {
      if (!fulltext.capabilities || fulltext.capabilities.supportsRecreateIndex) {
        resetTenantIndex = () => fulltext.recreateIndex(params.tenantId)
      } else if (fulltext.capabilities.supportsClearIndex) {
        resetTenantIndex = () => fulltext.clearIndex(params.tenantId)
      }
    }
    const purgeEachEntity = clearIndex && !resetTenantIndex
    if (purgeEachEntity && !canScopedPurge(fulltext)) {
      result.success = false
      result.errors.push({ entityId: 'all' as EntityId, error: scopedPurgeUnsupportedError(fulltext) })
      return result
    }

    const entities = this.listEnabledEntities().filter((entityId) => this.isEntityStrategyAllowed(entityId, 'fulltext'))
    if (!entities.length && resetTenantIndex) await resetTenantIndex()

    for (const entityId of entities) {
      if (params.run && !await params.run.isActive()) break
      const entityResult = await this.reindexFulltextPages({
        entityId,
        tenantId: params.tenantId,
        organizationId: params.organizationId,
        recreateIndex: purgeEachEntity,
        onProgress: params.onProgress,
        useQueue: params.useQueue,
        run: params.run,
      }, resetTenantIndex)

      result.entitiesProcessed += entityResult.entitiesProcessed
      result.recordsIndexed += entityResult.recordsIndexed
      result.recordsDropped = (result.recordsDropped ?? 0) + (entityResult.recordsDropped ?? 0)
      result.jobsEnqueued = (result.jobsEnqueued ?? 0) + (entityResult.jobsEnqueued ?? 0)
      result.errors.push(...entityResult.errors)

      if (!entityResult.success) {
        result.success = false
        if (resetTenantIndex && !entityResult.entitiesProcessed) break
      }
      if (entityResult.entitiesProcessed) resetTenantIndex = undefined
    }

    return result
  }

  /**
   * Reindex a single entity type to vector search.
   * This fetches all records from the database and enqueues them for vector indexing.
   *
   * When `useQueue` is true (default), record IDs are enqueued for background processing by workers.
   * When `useQueue` is false, records are indexed directly (blocking).
   */
  async reindexEntityToVector(params: ReindexEntityParams & { purgeFirst?: boolean; run?: ReindexRun }): Promise<ReindexResult> {
    searchDebug('SearchIndexer', 'reindexEntityToVector called', {
      entityId: params.entityId,
      tenantId: params.tenantId,
      organizationId: params.organizationId,
      useQueue: params.useQueue,
      purgeFirst: params.purgeFirst,
    })

    const result: ReindexResult = {
      success: true,
      entitiesProcessed: 0,
      recordsIndexed: 0,
      recordsDropped: 0,
      jobsEnqueued: 0,
      errors: [],
    }

    if (params.run && !await params.run.isActive()) return result
    if (!isEntityIndexStrategyAllowed(params.entityId, 'vector', this.moduleConfigs)) return result

    // If useQueue is requested but no queue is available, return error
    if (params.useQueue !== false && !this.vectorQueue) {
      result.success = false
      result.errors.push({ entityId: params.entityId, error: 'Vector queue not configured for queue-based reindexing' })
      return result
    }

    if (!this.queryEngine) {
      result.success = false
      result.errors.push({ entityId: params.entityId, error: 'QueryEngine not available for reindexing' })
      return result
    }

    const config = this.entityConfigMap.get(params.entityId)
    if (!config) {
      result.success = false
      result.errors.push({ entityId: params.entityId, error: 'Entity not configured for search' })
      return result
    }

    try {
      params.onProgress?.({
        entityId: params.entityId,
        phase: 'starting',
        processed: 0,
      })

      // Optionally purge vector index first
      if (params.purgeFirst) {
        try {
          await this.searchService.purge(params.entityId, params.tenantId, params.organizationId)
        } catch (error) {
          searchDebugWarn('SearchIndexer', 'Failed to purge entity before vector reindex', {
            entityId: params.entityId,
            error: error instanceof Error ? error.message : error,
          })
        }
      }

      // Fetch and enqueue records with pagination
      const pageSize = 200
      let page = 1
      let totalProcessed = 0
      let jobsEnqueued = 0
      const exclusions = this.createCustomFieldExclusionLookup()

      for (;;) {
        params.onProgress?.({
          entityId: params.entityId,
          phase: 'fetching',
          processed: totalProcessed,
        })

        const queryResult = await this.queryEngine.query(params.entityId, {
          tenantId: params.tenantId,
          organizationId: params.organizationId ?? undefined,
          // Vector reindex only reads `id` to enqueue/reload each record; skip decryption and extra columns (#5845).
          fields: ['id'],
          decryptEncryptedFields: false,
          sort: [{ field: 'id', dir: SortDir.Asc }],
          page: { page, pageSize },
          skipAutoReindex: true,
          accessSubject: searchIndexAccessSubject(params.tenantId),
        })

        if (!queryResult.items.length) break

        params.onProgress?.({
          entityId: params.entityId,
          phase: 'indexing',
          processed: totalProcessed,
          total: queryResult.total,
        })

        // Build batch of record references
        const batchRecords: VectorBatchRecord[] = []
        for (const item of queryResult.items) {
          const recordId = String((item as Record<string, unknown>).id ?? '')
          if (!recordId) {
            result.recordsDropped = (result.recordsDropped ?? 0) + 1
            continue
          }
          batchRecords.push({
            entityId: params.entityId,
            recordId,
          })
        }

        // Enqueue batch for background processing or index directly
        if (batchRecords.length > 0) {
          const queue = this.vectorQueue
          if (params.useQueue !== false && queue) {
            const publish = (batchIndex?: number) => queue.enqueue({
              jobType: 'batch-index',
              tenantId: params.tenantId,
              organizationId: params.organizationId ?? null,
              records: batchRecords,
              reindexGeneration: params.run?.generation ?? null,
              batchIndex,
            })
            if (params.run) {
              if (!await params.run.enqueue(publish)) break
            } else {
              await publish()
            }
            jobsEnqueued += 1
            totalProcessed += batchRecords.length
            result.jobsEnqueued = jobsEnqueued
            result.recordsIndexed = totalProcessed
            searchDebug('SearchIndexer', 'Enqueued batch for vector indexing', {
              entityId: params.entityId,
              batchSize: batchRecords.length,
              jobsEnqueued,
              totalProcessed,
            })
          } else {
            // Direct indexing (blocking) - index each record via SearchService
            for (const { entityId, recordId } of batchRecords) {
              try {
                await this.indexRecordByIdWithExclusions({
                  entityId: entityId as EntityId,
                  recordId,
                  tenantId: params.tenantId,
                  organizationId: params.organizationId,
                }, exclusions)
                totalProcessed++
              } catch (error) {
                if (result.success) {
                  result.success = false
                  result.errors.push({
                    entityId,
                    error: error instanceof Error ? error.message : String(error),
                  })
                }
                reportSearchError('SearchIndexer', error, 'search.reindex_write_failed', { entityId, strategy: 'vector' })
                searchDebugWarn('SearchIndexer', 'Failed to index record to vector', {
                  entityId,
                  recordId,
                  error: error instanceof Error ? error.message : error,
                })
              }
            }
          }
        }

        if (queryResult.items.length < pageSize) break
        page += 1

        // Safety check to prevent infinite loops
        if (page > MAX_PAGES) {
          searchDebugWarn('SearchIndexer', 'Reached MAX_PAGES limit, stopping pagination', {
            entityId: params.entityId,
            maxPages: MAX_PAGES,
            totalProcessed,
          })
          break
        }
      }

      result.entitiesProcessed = 1
      result.recordsIndexed = totalProcessed
      result.jobsEnqueued = jobsEnqueued

      params.onProgress?.({
        entityId: params.entityId,
        phase: 'complete',
        processed: totalProcessed,
        total: totalProcessed,
      })
    } catch (error) {
      result.success = false
      result.errors.push({
        entityId: params.entityId,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    return result
  }

  /**
   * Reindex all enabled entities to vector search.
   *
   * When `useQueue` is true (default), batches are enqueued for background processing by workers.
   * When `useQueue` is false, batches are indexed directly (blocking).
   */
  async reindexAllToVector(params: ReindexAllParams & { purgeFirst?: boolean; run?: ReindexRun }): Promise<ReindexResult> {
    const result: ReindexResult = {
      success: true,
      entitiesProcessed: 0,
      recordsIndexed: 0,
      recordsDropped: 0,
      jobsEnqueued: 0,
      errors: [],
    }

    const entities = this.listEnabledEntities()
    for (const entityId of entities) {
      if (params.run && !await params.run.isActive()) break
      const entityResult = await this.reindexEntityToVector({
        run: params.run,
        entityId,
        tenantId: params.tenantId,
        organizationId: params.organizationId,
        onProgress: params.onProgress,
        useQueue: params.useQueue,
        purgeFirst: params.purgeFirst,
      })

      result.entitiesProcessed += entityResult.entitiesProcessed
      result.recordsIndexed += entityResult.recordsIndexed
      result.recordsDropped = (result.recordsDropped ?? 0) + (entityResult.recordsDropped ?? 0)
      result.jobsEnqueued = (result.jobsEnqueued ?? 0) + (entityResult.jobsEnqueued ?? 0)
      result.errors.push(...entityResult.errors)

      if (!entityResult.success) {
        result.success = false
      }
    }

    return result
  }

  /**
   * Build IndexableRecords from raw query results.
   * Returns records and count of dropped items (missing id or other validation failures).
   */
  private async buildIndexableRecords(
    entityId: EntityId,
    tenantId: string,
    organizationId: string | null,
    items: Record<string, unknown>[],
    config: SearchEntityConfig,
    exclusions: CustomFieldExclusionLookup = this.createCustomFieldExclusionLookup(),
  ): Promise<{ records: IndexableRecord[]; dropped: number; excluded: number }> {
    const records: IndexableRecord[] = []
    let dropped = 0
    let excluded = 0
    const exclusion = await exclusions(entityId, tenantId)
    const plaintextExcludedCustomFields = toPlaintextExcludedCustomFields(exclusion)
    const buildQueryEngine = this.createBuildQueryEngine(exclusions)
    const accessExcluded = new Set(
      this.resolveExcludedIndexFields ? await this.resolveExcludedIndexFields(entityId, tenantId) : [],
    )

    if (items.length > 0) {
      searchDebug('SearchIndexer', 'Sample item structure', {
        entityId,
        sampleKeys: Object.keys(items[0]),
        hasId: 'id' in items[0],
      })
    }

    for (const sourceItem of items) {
      const item = accessExcluded.size > 0 ? withoutAccessExcludedFields(sourceItem, accessExcluded, false) : sourceItem
      const recordId = String(item.id ?? '')
      if (!recordId) {
        searchDebugWarn('SearchIndexer', 'Skipping item without id', { entityId, itemKeys: Object.keys(item) })
        dropped++
        continue
      }

      // Extract custom fields from record
      const customFields: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(item)) {
        if (key.startsWith('cf:') || key.startsWith('cf_')) {
          const cfKey = key.slice(3) // Remove 'cf:' or 'cf_' prefix (both are 3 chars)
          customFields[cfKey] = value
        }
      }

      const recordOrganizationId = typeof item.organization_id === 'string' || item.organization_id === null
        ? item.organization_id
        : organizationId
      const buildContext: SearchBuildContext = {
        record: withoutExcludedRecordCustomFields(item, exclusion),
        customFields: withoutExcludedCustomFields(customFields, exclusion),
        organizationId: recordOrganizationId,
        tenantId,
        queryEngine: buildQueryEngine,
      }

      if (!(await this.passesIndexGate(config, buildContext, entityId, recordId))) {
        await this.searchService.delete(entityId, recordId, tenantId)
        excluded++
        continue
      }

      // Try buildSource first (provides text, presenter, links, checksumSource)
      let text: string | string[] | undefined = config.buildSource ? [] : undefined
      let presenter: SearchResultPresenter | undefined
      let url: string | undefined
      let links: SearchResultLink[] | undefined
      let checksumSource: unknown | undefined
      let vectorSourceExcluded = false

      if (config.buildSource) {
        try {
          const source = await config.buildSource(buildContext)
          vectorSourceExcluded = source === null
          if (source) {
            text = source.text ?? []
            if (source.presenter) presenter = source.presenter
            if (source.links) links = source.links
            if (source.checksumSource !== undefined) checksumSource = source.checksumSource
          }
        } catch (err) {
          searchDebugWarn('SearchIndexer', 'buildSource failed', {
            entityId,
            recordId,
            error: err instanceof Error ? err.message : err,
          })
        }
      }

      // Fall back to formatResult if no presenter from buildSource
      if (!presenter && config.formatResult) {
        try {
          const result = await config.formatResult(buildContext)
          if (result) presenter = result
        } catch {
          // Skip presenter on error
        }
      }

      // Resolve URL if not already set
      if (!url && config.resolveUrl) {
        try {
          const result = await config.resolveUrl(buildContext)
          if (result) url = result
        } catch {
          // Skip URL on error
        }
      }

      // Resolve links if not already set
      if (!links && config.resolveLinks) {
        try {
          const result = await config.resolveLinks(buildContext)
          if (result) links = result
        } catch {
          // Skip links on error
        }
      }

      applyBuildRecordChanges(buildContext.record, item, exclusion)

      records.push({
        entityId,
        recordId,
        tenantId,
        organizationId: recordOrganizationId,
        fields: item,
        plaintextExcludedCustomFields,
        presenter,
        url,
        links,
        text,
        checksumSource,
        ...(vectorSourceExcluded ? { [VECTOR_SOURCE_EXCLUDED]: true } : {}),
      })
    }

    searchDebug('SearchIndexer', 'Finished building records', {
      entityId,
      inputCount: items.length,
      outputCount: records.length,
      dropped,
      excluded,
    })

    return { records, dropped, excluded }
  }
}
