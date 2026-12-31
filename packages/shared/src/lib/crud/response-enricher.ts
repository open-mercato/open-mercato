import type { CrudFormSectionCapabilityProviderFact } from '../../modules/form-section-facts'
/**
 * Response Enricher Contract
 *
 * Allows modules to enrich other modules' API responses without touching core code.
 * Similar to GraphQL Federation's @extends — modules can add computed fields to
 * any entity's API response by declaring enrichers.
 *
 * Enrichers run AFTER CrudHooks.afterList and BEFORE HTTP response serialization.
 * They are additive-only: enriched data lives under a `_<module>` namespace prefix.
 */

/**
 * Context available to enrichers during execution.
 * The EntityManager is read-only — enrichers MUST NOT perform writes.
 */
export interface EnricherContext {
  /**
   * Organization that owns the records being enriched.
   *
   * On `makeCrudRoute` reads with automatic tenant and organization scoping this is the
   * record's own organization, not the organization selected in the UI. A list is split
   * into one batch per authorized record organization, so `enrichMany` may run once per
   * organization within a single request, and `userFeatures` are resolved for that
   * organization. Records whose organization cannot be confirmed inside the caller's
   * tenant and organization scope are returned unenriched.
   *
   * On other routes (custom routes, `omitAutomaticTenantOrgScope`) it is the organization
   * the request is scoped to.
   *
   * `''` means "no organization": either no single organization is in scope (for example
   * an API key created for all organizations on a non-record-scoped route), or the record
   * has no organization under an all-organizations scope. The empty string is a sentinel
   * kept for type compatibility, never an id: check it for truthiness
   * (`context.organizationId || null`) before binding it to a uuid column or a decryption
   * scope. `?? null` does not catch it.
   */
  organizationId: string
  /**
   * Effective tenant of the request, or `''` when the caller has none. Same sentinel rule
   * as `organizationId`. Record-scoped CRUD reads skip enrichment entirely for a
   * tenant-less caller instead of passing `''` (fail closed).
   */
  tenantId: string
  userId: string
  /** Concrete entity currently being enriched, including for wildcard enrichers. */
  targetEntity?: string
  em: unknown
  container: unknown
  requestedFields?: string[]
  userFeatures?: string[]
}

/**
 * Query-engine opt-in configuration for response enrichers.
 * When set, the enricher can also run inside query-engine pipelines
 * (BasicQueryEngine / HybridQueryEngine), not only during API response shaping.
 */
export interface EnricherQueryEngineConfig {
  /** When true, this enricher participates in query-engine pipelines. */
  enabled: boolean
  /** Which engines this enricher applies to. Default: both. */
  engines?: Array<'basic' | 'hybrid'>
  /** Which query shapes to enrich. Default: ['list', 'detail']. */
  applyOn?: Array<'list' | 'detail'>
  /**
   * True when the enricher only adds `_`-namespaced fields and never drops,
   * hides or rewrites rows, so SQL aggregation (reports) over the entity
   * stays row-safe. Default false.
   */
  aggregateSafe?: boolean
}

/**
 * Declarative empty-scope presence guard for a response enricher.
 *
 * When configured, the enricher runner checks cached per-(tenantId, organizationId)
 * row existence across `tables` (OR semantics) before calling `enrichOne`/`enrichMany`.
 * When all declared tables are empty for the scope, the enricher is short-circuited
 * and `emptyValue` (if provided) is shallow-merged onto each record.
 *
 * Cached presence flags are automatically invalidated post-commit by the global
 * MikroORM presence subscriber whenever a watched table receives an insert, delete,
 * or lifecycle/scope update (`deleted_at`, `organization_id`, `tenant_id`).
 */
export interface EnricherPresenceGuard {
  /**
   * Physical SQL table names that back this enricher (must contain
   * `organization_id`, `tenant_id`, and `deleted_at` columns and match
   * `/^[a-z][a-z0-9_]{0,62}$/`).
   */
  tables: readonly string[]

  /**
   * Optional empty-scope payload (or factory returning one) merged into each record
   * when all `tables` are empty for the scope (distinct from error/timeout `fallback`).
   * Static objects are cloned per record (`structuredClone`) to prevent nested-object
   * aliasing across items or requests. Omit to return records unmodified on empty scope.
   */
  emptyValue?: Record<string, unknown> | (() => Record<string, unknown>)

  /**
   * Optional predicate evaluated before the presence probe (e.g. a per-tenant
   * integration toggle). Returning `false` skips the enricher completely and
   * leaves records unmodified (does NOT apply `emptyValue`).
   */
  when?: (context: EnricherContext) => boolean | Promise<boolean>

  /**
   * Cache TTL safety net in milliseconds. Default: 30_000 (30 s).
   */
  ttlMs?: number
}

/**
 * Response enricher definition.
 *
 * @template TRecord - The shape of the record being enriched
 * @template TEnriched - Additional fields added by this enricher
 *
 * Rules:
 * - `enrichMany` MUST be implemented for list endpoints (N+1 prevention)
 * - Enrichers MUST NOT modify or remove existing fields (additive only)
 * - Enriched data MUST be namespaced under `_<module>` prefix
 * - Enrichers MUST NOT perform writes via EntityManager
 */
export interface ResponseEnricher<TRecord = any, TEnriched = any> {
  /** Unique identifier: `<module>.<enricher-name>` */
  id: string

  crudFormSectionCapabilities?: readonly CrudFormSectionCapabilityProviderFact[]

  /** Target entity to enrich: `<module>.<entity>` (e.g., 'customers.person') or `*` for all entities. */
  targetEntity: string

  detailOnly?: boolean

  /** ACL features required for this enricher to run */
  features?: string[]

  /** Execution priority (higher = runs first). Default: 0 */
  priority?: number

  /** Maximum execution time in ms before the enricher is skipped. Default: 2000 */
  timeout?: number

  /** Fallback value to merge into the record when the enricher times out or throws */
  fallback?: Record<string, unknown>

  /** If true, enricher errors propagate as HTTP errors. Default: false */
  critical?: boolean

  /**
   * When true, this enricher's output for a record is a pure function of that
   * record's own cached state and is invalidated together with it, so the
   * enriched value is safe to embed in the CRUD list cache and serve back on a
   * cache hit WITHOUT re-running the enricher (the #2222 cache-hit optimization).
   *
   * Leave this false (the default) for any enricher whose output depends on data
   * the list cache does not invalidate on: cross-module / cross-entity reads
   * (e.g. a product image fetched for a sales line), wall-clock-relative values
   * (e.g. "days in stage"), or aggregates over other tables. Such enrichers MUST
   * re-run on every request so the response reflects current data — embedding
   * their output in the shared cache entry would serve stale values.
   *
   * Default: false (fail-closed — always re-run on a list cache hit).
   */
  cacheableOnListHit?: boolean

  /** Tenant IDs where this enricher should be disabled. */
  disabledTenantIds?: string[]

  /**
   * Optional cache configuration for read-through enrichment results.
   *
   * The runner caches the **additive delta** — the keys this enricher adds to a
   * record — not the record itself, so a cache hit still serves freshly-read
   * base fields and cannot overwrite what an earlier enricher in the chain
   * contributed. That makes the cache usable only by an enricher whose output is
   * purely additive: one that changes or drops a key the record already carried
   * is never cached and simply re-runs on every request. Declaring `cache` on
   * such an enricher is silently a no-op rather than an error, so an enricher
   * that appears never to cache is usually mutating an existing key.
   */
  cache?: {
    strategy: 'read-through'
    ttl: number
    tags?: string[]
    /**
     * NOT IMPLEMENTED — nothing in the runner reads this field, so declaring it
     * has no effect and an enricher relying on it will serve stale enrichment
     * until the TTL expires. It is kept rather than removed so any existing
     * declaration keeps compiling.
     *
     * Wire invalidation with an event subscriber that calls `deleteByTags` on
     * the tags above; see
     * `packages/core/src/modules/wms/subscribers/invalidate-enricher-cache-*.ts`
     * for the reference implementation.
     */
    invalidateOn?: string[]
  }

  /**
   * Query-engine opt-in. When provided and `enabled: true`, this enricher
   * also runs inside query-engine pipelines (BasicQueryEngine / HybridQueryEngine).
   * Omit to keep API-only behavior (backward compatible default).
   */
  queryEngine?: EnricherQueryEngineConfig

  /**
   * Optional empty-scope presence guard evaluated centrally by the enricher runner.
   * Omit to preserve existing unconditional execution.
   */
  presenceGuard?: EnricherPresenceGuard

  /** Enrich a single record. Used for detail endpoints. */
  enrichOne(record: TRecord, context: EnricherContext): Promise<TRecord & TEnriched>

  /**
   * Enrich multiple records in a single batch call.
   * MUST be implemented for list endpoints to prevent N+1 queries.
   * Use batch queries (e.g., `$in` with all record IDs) instead of per-record queries.
   */
  enrichMany?(records: TRecord[], context: EnricherContext): Promise<(TRecord & TEnriched)[]>
}

/**
 * Registered enricher entry with module context.
 */
export interface EnricherRegistryEntry {
  moduleId: string
  enricher: ResponseEnricher
}

/**
 * Result of applying enrichers to a set of records.
 */
export interface EnrichmentResult<T = any> {
  items: T[]
  _meta: {
    enrichedBy: string[]
    enricherErrors?: string[]
  }
}

/**
 * Result of applying enrichers to a single record.
 */
export interface SingleEnrichmentResult<T = any> {
  record: T
  _meta: {
    enrichedBy: string[]
    enricherErrors?: string[]
  }
}
