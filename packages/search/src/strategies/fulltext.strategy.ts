import type {
  SearchStrategy,
  SearchStrategyId,
  SearchOptions,
  SearchResult,
  SearchResultPresenter,
  IndexableRecord,
} from '../types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { extractSearchableFields, FulltextProviderError, type EncryptionMapEntry, type FulltextProviderCapabilities, type FullTextSearchDriverConfig } from '@open-mercato/shared/lib/search/fulltext-provider'
import { plaintextSearchFields } from '../lib/plaintext-fields'
import { STRATEGY_AVAILABILITY_CACHE_KEY, type StrategyAvailabilityCacheKey } from '../service'
import type {
  FullTextSearchDriver,
  FullTextSearchDocument,
  FullTextSearchHit,
  DocumentLookupKey,
  ListDocumentIdsOptions,
  IndexStats,
} from '../fulltext/types'

function projectPresenter(
  presenter: SearchResultPresenter | null | undefined,
): SearchResultPresenter | undefined {
  if (!presenter) return undefined
  return {
    title: presenter.title,
    ...(presenter.subtitle != null ? { subtitle: presenter.subtitle } : {}),
    ...(presenter.icon != null ? { icon: presenter.icon } : {}),
  }
}

/**
 * FullTextSearchStrategy provides full-text fuzzy search using a pluggable driver.
 * Default driver is Meilisearch, but can be swapped for Algolia, Elasticsearch, etc.
 */
export class FullTextSearchStrategy implements SearchStrategy {
  readonly id: SearchStrategyId = 'fulltext'
  readonly name = 'Full-Text Search'
  readonly priority = 30 // Highest priority when available

  get supportsFieldFilter(): boolean {
    return this.driver.supportsFieldFilter === true
  }

  constructor(
    private readonly driver: FullTextSearchDriver,
    private readonly projection?: FullTextSearchDriverConfig,
    readonly capabilities?: FulltextProviderCapabilities,
    private readonly probe?: () => Promise<{ status: string }>,
  ) {}

  /** @internal */
  [STRATEGY_AVAILABILITY_CACHE_KEY](): StrategyAvailabilityCacheKey {
    return { target: this.probe ?? this.driver }
  }

  async isAvailable(): Promise<boolean> {
    return this.probe ? (await this.probe()).status === 'ready' : this.driver.isHealthy()
  }

  async ensureReady(): Promise<void> {
    return this.driver.ensureReady()
  }

  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    if (options.indexDocFilter) return []
    if (options.accessRestrictions?.length) return []
    const allowedFields = options.fields !== undefined
      ? Array.from(new Set(
          options.fields
            .map((value) => (typeof value === 'string' ? value.trim() : ''))
            .filter((value) => value.length > 0),
        ))
      : undefined
    if (allowedFields !== undefined) {
      if (!this.supportsFieldFilter || allowedFields.length === 0) return []
    }
    if (Array.isArray(options.organizationIds)) {
      const organizationIds = options.organizationIds
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter((value) => value.length > 0)
      if (!options.organizationId && organizationIds.length === 0) return []
    }

    const hits = await this.driver.search(query, {
      tenantId: options.tenantId,
      organizationId: options.organizationId,
      organizationIds: options.organizationIds,
      entityTypes: options.entityTypes,
      limit: options.limit,
      offset: options.offset,
      ...(allowedFields !== undefined ? { fields: allowedFields } : {}),
    })

    return hits.map((hit) => this.mapHitToResult(hit))
  }

  async index(record: IndexableRecord): Promise<void> {
    const doc = await this.mapRecordToDocument(record)
    await this.driver.index(doc)
  }

  async delete(entityId: EntityId, recordId: string, tenantId: string): Promise<void> {
    return this.driver.delete(recordId, tenantId)
  }

  async deleteAndWait(_entityId: EntityId, recordId: string, tenantId: string): Promise<void> {
    if (!this.driver.deleteAndWait) {
      throw new Error('[internal] Full-text driver cannot acknowledge deletion')
    }
    await this.driver.deleteAndWait(recordId, tenantId)
  }

  async bulkIndex(records: IndexableRecord[]): Promise<void> {
    const encryptedFieldsByEntity = await this.resolveEncryptedFieldsForBatch(records)
    if (!this.driver.bulkIndex) {
      // Fallback to sequential indexing
      for (const record of records) {
        const doc = await this.mapRecordToDocument(record, encryptedFieldsByEntity)
        await this.driver.index(doc)
      }
      return
    }

    const docs = await Promise.all(
      records.map((record) => this.mapRecordToDocument(record, encryptedFieldsByEntity)),
    )
    return this.driver.bulkIndex(docs)
  }

  /**
   * Whether one entity's documents (optionally one organization's) can be removed without
   * touching the rest of the tenant index: natively through `driver.purge`, or by enumerating
   * them with `driver.listDocumentIds` and deleting them one by one.
   */
  canPurge(): boolean {
    if (this.capabilities) return this.capabilities.supportsPurge
    return typeof this.driver.purge === 'function' || typeof this.driver.listDocumentIds === 'function'
      || typeof this.driver.listDocumentIdsPage === 'function'
  }

  async purge(entityId: EntityId, tenantId: string, organizationId?: string | null): Promise<void> {
    if (this.capabilities && !this.capabilities.supportsPurge) {
      throw new FulltextProviderError('unsupported_operation', { retryable: false })
    }
    if (this.driver.purge) {
      return this.driver.purge(entityId, tenantId, organizationId)
    }
    if (!this.driver.listDocumentIds && !this.driver.listDocumentIdsPage) {
      throw new FulltextProviderError('unsupported_operation', { retryable: false })
    }
    const recordIds = await this.listAllDocumentIds(entityId, tenantId, organizationId ?? null)
    for (const recordId of recordIds) {
      await this.driver.delete(recordId, tenantId)
    }
  }

  private async listAllDocumentIds(
    entityId: EntityId,
    tenantId: string,
    organizationId: string | null,
  ): Promise<string[]> {
    const pageSize = 1000
    const recordIds = new Set<string>()
    if (this.driver.listDocumentIdsPage) {
      const seenCursors = new Set<string>()
      let cursor: string | null = null
      do {
        const page = await this.driver.listDocumentIdsPage(entityId, tenantId, { cursor, limit: pageSize, organizationId })
        for (const recordId of page.ids) recordIds.add(recordId)
        cursor = page.nextCursor
        if (cursor !== null) {
          if (seenCursors.has(cursor)) throw new FulltextProviderError('partial_failure', { retryable: true })
          seenCursors.add(cursor)
        }
      } while (cursor !== null)
      return [...recordIds]
    }
    const listDocumentIds = this.driver.listDocumentIds
    if (!listDocumentIds) return []
    for (let offset = 0; ; offset += pageSize) {
      const page = await listDocumentIds.call(this.driver, entityId, tenantId, {
        offset,
        limit: pageSize,
        organizationId,
      })
      const knownCount = recordIds.size
      for (const recordId of page) recordIds.add(recordId)
      if (page.length < pageSize || recordIds.size === knownCount) break
    }
    return [...recordIds]
  }

  // Additional methods exposed for enrichment and admin purposes
  // These delegate to optional driver methods

  async clearIndex(tenantId: string): Promise<void> {
    if ((this.capabilities && !this.capabilities.supportsClearIndex) || !this.driver.clearIndex) {
      throw new FulltextProviderError('unsupported_operation', { retryable: false })
    }
    return this.driver.clearIndex(tenantId)
  }

  canClearOrganization(): boolean {
    return this.capabilities?.supportsPurge !== false && typeof this.driver.clearOrganization === 'function'
  }

  async clearOrganization(tenantId: string, organizationId: string, entityId?: EntityId): Promise<void> {
    if (!this.driver.clearOrganization) {
      throw new Error('[internal] Fulltext driver does not support organization-scoped clearing')
    }
    await this.driver.clearOrganization(tenantId, organizationId, entityId)
  }

  async recreateIndex(tenantId: string): Promise<void> {
    if ((this.capabilities && !this.capabilities.supportsRecreateIndex) || !this.driver.recreateIndex) {
      throw new FulltextProviderError('unsupported_operation', { retryable: false })
    }
    return this.driver.recreateIndex(tenantId)
  }

  async getDocuments(
    ids: DocumentLookupKey[],
    tenantId: string
  ): Promise<Map<string, SearchResult>> {
    if (!this.driver.getDocuments) {
      return new Map()
    }

    const hits = await this.driver.getDocuments(ids, tenantId)
    const result = new Map<string, SearchResult>()

    for (const [key, hit] of hits) {
      result.set(key, this.mapHitToResult(hit))
    }

    return result
  }

  async getIndexStats(tenantId: string): Promise<IndexStats | null> {
    if (!this.driver.getIndexStats) {
      return null
    }
    return this.driver.getIndexStats(tenantId)
  }

  async getEntityCounts(tenantId: string): Promise<Record<string, number> | null> {
    if (!this.driver.getEntityCounts) {
      return null
    }
    return this.driver.getEntityCounts(tenantId)
  }

  async listDocumentIds(
    entityId: EntityId,
    tenantId: string,
    options?: ListDocumentIdsOptions
  ): Promise<string[] | null> {
    if (!this.driver.listDocumentIds) {
      return null
    }
    return this.driver.listDocumentIds(entityId, tenantId, options)
  }

  get driverId(): string {
    return this.driver.id
  }

  private mapHitToResult(hit: FullTextSearchHit): SearchResult {
    return {
      entityId: hit.entityId,
      recordId: hit.recordId,
      score: hit.score,
      source: this.id,
      organizationId: hit.organizationId ?? null,
      presenter: projectPresenter(hit.presenter),
      url: hit.url,
      links: hit.links,
      metadata: hit.metadata,
    }
  }

  private async resolveEncryptedFieldsForBatch(
    records: IndexableRecord[],
  ): Promise<Map<EntityId, EncryptionMapEntry[]> | undefined> {
    const resolver = this.projection?.encryptionMapResolver
    if (!resolver || records.length === 0) return undefined
    const uniqueEntityIds = [...new Set(records.map((record) => record.entityId))]
    const entries = await Promise.all(
      uniqueEntityIds.map(async (entityId) => [entityId, await resolver(entityId)] as const),
    )
    return new Map(entries)
  }

  private async mapRecordToDocument(
    record: IndexableRecord,
    encryptedFieldsByEntity?: Map<EntityId, EncryptionMapEntry[]>,
  ): Promise<FullTextSearchDocument> {
    const resolver = this.projection?.encryptionMapResolver
    const plaintext = plaintextSearchFields(record)
    const encryptedFields = encryptedFieldsByEntity?.has(record.entityId)
      ? encryptedFieldsByEntity.get(record.entityId)
      : await resolver?.(record.entityId)
    const fields = this.projection ? extractSearchableFields(plaintext, {
      encryptedFields,
      fieldPolicy: this.projection.fieldPolicyResolver?.(record.entityId),
    }) : plaintext
    const presenter = resolver && record.presenter
      ? { ...record.presenter, title: '', subtitle: undefined }
      : record.presenter
    const links = resolver
      ? record.links?.map((link) => ({ ...link, label: link.kind === 'primary' ? 'Open' : 'View' }))
      : record.links
    return {
      recordId: record.recordId,
      entityId: record.entityId,
      tenantId: record.tenantId,
      organizationId: record.organizationId,
      fields,
      presenter,
      url: record.url,
      links,
    }
  }
}
