import { type Kysely, sql } from 'kysely'
import type {
  SearchStrategy,
  SearchStrategyId,
  SearchOptions,
  SearchResult,
  IndexableRecord,
} from '../types'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import type { WriteKeyService } from '@open-mercato/shared/lib/encryption/serviceKeys'
import type { SearchTokenKeyDeps } from '@open-mercato/shared/lib/search/tokenKey'
import { buildIndexDocFilterExists } from '../lib/index-doc-filter'

/**
 * Configuration for TokenSearchStrategy.
 */
export type TokenStrategyConfig = {
  /**
   * Share of query words a record must match (0-1 ratio, default 1 = every word). Each word is
   * looked up as one full-word hash, which also matches longer indexed words it prefixes. Records
   * below that share are returned too, after the full matches and flagged `partialMatch`; callers
   * keep them only when no full match survives their own filters (`preferFullMatches`).
   */
  minMatchRatio?: number
  /** Default limit for search results */
  defaultLimit?: number
  /** Optional tenant encryption service for per-tenant search-token HKDF key resolution */
  encryptionService?: WriteKeyService | null
  /** Optional KMS service for instance/system search-token HKDF key resolution */
  kmsService?: KmsService | null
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

const CF_ALIAS_PREFIX = 'cf_'
const CF_CANONICAL_PREFIX = 'cf:'

/**
 * Rewrites the query engine's aliased custom-field keys back to the spelling `search_tokens` is
 * meant to carry.
 *
 * The engine cannot label a column `cf:<key>` — `:` is not a valid SQL identifier — so it sanitizes
 * the alias down to `cf_<key>`. Core's token writer builds from `entity_indexes.doc`, which keeps
 * `cf:<key>`, and both writers replace a record's tokens by deleting only the `(entity_id, field)`
 * pairs their own document carries. Under two spellings neither deletes the other's custom-field
 * rows: every custom field is tokenized twice under names that carry the same hashes, while the
 * base-field rows the two documents share are alternately deleted and re-inserted on every write.
 *
 * `cf:` is the side to converge on because it is the side that is read — the query engine's search
 * predicate and every caller of `findEntityIdsBySearchTokens` ask for `cf:<key>`.
 *
 * Deliberately scoped to the rows this strategy writes rather than applied to
 * `IndexableRecord.fields` upstream: the same object is handed to the fulltext driver, and
 * Meilisearch rejects an attribute name containing `:`.
 *
 * The reversal assumes word-character keys. The engine's alias sanitizer is
 * `[^a-zA-Z0-9_] -> _` and a custom-field key is an unconstrained `z.string()`, so a key named
 * `order-ref` arrives as `cf_order_ref` and is rewritten to `cf:order_ref` — a name nothing reads,
 * which leaves that one field's double-write unfixed. Inverting the sanitizer would need the
 * field-definition key list, which this strategy has not got.
 */
function normalizeCustomFieldKeys(
  fields: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!fields) return fields
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (!key.startsWith(CF_ALIAS_PREFIX)) {
      normalized[key] = value
      continue
    }
    const canonical = `${CF_CANONICAL_PREFIX}${key.slice(CF_ALIAS_PREFIX.length)}`
    // A document carrying both spellings meant the explicit one; the alias is the sanitizer's
    // output for the same field.
    if (canonical in fields) continue
    normalized[canonical] = value
  }
  return normalized
}

/**
 * TokenSearchStrategy provides hash-based search using the existing search_tokens table.
 * This strategy is always available and serves as a fallback when other strategies fail.
 *
 * It tokenizes queries into hashes and matches against pre-indexed token hashes,
 * enabling search on encrypted fields without exposing plaintext to external services.
 */
export class TokenSearchStrategy implements SearchStrategy {
  readonly id: SearchStrategyId = 'tokens'
  readonly name = 'Token Search'
  readonly priority = 10 // Lowest priority, always available as fallback
  readonly supportsIndexDocFilter = true

  private readonly minMatchRatio: number
  private readonly defaultLimit: number
  private readonly keyDeps?: SearchTokenKeyDeps

  constructor(
    private readonly db: Kysely<any>,
    config?: TokenStrategyConfig,
  ) {
    this.minMatchRatio = config?.minMatchRatio ?? 1
    this.defaultLimit = config?.defaultLimit ?? 50
    if (config?.encryptionService !== undefined || config?.kmsService !== undefined) {
      this.keyDeps = {
        encryptionService: config.encryptionService ?? null,
        kmsService: config.kmsService ?? null,
      }
    }
  }

  async isAvailable(): Promise<boolean> {
    return true // Always available
  }

  async ensureReady(): Promise<void> {
    // No initialization needed
  }

  async search(query: string, options: SearchOptions): Promise<SearchResult[]> {
    const organizationIds = normalizeOrganizationIds(options)
    if (organizationIds && organizationIds.length === 0) return []

    // Dynamically import tokenization to avoid circular dependencies
    const { tokenizeQuery } = await import('@open-mercato/shared/lib/search/tokenize')
    const { resolveSearchConfig, resolveSearchMaxQueryTerms } = await import('@open-mercato/shared/lib/search/config')
    const { listSearchTokenExcludedEntityTypes } = await import(
      '@open-mercato/core/modules/query_index/lib/search-entity-policy'
    )
    const { resolveQueryIndexSearchScope, buildQueryIndexSearchScopePredicate } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    const globalTypes = new Set(scope.tenantGlobalEntityTypes)

    const config = resolveSearchConfig()
    if (!config.enabled) return []

    // The rows themselves stay in `search_tokens` — list routes and the query engines' encrypted
    // like/ilike rewrite depend on them — so the exclusion is enforced here, at read time.
    const excludedEntityTypes = listSearchTokenExcludedEntityTypes()
    const requestedEntityTypes = options.entityTypes?.length
      ? options.entityTypes.filter((entityType) => !excludedEntityTypes.includes(entityType))
      : undefined
    if (options.entityTypes?.length && !requestedEntityTypes?.length) return []

    const { hashes } = tokenizeQuery(query, config, { maxTerms: resolveSearchMaxQueryTerms(config) })
    if (hashes.length === 0) return []

    const minMatches = Math.min(hashes.length, Math.max(1, Math.ceil(hashes.length * this.minMatchRatio)))
    const limit = options.limit ?? this.defaultLimit

    // Entity types declared as platform-wide catalogues are indexed once, under the
    // null tenant, so an exact tenant match alone would never return them. This is
    // the same widening `fetchDocsBatch()` in ../lib/presenter-enricher.ts performs
    // for the projection row, and the two must agree: a hit this predicate returns
    // and the enricher's does not is a result with no title and no URL.
    //
    // Narrowed to the entity types the rest of this query can return, so the widening
    // never reaches a row the caller was not going to be offered anyway — and gated on
    // the declaration rather than on `tenant_id IS NULL`, which is also the stored
    // scope of private tables with neither scope column (`directory:tenant`,
    // `auth:user_role`).
    const globalEntityTypes = requestedEntityTypes
      ? requestedEntityTypes.filter((entityType) => globalTypes.has(entityType))
      : scope.tenantGlobalEntityTypes.filter((entityType) => !excludedEntityTypes.includes(entityType))

    let queryBuilder = this.db
      .selectFrom('search_tokens' as any)
      .select([
        'entity_type' as any,
        'entity_id' as any,
        'organization_id' as any,
        sql<string>`count(distinct token_hash)`.as('match_count'),
      ])
      .where('token_hash' as any, 'in', hashes)
      .where(buildQueryIndexSearchScopePredicate(scope, { entityTypeRef: 'search_tokens.entity_type', recordIdRef: 'search_tokens.entity_id', organizationIdRef: 'search_tokens.organization_id' }, options.tenantId))
      .where((eb) => (globalEntityTypes.length === 0
        ? eb('tenant_id' as any, '=', options.tenantId)
        : eb.or([
          eb('tenant_id' as any, '=', options.tenantId),
          eb.and([
            eb('tenant_id' as any, 'is', null),
            eb('entity_type' as any, 'in', globalEntityTypes),
          ]),
        ])))
      .groupBy(['entity_type' as any, 'entity_id' as any, 'organization_id' as any])
      .orderBy(sql`count(distinct token_hash) desc`)
      .orderBy('entity_type')
      .orderBy('entity_id')
      .orderBy('organization_id')
      .limit(limit)

    if (options.offset !== undefined) {
      queryBuilder = queryBuilder.offset(options.offset)
    }

    if (scope.blockedEntityTypes.length) {
      queryBuilder = queryBuilder.where((expression) => expression('entity_type', 'not in', [...scope.blockedEntityTypes]))
    }

    // A declared catalogue's canonical tokens carry no organization either, so the
    // organization filter takes the same declaration-gated branch, narrowed to the fully
    // unscoped row: `SearchService` passes the selected organization even for a superadmin,
    // and an organization-only predicate would drop every catalogue hit.
    if (organizationIds) {
      queryBuilder = queryBuilder.where((eb) => (globalEntityTypes.length === 0
        ? eb('organization_id' as any, 'in', organizationIds)
        : eb.or([
          eb('organization_id' as any, 'in', organizationIds),
          eb.and([
            eb('organization_id' as any, 'is', null),
            eb('tenant_id' as any, 'is', null),
            eb('entity_type' as any, 'in', globalEntityTypes),
          ]),
        ])))
    }

    if (requestedEntityTypes?.length) {
      queryBuilder = queryBuilder.where('entity_type' as any, 'in', requestedEntityTypes)
    } else if (excludedEntityTypes.length) {
      queryBuilder = queryBuilder.where('entity_type' as any, 'not in', excludedEntityTypes)
    }

    if (options.indexDocFilter) {
      queryBuilder = queryBuilder.where(
        buildIndexDocFilterExists(options.indexDocFilter, {
          entityTypeRef: 'search_tokens.entity_type',
          recordIdRef: 'search_tokens.entity_id',
          tenantIdRef: 'search_tokens.tenant_id',
          tenantGlobalEntityTypes: globalEntityTypes,
        }),
      )
    }

    const rows = await queryBuilder.execute() as Array<{
      entity_type: string
      entity_id: string
      organization_id: string | null
      match_count: string | number
    }>

    // Rows arrive best-first, so the full matches are a prefix of the page. The partial ones are
    // flagged, not dropped: whether any full match is left can only be decided after the per-record
    // visibility filters that run downstream (`preferFullMatches`).
    return rows.map((row) => {
      const matchCount = typeof row.match_count === 'string' ? parseInt(row.match_count, 10) : row.match_count
      return {
        entityId: row.entity_type as EntityId,
        recordId: row.entity_id,
        score: matchCount / hashes.length,
        source: this.id,
        organizationId: row.organization_id ?? null,
        ...(matchCount < minMatches ? { partialMatch: true } : {}),
      }
    })
  }

  async index(record: IndexableRecord): Promise<void> {
    // Dynamically import to avoid circular dependencies
    const { replaceSearchTokensForRecord } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )

    const { resolveQueryIndexSearchScope, filterQueryIndexSearchRecords } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    if (!(await filterQueryIndexSearchRecords(this.db, scope, [record])).length) return
    const global = scope.tenantGlobalEntityTypes.includes(record.entityId)
    await replaceSearchTokensForRecord(this.db, {
      entityType: record.entityId,
      recordId: record.recordId,
      tenantId: global ? null : record.tenantId,
      organizationId: global ? null : record.organizationId,
      doc: normalizeCustomFieldKeys(record.fields),
      keyDeps: this.keyDeps,
    })
  }

  async delete(entityId: EntityId, recordId: string, tenantId: string): Promise<void> {
    // Dynamically import to avoid circular dependencies
    const { deleteSearchTokensForRecord } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )

    const { resolveQueryIndexSearchScope } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    await deleteSearchTokensForRecord(this.db, {
      entityType: entityId,
      recordId,
      tenantId: scope.tenantGlobalEntityTypes.includes(entityId) ? null : tenantId,
    })
  }

  async bulkIndex(records: IndexableRecord[]): Promise<void> {
    if (records.length === 0) return

    const { replaceSearchTokensForBatch } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )

    const { resolveQueryIndexSearchScope, filterQueryIndexSearchRecords } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    const allowedRecords = await filterQueryIndexSearchRecords(this.db, scope, records)
    const payloads = allowedRecords.map((record) => ({
      entityType: record.entityId,
      recordId: record.recordId,
      tenantId: scope.tenantGlobalEntityTypes.includes(record.entityId) ? null : record.tenantId,
      organizationId: scope.tenantGlobalEntityTypes.includes(record.entityId) ? null : record.organizationId,
      doc: normalizeCustomFieldKeys(record.fields) as Record<string, unknown>,
      keyDeps: this.keyDeps,
    }))

    if (payloads.length) await replaceSearchTokensForBatch(this.db, payloads)
  }

  async purge(entityId: EntityId, tenantId: string, organizationId?: string | null): Promise<void> {
    const normalizedOrganizationId =
      typeof organizationId === 'string' && organizationId.trim().length > 0 ? organizationId.trim() : null
    const { lookupSearchTokenEntityTypeId } = await import('@open-mercato/shared/lib/search/dictionary')
    const { withSearchTokenStorageModeRetry } = await import('@open-mercato/shared/lib/search/storageMode')

    const deleteFromTable = async (
      tableName: 'search_tokens' | 'search_tokens_v2',
      entityTypeValue: string | number,
    ): Promise<void> => {
      let query = this.db
        .deleteFrom(tableName as any)
        .where('entity_type' as any, '=', entityTypeValue)
        .where('tenant_id' as any, '=', tenantId)
      if (normalizedOrganizationId !== null) {
        query = query.where('organization_id' as any, '=', normalizedOrganizationId)
      }
      await query.execute()
    }

    await withSearchTokenStorageModeRetry(this.db, async (mode) => {
      if (mode === 'compact_v2') {
        const entityTypeId = await lookupSearchTokenEntityTypeId(this.db, entityId)
        if (entityTypeId === null) return
        await deleteFromTable('search_tokens', entityTypeId)
        return
      }

      await deleteFromTable('search_tokens', entityId)
      if (mode === 'legacy_v1_with_shadow') {
        const entityTypeId = await lookupSearchTokenEntityTypeId(this.db, entityId)
        if (entityTypeId !== null) {
          await deleteFromTable('search_tokens_v2', entityTypeId)
        }
      }
    })
  }
}
