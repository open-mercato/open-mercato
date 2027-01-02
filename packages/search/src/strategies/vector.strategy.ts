import { isEncryptedReadEnabled } from '@open-mercato/shared/lib/encryption/readGate'
import { createHash } from 'crypto'
import type {
  SearchStrategy,
  SearchStrategyId,
  SearchOptions,
  SearchResult,
  SearchResultPresenter,
  IndexableRecord,
} from '../types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { SearchFieldPolicy } from '@open-mercato/shared/modules/search'
import type { VectorDriver, VectorDriverDocument, VectorDriverListParams } from '../vector/types'
import { searchDebugWarn } from '../lib/debug'
import { plaintextSearchFields } from '../lib/plaintext-fields'
import { extractSearchableFields } from '../lib/field-policy'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { decryptVectorResultFields } from '../vector/lib/result-decryption'
import { STRATEGY_AVAILABILITY_CACHE_KEY, type StrategyAvailabilityCacheKey } from '../service'

/** @internal Marks an explicit vector opt-out returned by a configured source. */
export const VECTOR_SOURCE_EXCLUDED = Symbol('vectorSourceExcluded')

/**
 * Embedding service interface - minimal subset needed by VectorSearchStrategy.
 */
export interface EmbeddingService {
  createEmbedding(text: string, options?: { purpose?: 'document' | 'query' }): Promise<number[]>
  available: boolean
}

/**
 * Configuration for VectorSearchStrategy.
 */
export type VectorStrategyConfig = {
  /** Default limit for search results */
  defaultLimit?: number
  encryptionService?: TenantDataEncryptionService | null
  /** Field policy of an entity, applied to the text built for records whose config has no `buildSource` */
  fieldPolicyResolver?: (entityId: EntityId) => SearchFieldPolicy | undefined
}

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

function normalizeOrganizationIds(options: SearchOptions): string[] | null {
  const single = typeof options.organizationId === 'string' ? options.organizationId.trim() : ''
  if (single) return [single]
  if (!Array.isArray(options.organizationIds)) return null
  return Array.from(new Set(
    options.organizationIds
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .filter((value) => value.length > 0),
  ))
}

/**
 * VectorSearchStrategy provides semantic search using embeddings.
 * It wraps the existing vector module infrastructure.
 */
export class VectorSearchStrategy implements SearchStrategy {
  readonly id: SearchStrategyId = 'vector'
  readonly name = 'Vector Search'
  readonly priority = 20 // Medium priority

  get supportsIndexDocFilter(): boolean {
    return this.vectorDriver.supportsIndexDocFilter === true
  }

  get supportsAccessTerms(): boolean {
    return this.vectorDriver.supportsAccessTerms === true
  }

  private readonly defaultLimit: number
  private readonly encryptionService: TenantDataEncryptionService | null
  private readonly fieldPolicyResolver: VectorStrategyConfig['fieldPolicyResolver']
  private ready = false
  private readyPromise: Promise<void> | null = null

  constructor(
    private readonly embeddingService: EmbeddingService,
    private readonly vectorDriver: VectorDriver,
    config?: VectorStrategyConfig,
  ) {
    this.defaultLimit = config?.defaultLimit ?? 20
    this.encryptionService = config?.encryptionService ?? null
    this.fieldPolicyResolver = config?.fieldPolicyResolver
  }

  /** @internal */
  [STRATEGY_AVAILABILITY_CACHE_KEY](): StrategyAvailabilityCacheKey {
    return {
      target: this.vectorDriver,
      variant: this.embeddingService.available ? 'embedding-ready' : 'embedding-unavailable',
    }
  }

  async isAvailable(): Promise<boolean> {
    if (!this.embeddingService.available) return false
    // A configured embedding provider says nothing about the vector store. When the
    // store cannot serve writes (pgvector extension missing), reporting availability
    // here makes SearchService call ensureReady() for every record and fail the whole
    // index/delete operation. Drivers without a probe keep the previous behavior.
    if (!this.vectorDriver.isHealthy) return true
    return this.vectorDriver.isHealthy()
  }

  async ensureReady(): Promise<void> {
    if (this.ready) return
    if (!this.readyPromise) {
      this.readyPromise = this.vectorDriver.ensureReady().then(() => {
        this.ready = true
      }).finally(() => {
        this.readyPromise = null
      })
    }
    return this.readyPromise
  }

  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const organizationIds = normalizeOrganizationIds(options)
    if (organizationIds && organizationIds.length === 0) return []
    if (options.indexDocFilter && !this.supportsIndexDocFilter) return []
    if (options.accessRestrictions?.length && !this.supportsAccessTerms) return []
    // Document embeddings fold all indexed text into one vector and cannot restrict matching
    // to a field allowlist at query time; fail closed when a caller asks for specific fields.
    if (options.fields !== undefined) return []

    await this.ensureReady()
    const embedding = await this.embeddingService.createEmbedding(query, { purpose: 'query' })

    // Build filter - only include organizationId if it's a real value
    // The pgvector driver treats null as "only records with null org_id",
    // but we want null/undefined to mean "no organization filter"
    const filter: {
      tenantId: string
      organizationId?: string | null
      organizationIds?: string[] | null
      entityIds?: EntityId[]
      indexDocFilter?: SearchOptions['indexDocFilter']
      accessRestrictions?: SearchOptions['accessRestrictions']
    } = {
      tenantId: options.tenantId,
      entityIds: options.entityTypes as EntityId[],
      ...(options.indexDocFilter ? { indexDocFilter: options.indexDocFilter } : {}),
      ...(options.accessRestrictions?.length ? { accessRestrictions: options.accessRestrictions } : {}),
    }

    if (organizationIds) {
      filter.organizationIds = organizationIds
      if (organizationIds.length === 1) {
        filter.organizationId = organizationIds[0]
      }
    }

    const rawResults = await this.vectorDriver.query({
      vector: embedding,
      limit: options.limit ?? this.defaultLimit,
      filter,
    })

    // Host-side identity verification: never trust an external vector store blindly.
    // Drop hits with missing identity, mismatched tenantId (when echoed), disallowed
    // entityId, or non-null organizationId outside the requested organization scope.
    const allowedEntityTypes = Array.isArray(options.entityTypes) && options.entityTypes.length > 0
      ? new Set(options.entityTypes)
      : null
    const allowedOrganizationIds = organizationIds ? new Set(organizationIds) : null
    const results = rawResults.filter((hit) => {
      if (!hit || typeof hit.entityId !== 'string' || !hit.entityId.trim()) return false
      if (typeof hit.recordId !== 'string' || !hit.recordId.trim()) return false
      const hitTenantId = (hit as { tenantId?: unknown }).tenantId
      if (typeof hitTenantId === 'string' && hitTenantId !== options.tenantId) return false
      if (allowedEntityTypes && !allowedEntityTypes.has(hit.entityId)) return false
      if (
        allowedOrganizationIds
        && hit.organizationId !== null
        && hit.organizationId !== undefined
        && !allowedOrganizationIds.has(hit.organizationId)
      ) {
        return false
      }
      return true
    })

    return Promise.all(results.map(async (hit) => {
      const fields = await decryptVectorResultFields({
        tenantId: options.tenantId,
        organizationId: hit.organizationId ?? options.organizationId ?? null,
        resultTitle: hit.resultTitle,
        resultSubtitle: hit.resultSubtitle ?? null,
        resultIcon: hit.resultIcon ?? null,
        resultSnapshot: hit.resultSnapshot ?? null,
        primaryLinkHref: hit.primaryLinkHref ?? null,
        primaryLinkLabel: hit.primaryLinkLabel ?? null,
        links: hit.links ?? null,
        payload: hit.payload ?? null,
      }, this.encryptionService)
      const presenter = isEncryptedReadEnabled(this.encryptionService)
        ? projectPresenter({
          title: fields.resultTitle,
          subtitle: fields.resultSubtitle ?? undefined,
          icon: fields.resultIcon ?? undefined,
        })
        : projectPresenter(hit.presenter)
      return {
        entityId: hit.entityId,
        recordId: hit.recordId,
        score: hit.score,
        source: this.id,
        organizationId: hit.organizationId ?? null,
        presenter,
        url: fields.primaryLinkHref ?? hit.url ?? undefined,
        links: (Array.isArray(fields.links) ? fields.links : undefined)?.map((link) => ({
          href: link.href,
          label: link.label ?? '',
          kind: link.kind,
        })),
        metadata: (typeof fields.payload === 'object' ? fields.payload : undefined) ?? undefined,
      }
    }))
  }

  async index(record: IndexableRecord): Promise<void> {
    if (VECTOR_SOURCE_EXCLUDED in record) {
      await this.delete(record.entityId as EntityId, record.recordId, record.tenantId)
      return
    }

    await this.ensureReady()
    // Use text from buildSource if available, otherwise fall back to generic extraction
    const textContent = record.text !== undefined
      ? (Array.isArray(record.text) ? record.text.join('\n') : record.text)
      : this.buildTextContent(record)
    if (!textContent.trim()) return

    const embedding = await this.embeddingService.createEmbedding(textContent)

    const doc: VectorDriverDocument = {
      entityId: record.entityId as EntityId,
      recordId: record.recordId,
      tenantId: record.tenantId,
      organizationId: record.organizationId,
      checksum: this.computeChecksum(record),
      embedding,
      url: record.url,
      presenter: record.presenter,
      links: record.links,
      driverId: this.vectorDriver.id,
      resultTitle: record.presenter?.title ?? record.recordId,
      resultSubtitle: record.presenter?.subtitle,
      resultIcon: record.presenter?.icon,
    }

    await this.vectorDriver.upsert(doc)
  }

  async delete(entityId: EntityId, recordId: string, tenantId: string): Promise<void> {
    await this.ensureReady()
    await this.vectorDriver.delete(entityId, recordId, tenantId)
  }

  async deleteAndWait(entityId: EntityId, recordId: string, tenantId: string): Promise<void> {
    if (this.vectorDriver.deleteForPrivacy) {
      await this.vectorDriver.deleteForPrivacy(entityId, recordId, tenantId)
      return
    }
    await this.delete(entityId, recordId, tenantId)
  }

  async purge(entityId: EntityId, tenantId: string, organizationId?: string | null): Promise<void> {
    await this.ensureReady()
    if (this.vectorDriver.purge) {
      await this.vectorDriver.purge(entityId, tenantId, organizationId)
    }
  }

  /**
   * Build text content from record fields for embedding.
   */
  private buildTextContent(record: IndexableRecord): string {
    const parts: string[] = []

    // Add presenter info
    if (record.presenter?.title) {
      parts.push(record.presenter.title)
    }
    if (record.presenter?.subtitle) {
      parts.push(record.presenter.subtitle)
    }

    // Add string fields from record
    const fieldPolicy = this.fieldPolicyResolver?.(record.entityId as EntityId)
    for (const value of Object.values(extractSearchableFields(plaintextSearchFields(record), { fieldPolicy }))) {
      if (typeof value === 'string' && value.trim()) {
        parts.push(value)
      }
    }

    return parts.join(' ').trim()
  }

  /**
   * Compute a checksum for change detection using SHA-256.
   * Uses checksumSource from buildSource if available, otherwise uses fields/presenter/url.
   */
  private computeChecksum(record: IndexableRecord): string {
    const source = record.checksumSource !== undefined
      ? record.checksumSource
      : {
          fields: record.fields,
          presenter: record.presenter,
          url: record.url,
        }
    const content = JSON.stringify(source)
    return createHash('sha256').update(content).digest('hex').slice(0, 16)
  }

  /**
   * List entries in the vector index (for admin/debugging).
   */
  async listEntries(options: VectorDriverListParams): Promise<Array<{
    entityId: string
    recordId: string
    tenantId: string
    organizationId: string | null
    presenter?: unknown
    url?: string
  }>> {
    await this.ensureReady()
    const listMethod = this.vectorDriver.list

    if (typeof listMethod === 'function') {
      const entries = await listMethod.call(this.vectorDriver, options)
      return entries as Array<{
        entityId: string
        recordId: string
        tenantId: string
        organizationId: string | null
        presenter?: unknown
        url?: string
      }>
    }

    // Fallback: return empty array if driver doesn't support listing
    searchDebugWarn('VectorSearchStrategy', 'Vector driver does not support listing entries')
    return []
  }
}
