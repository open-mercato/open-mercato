import type { EntityId } from '@open-mercato/shared/modules/entities'
import type {
  SearchResultPresenter,
  SearchResultLink,
  SearchFieldPolicy,
} from '@open-mercato/shared/modules/search'
import type { EncryptionMapEntry } from './field-policy'

// =============================================================================
// Driver Identifiers
// =============================================================================

export type FullTextSearchDriverId =
  | 'meilisearch'
  | 'algolia'
  | 'elasticsearch'
  | 'typesense'
  | `${string}/${string}`
  | (string & Record<string, never>)

// =============================================================================
// Document Types (for indexing)
// =============================================================================

export type FullTextSearchDocument = {
  recordId: string
  entityId: EntityId
  tenantId: string
  organizationId?: string | null
  fields: Record<string, unknown>
  presenter?: SearchResultPresenter
  url?: string
  links?: SearchResultLink[]
}

// =============================================================================
// Query Types
// =============================================================================

export type FullTextSearchQuery = {
  tenantId: string
  organizationId?: string | null
  organizationIds?: string[] | null
  entityTypes?: EntityId[]
  limit?: number
  offset?: number
  /**
   * Optional allowlist of searchable field names to match against (additive, 2026-12-27).
   * Omit (`undefined`) to search all indexed fields; an empty list fails closed (`[]`).
   */
  fields?: readonly string[]
}

// =============================================================================
// Result Types
// =============================================================================

export type FullTextSearchHit = {
  recordId: string
  entityId: EntityId
  score: number
  organizationId?: string | null
  presenter?: SearchResultPresenter
  url?: string
  links?: SearchResultLink[]
  metadata?: Record<string, unknown>
}

export type DocumentLookupKey = {
  entityId: EntityId
  recordId: string
}

export type ListDocumentIdsOptions = {
  offset?: number
  limit?: number
  organizationId?: string | null
}

export type IndexStats = {
  numberOfDocuments: number
  isIndexing: boolean
  fieldDistribution: Record<string, number>
}

// =============================================================================
// Driver Configuration
// =============================================================================

export type FullTextSearchDriverConfig = {
  encryptionMapResolver?: (entityId: EntityId) => Promise<EncryptionMapEntry[]>
  fieldPolicyResolver?: (entityId: EntityId) => SearchFieldPolicy | undefined
  defaultLimit?: number
}

// =============================================================================
// Driver Interface
// =============================================================================

export interface FullTextSearchDriver {
  readonly id: FullTextSearchDriverId
  /**
   * Whether `search()` enforces `FullTextSearchQuery.fields` inside its query
   * (additive, 2026-12-27). Absent or `false` makes `FullTextSearchStrategy` fail closed when
   * `options.fields` is provided.
   */
  readonly supportsFieldFilter?: boolean

  // Lifecycle methods (mandatory)
  ensureReady(): Promise<void>
  isHealthy(): Promise<boolean>

  // Core operations (mandatory)
  search(query: string, options: FullTextSearchQuery): Promise<FullTextSearchHit[]>
  index(doc: FullTextSearchDocument): Promise<void>
  delete(recordId: string, tenantId: string): Promise<void>
  deleteAndWait?(recordId: string, tenantId: string): Promise<void>

  // Batch operations (optional)
  bulkIndex?(docs: FullTextSearchDocument[]): Promise<void>
  purge?(entityId: EntityId, tenantId: string, organizationId?: string | null): Promise<void>

  // Index management (optional)
  clearIndex?(tenantId: string): Promise<void>
  clearOrganization?(tenantId: string, organizationId: string, entityId?: EntityId): Promise<void>
  recreateIndex?(tenantId: string): Promise<void>

  // Document retrieval for enrichment (optional)
  getDocuments?(
    ids: DocumentLookupKey[],
    tenantId: string
  ): Promise<Map<string, FullTextSearchHit>>

  // Uncapped ID enumeration for reconciliation/retention (optional) — unlike
  // search(), this is not subject to the backend's ranked-search hit cap
  // (e.g. Meilisearch's maxTotalHits)
  listDocumentIds?(
    entityId: EntityId,
    tenantId: string,
    options?: ListDocumentIdsOptions
  ): Promise<string[]>

  listDocumentIdsPage?(
    entityId: EntityId,
    tenantId: string,
    options?: { cursor?: string | null; limit?: number; organizationId?: string | null },
  ): Promise<{ ids: string[]; nextCursor: string | null }>

  // Stats/admin (optional)
  getIndexStats?(tenantId: string): Promise<IndexStats | null>
  getEntityCounts?(tenantId: string): Promise<Record<string, number> | null>
}
