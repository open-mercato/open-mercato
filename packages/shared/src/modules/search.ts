import type { EntityId } from './entities'
import { createLogger } from '../lib/logger'
import type { AuthContext } from '../lib/auth/server'
import type { AccessScopeFieldHook, AccessScopeQueryHook, AccessSubject, RowAccessTerm } from '../lib/access/types'

const logger = createLogger('shared').child({ component: 'search-registry' })

// =============================================================================
// Strategy Identifiers
// =============================================================================

/**
 * Built-in strategy identifiers plus extensible string for third-party strategies.
 */
export type SearchStrategyId = 'tokens' | 'vector' | 'fulltext' | (string & Record<string, never>)

// =============================================================================
// Result Types
// =============================================================================

/**
 * Presenter metadata for displaying search results in UI (Cmd+K, global search).
 */
export type SearchResultPresenter = {
  title: string
  subtitle?: string
  icon?: string
}

/**
 * Deep link rendered next to a search result.
 */
export type SearchResultLink = {
  href: string
  label: string
  kind?: 'primary' | 'secondary'
}

/**
 * A single search result returned by a strategy.
 */
export type SearchResult = {
  /** Entity type identifier, e.g., 'customers:customer_person_profile' */
  entityId: EntityId
  /** Record primary key */
  recordId: string
  /** Relevance score (normalized 0-1 range preferred, but RRF scores may exceed 1) */
  score: number
  /** Which strategy produced this result */
  source: SearchStrategyId
  /** Optional presenter for quick display */
  presenter?: SearchResultPresenter
  /** Primary URL when result is clicked */
  url?: string
  /** Additional action links */
  links?: SearchResultLink[]
  /** Extra metadata from the strategy */
  metadata?: Record<string, unknown>
  /** Organization scope of the result, when known by the strategy. */
  organizationId?: string | null
  /**
   * `true` when the record matched only some of the query words: the strategy found no record
   * holding every word and fell back to partial matches. Absent on full matches.
   */
  partialMatch?: boolean
}

// =============================================================================
// Search Options
// =============================================================================

/**
 * Options passed to SearchService.search()
 */
export type SearchOptions = {
  /** Tenant isolation - required */
  tenantId: string
  /**
   * Optional organization filter.
   * - `string` restricts results to that organization only.
   * - `undefined` or `null` means no organization filter (tenant-wide).
   */
  organizationId?: string | null
  /**
   * Optional organization allowlist.
   * - Non-empty array restricts results to one of those organizations.
   * - Empty array means no organizations are visible and should return no results.
   * - `undefined` or `null` means no organization filter (tenant-wide).
   *
   * `organizationId` takes precedence when both are provided.
   */
  organizationIds?: string[] | null
  /** Filter to specific entity types */
  entityTypes?: EntityId[]
  /** Use only specific strategies (defaults to all available) */
  strategies?: SearchStrategyId[]
  /** Maximum results per strategy before merging */
  limit?: number
  /** Offset for pagination */
  offset?: number
  /** How to combine results: 'or' merges all, 'and' requires match in all strategies */
  combineMode?: 'or' | 'and'
  /**
   * Restricts results to records whose query-index row (`entity_indexes`) matches this predicate,
   * evaluated inside the strategy's ranking query so a restrictive filter never starves the result
   * set (additive, 2026-10-06). Only strategies with `supportsIndexDocFilter: true` receive a
   * filtered search; any other strategy returns no results for it rather than unfiltered ones.
   */
  indexDocFilter?: SearchIndexDocFilter
  /**
   * Caller the search runs for (additive, 2026-11-13). Entities that declare
   * `SearchEntityConfig.filterResults` only return results when it is set: the
   * service passes it to the hook, and drops every result of such an entity when
   * the viewer is missing or the hook throws (fail closed). Entities without the
   * hook ignore it.
   */
  viewer?: SearchViewer
  /**
   * Subject the record access hook decides for (additive, 2026-12-10). When absent and
   * `viewer` is set, `SearchService` derives it from `viewer.auth`. Without a subject, entity
   * types governed by a registered `accessScopeQueryHook` return no results.
   */
  accessSubject?: AccessSubject
  /**
   * Row access restrictions per entity type, set by `SearchService` only for strategies that
   * declare `supportsAccessTerms` (additive, 2026-12-10). A strategy applies them inside its
   * ranking query, before `LIMIT/OFFSET`.
   */
  accessRestrictions?: SearchAccessRestriction[]
  /**
   * Optional allowlist of field names to match against (additive, 2026-12-27).
   * When provided, only strategies that declare `supportsFieldFilter: true` execute the search
   * and match tokens/attributes belonging to one of these fields. An empty list (or a list with
   * no non-empty field names) fails closed and returns no results. Omit (`undefined`) to search
   * all indexed fields (the default, preserving staff search).
   */
  fields?: readonly string[]
}

/**
 * One entity type's row access outcome for a search: `deny` removes the type, `terms` keeps only
 * records whose base-table row (`table`, joined on `id` to the indexed record id) matches `terms`.
 */
export type SearchAccessRestriction =
  | { kind: 'deny'; entityId: EntityId }
  | { kind: 'terms'; entityId: EntityId; table: string; terms: RowAccessTerm[]; fingerprint: string }

/** Record access hooks the search service consults; either may be absent. */
export type SearchAccessHooks = {
  queryHook: AccessScopeQueryHook | null
  fieldHook: AccessScopeFieldHook | null
}

/**
 * Authenticated caller of a search, with the request container its visibility
 * checks resolve services from.
 */
export type SearchViewer = {
  auth: NonNullable<AuthContext>
  container?: unknown
}

/**
 * Input of `SearchEntityConfig.filterResults`: the merged results of one entity,
 * already tenant- and organization-scoped, plus the caller.
 */
export type SearchResultVisibilityContext = {
  entityId: EntityId
  results: SearchResult[]
  tenantId: string
  organizationId?: string | null
  organizationIds?: string[] | null
  viewer: SearchViewer
}

/**
 * One condition over a record's query-index document (`entity_indexes.doc`), with the query
 * engine's index-document semantics:
 * - `exists`: the key is present and not JSON `null`;
 * - `eq`: the key's text value equals `value` (booleans and numbers compare by their JSON text);
 * - `overlap`: the key holds an array sharing at least one entry with `values`; empty `values`
 *   matches nothing;
 * - `noverlap`: the key holds an array sharing no entry with `values`; a missing key never matches;
 * - `recordIdNotIn`: the record id is none of `values`.
 */
export type SearchIndexDocCondition =
  | { op: 'exists'; key: string }
  | { op: 'eq'; key: string; value: string | number | boolean }
  | { op: 'overlap'; key: string; values: string[] }
  | { op: 'noverlap'; key: string; values: string[] }
  | { op: 'recordIdNotIn'; values: string[] }

/**
 * A predicate over a record's `entity_indexes` row in disjunctive normal form: the record matches
 * when its index row is not deleted and every condition of at least one `anyOf` branch holds.
 * An empty `anyOf` matches nothing; an empty branch matches every indexed record.
 */
export type SearchIndexDocFilter = {
  anyOf: SearchIndexDocCondition[][]
}

// =============================================================================
// Indexable Record
// =============================================================================

/**
 * A record prepared for indexing across all strategies.
 */
export type IndexableRecord = {
  /** Entity type identifier */
  entityId: EntityId
  /** Record primary key */
  recordId: string
  /** Tenant for isolation */
  tenantId: string
  /** Optional organization for additional filtering */
  organizationId?: string | null
  /** All fields from the record (strategies will filter based on their needs) */
  fields: Record<string, unknown>
  /** Custom-field keys excluded from plaintext fulltext/vector fields; `all` denies every custom field. Tokens retain `fields`; omission preserves legacy direct-client behavior. */
  plaintextExcludedCustomFields?: readonly string[] | 'all'
  /** Optional presenter for result display */
  presenter?: SearchResultPresenter
  /** Primary URL for the record */
  url?: string
  /** Additional action links */
  links?: SearchResultLink[]
  /** Text content for embedding (from buildSource, used by vector strategy) */
  text?: string | string[]
  /** Source object for checksum calculation (change detection) */
  checksumSource?: unknown
}

// =============================================================================
// Strategy Interface
// =============================================================================

/**
 * Interface that all search strategies must implement.
 * Following the cache module's strategy pattern.
 */
export interface SearchStrategy {
  /** Unique strategy identifier */
  readonly id: SearchStrategyId

  /** Human-readable name for debugging/logging */
  readonly name: string

  /** Priority for result merging (higher = more prominent in results) */
  readonly priority: number

  /**
   * Whether `search()` applies `SearchOptions.indexDocFilter` inside its ranking query. Absent or
   * `false` means the strategy is skipped for filtered searches (fail closed).
   */
  readonly supportsIndexDocFilter?: boolean

  /**
   * Whether `search()` applies `SearchOptions.accessRestrictions` inside its ranking query
   * (additive, 2026-12-10). Absent or `false` means `SearchService` removes every restricted
   * entity type from this strategy's request.
   */
  readonly supportsAccessTerms?: boolean

  /**
   * Whether `search()` enforces `SearchOptions.fields` inside its ranking query
   * (additive, 2026-12-27). Absent or `false` means the strategy is skipped when `options.fields`
   * is supplied (fail closed).
   */
  readonly supportsFieldFilter?: boolean

  /** Check if strategy is available and configured */
  isAvailable(): Promise<boolean>

  /** Initialize strategy resources (lazy, called on first use) */
  ensureReady(): Promise<void>

  /** Execute a search query */
  search(query: string, options: SearchOptions): Promise<SearchResult[]>

  /** Index a record */
  index(record: IndexableRecord): Promise<void>

  /** Delete a record from the index */
  delete(entityId: EntityId, recordId: string, tenantId: string): Promise<void>

  /** Bulk index multiple records (optional optimization) */
  bulkIndex?(records: IndexableRecord[]): Promise<void>

  /** Purge all records for an entity type (optional) */
  purge?(entityId: EntityId, tenantId: string, organizationId?: string | null): Promise<void>
}

// =============================================================================
// Service Configuration
// =============================================================================

/**
 * Configuration for result merging across strategies.
 */
export type ResultMergeConfig = {
  /** How to handle duplicate results: 'highest_score' | 'first' | 'merge_scores' */
  duplicateHandling: 'highest_score' | 'first' | 'merge_scores'
  /** Weight multipliers per strategy (e.g., { fulltext: 1.2, tokens: 0.8 }) */
  strategyWeights?: Record<SearchStrategyId, number>
  /** Minimum score threshold to include in results */
  minScore?: number
}

/**
 * Callback function to enrich search results with presenter data.
 * Used to load presenter from database when not available from search strategy.
 */
export type PresenterEnricherFn = (
  results: SearchResult[],
  tenantId: string,
  organizationId?: string | null,
  context?: PresenterEnricherContext,
) => Promise<SearchResult[]>

/**
 * Optional request context for presenter enrichment (additive, 2026-12-10). `projectDocs`
 * applies the record access field hook to the index documents presenters are computed from.
 */
export type PresenterEnricherContext = {
  projectDocs?: (entityId: EntityId, docs: Record<string, unknown>[]) => Promise<Record<string, unknown>[]>
}

/**
 * Options for creating a SearchService instance.
 */
export type SearchServiceOptions = {
  /** Array of strategy instances */
  strategies?: SearchStrategy[]
  /** Default strategies to use when not specified in search options */
  defaultStrategies?: SearchStrategyId[]
  /** Fallback strategy when others fail */
  fallbackStrategy?: SearchStrategyId
  /** Configuration for merging results from multiple strategies */
  mergeConfig?: ResultMergeConfig
  /** Callback to enrich results with presenter data from database */
  presenterEnricher?: PresenterEnricherFn
  /** Resolve entity write restrictions; omission uses the registered search configurations. */
  resolveEntityStrategies?: (entityId: EntityId) => SearchStrategyId[] | undefined
  /** Resolve an entity's `filterResults` hook; omission skips per-record visibility filtering. */
  resolveResultFilter?: (entityId: EntityId) => SearchEntityConfig['filterResults'] | undefined
  /** TTL (ms) for the per-strategy availability cache. Defaults to 2_000. */
  availabilityCacheTtlMs?: number
  /** Resolve the record access hooks; omission (or null hooks) keeps searches unrestricted. */
  resolveAccessHooks?: () => SearchAccessHooks
  /** Resolve an entity type's base table, used to compile row access terms. */
  resolveEntityTable?: (entityId: EntityId) => string | null
  /** Entity types searched when a request names none; used to decide access for them. */
  resolveSearchableEntityTypes?: () => EntityId[]
}

// =============================================================================
// Module Configuration (for modules defining searchable entities)
// =============================================================================

/**
 * Context passed to buildSource, formatResult, resolveUrl, and resolveLinks.
 * `SearchIndexer` omits custom fields declared `encrypted` from `customFields`, from the record's
 * `cf:` / `cf_` keys and from records loaded through `queryEngine`; when their definitions cannot be
 * read, or the indexer was constructed without `encryptedCustomFieldKeysResolver`, it omits every
 * custom field.
 */
export type SearchBuildContext = {
  /** The record being indexed */
  record: Record<string, unknown>
  /** Custom fields for the record */
  customFields: Record<string, unknown>
  /** Organization ID if applicable */
  organizationId?: string | null
  /** Tenant ID */
  tenantId?: string | null
  /** DI container for resolving dependencies */
  container?: unknown
  /** Query engine for loading related records (optional, used by buildSource for entity hydration) */
  queryEngine?: unknown
}

/**
 * Source data for indexing a record.
 */
export type SearchIndexSource = {
  /** Text content for keyword/fuzzy search (single string or array of chunks) */
  text: string | string[]
  /** Optional structured fields for filtering */
  fields?: Record<string, unknown>
  /** Presenter for quick display in search results */
  presenter?: SearchResultPresenter
  /** Deep links for the result */
  links?: SearchResultLink[]
  /** Source object used for checksum calculation (change detection) */
  checksumSource?: unknown
}

/**
 * Policy defining how fields should be handled for search indexing.
 */
export type SearchFieldPolicy = {
  /** Fields safe to send to external providers (fuzzy searchable) */
  searchable?: string[]
  /**
   * Further fields that `search_get` may return, next to `searchable`. No index reads this list, so an
   * entity can declare it without making `searchable` an allow-list for fulltext. `excluded`, `hashOnly`
   * and secret-looking names still win.
   */
  returnable?: string[]
  /** Omit these fields from plaintext fulltext and vector field selection for hash-based lookup. Token indexing applies its own policy. */
  hashOnly?: string[]
  /** Omit these fields from fulltext and vector field selection. Use `tokenExcluded` (or `OM_SEARCH_FIELD_BLOCKLIST`) to exclude fields from `search_tokens`. */
  excluded?: string[]
  /**
   * Exact field names (case-insensitive; snake_case and camelCase variants both match)
   * unconditionally excluded from `search_tokens` (and `entity_indexes.doc.search_text`),
   * for both plaintext and encrypted fields.
   */
  tokenExcluded?: string[]
  /**
   * Declarative allowlist of dot-separated JSON paths to extract for `search_tokens`
   * from a structured JSON column (whether unencrypted JS object or decrypted encrypted
   * JSON string), keyed by field name (case-insensitive; snake_case and camelCase matched).
   * Raw JSON object keys are never tokenized; JSON objects without configured paths emit no tokens.
   */
  jsonTokenPaths?: Record<string, readonly string[]>
  /** Exact field names (case-insensitive) excluded from search_tokens when plaintext and routed via SQL ILIKE bypass */
  enumFields?: string[]
  /** Exact field names tokenized as whole words only (unless OM_SEARCH_LONG_TEXT_PARTIALS=true) */
  longTextFields?: string[]
  /** Exact field names (document numbers, external call IDs, codes) that bypass search_tokens for SQL ILIKE when plaintext */
  literalSearchFields?: string[]
  /** Exact field names for UI presentation metadata (icons, colors) omitted from search_tokens when plaintext */
  nonSearchableMetadataFields?: string[]
}

/**
 * Declarative 1:1 parent-entity link for cross-source token search without hardcoding
 * domain-specific joins inside shared/search packages.
 */
export type SearchTokenParentSource = {
  entityId: EntityId
  joinTable: string
  profileIdColumn?: string
  parentIdColumn: string
  parentFields?: string[]
}

export type SearchAclFeaturesMode = 'all' | 'any'

/**
 * Configuration for a single searchable entity within a module.
 */
export type SearchEntityConfig = {
  /** Entity identifier, e.g., 'customers:customer_person_profile' */
  entityId: EntityId
  /** Enable/disable search for this entity (default: true) */
  enabled?: boolean
  /** Override strategies for this specific entity */
  strategies?: SearchStrategyId[]
  /** Priority for result ordering (higher = more prominent) */
  priority?: number
  /** Build searchable content from record */
  buildSource?: (ctx: SearchBuildContext) => Promise<SearchIndexSource | null> | SearchIndexSource | null
  /** Format result for display in Cmd+K */
  formatResult?: (ctx: SearchBuildContext) => Promise<SearchResultPresenter | null> | SearchResultPresenter | null
  /** Resolve primary URL when result is clicked */
  resolveUrl?: (ctx: SearchBuildContext) => Promise<string | null> | string | null
  /** Resolve additional action links */
  resolveLinks?: (ctx: SearchBuildContext) => Promise<SearchResultLink[] | null> | SearchResultLink[] | null
  /** Define which fields are searchable vs hash-only */
  fieldPolicy?: SearchFieldPolicy
  /** Optional 1:1 parent-entity source merged at token-search time instead of duplicating parent tokens onto child profiles */
  tokenParentSource?: SearchTokenParentSource
  /**
   * Per-record index gate, evaluated by the search indexer before any strategy
   * (fulltext, vector, tokens) receives the record — on live index events,
   * by-id/batch indexing and every reindex path.
   *
   * Return `true` to index the record. Returning `false` — or throwing — removes
   * the record from every strategy and skips indexing (fail closed). The context
   * carries `queryEngine` for loading related records (opt-in flags, parents).
   * Omit the hook to index every record of the entity (the default).
   *
   * The query index applies the same gate before writing the entity's
   * `search_tokens`: it evaluates the hook per record (with a base-table query
   * engine) and writes tokens on `true`, or deletes that record's tokens on
   * `false` / a throw. Tokens therefore stay available without fulltext or vector
   * providers, and no token writer can surface a record the hook rejects.
   */
  shouldIndex?: (ctx: SearchBuildContext) => boolean | Promise<boolean>
  /**
   * Per-record result visibility, evaluated by `SearchService.search()` after
   * merging and before presenter enrichment (additive, 2026-11-13). Return the
   * subset of `results` (the same objects) the viewer may see; anything else is
   * dropped, and a returned object the service did not pass in is ignored. When the search has no
   * `SearchOptions.viewer`, or the hook throws, every result of the entity is
   * dropped (fail closed). Filtering runs after the strategies' `limit`, so a
   * search can return fewer results than requested. Omit the hook to keep every
   * scoped result (the default).
   */
  filterResults?: (ctx: SearchResultVisibilityContext) => Promise<SearchResult[]> | SearchResult[]
  /**
   * Per-entity view feature(s) required to read this entity's records through
   * search surfaces (global search, hybrid search, and AI search tools).
   * These surfaces must NOT rely on `search.global` / `search.view` alone to
   * gate record reads — callers must additionally hold the owning module's
   * view feature(s) declared here. When omitted, callers fail closed (deny) so
   * an entity is never exposed without an explicit grant.
   */
  aclFeatures?: string[]
  /**
   * How `aclFeatures` are evaluated at the coarse entity-type gate (additive,
   * 2026-11-21).
   * - `'all'` (default): the caller must hold every feature in `aclFeatures`.
   * - `'any'`: the caller must hold at least one feature in `aclFeatures`;
   *   intended for polymorphic entities whose per-record read feature depends on
   *   row context. Requires `filterResults` to be declared on the entity —
   *   `canReadSearchEntity` fails closed otherwise.
   */
  aclFeaturesMode?: SearchAclFeaturesMode
}

/**
 * Module-level search configuration (defined in search.ts files).
 */
export type SearchModuleConfig = {
  /** Default strategies for all entities in this module */
  defaultStrategies?: SearchStrategyId[]
  /** Entity configurations */
  entities: SearchEntityConfig[]
}

// =============================================================================
// Event Payloads (for indexer events)
// =============================================================================

/**
 * Payload for search.index_record events.
 */
export type SearchIndexPayload = {
  entityId: EntityId
  recordId: string
  tenantId: string
  organizationId?: string | null
  record: Record<string, unknown>
  customFields?: Record<string, unknown>
}

/**
 * Payload for search.delete_record events.
 */
export type SearchDeletePayload = {
  entityId: EntityId
  recordId: string
  tenantId: string
}

// =============================================================================
// Global Registry for Search Module Configs
// =============================================================================

const SEARCH_MODULE_CONFIGS_KEY = Symbol.for('@open-mercato/shared/search-module-configs')

type SearchModuleConfigsRegistryState = {
  configs: SearchModuleConfig[] | null
  revision: number
}

function getSearchModuleConfigsState(): SearchModuleConfigsRegistryState {
  const g = globalThis as Record<symbol, unknown>
  let state = g[SEARCH_MODULE_CONFIGS_KEY] as SearchModuleConfigsRegistryState | undefined
  if (!state) {
    state = { configs: null, revision: 0 }
    g[SEARCH_MODULE_CONFIGS_KEY] = state
  }
  return state
}

/**
 * Register search module configurations globally.
 * Called during app bootstrap with configs from search.generated.ts.
 */
export function registerSearchModuleConfigs(configs: SearchModuleConfig[]): void {
  const state = getSearchModuleConfigsState()
  if (state.configs !== null && process.env.NODE_ENV === 'development') {
    logger.debug('Search module configs re-registered (this may occur during HMR)')
  }
  state.configs = configs
  state.revision += 1
}

/**
 * Get registered search module configurations.
 * Returns empty array if not registered (search module may not be enabled).
 */
export function getSearchModuleConfigs(): SearchModuleConfig[] {
  return getSearchModuleConfigsState().configs ?? []
}

/**
 * Monotonic revision incremented on every `registerSearchModuleConfigs()` call so derived
 * policy caches can invalidate automatically across duplicated module instances.
 */
export function getSearchModuleConfigsRevision(): number {
  return getSearchModuleConfigsState().revision
}
