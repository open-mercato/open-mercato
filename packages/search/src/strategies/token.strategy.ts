import { type Kysely, type Transaction, sql, type RawBuilder, type QueryExecutorProvider } from 'kysely'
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
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  buildCustomFieldDefinitionIndexFromRows,
  normalizeDefinitionKey,
  selectDefinitionForRecord,
  type CustomFieldDefinitionRow,
} from '@open-mercato/shared/lib/crud/custom-field-definition-index'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildIndexDocFilterExists } from '../lib/index-doc-filter'

const logger = createLogger('search').child({ component: 'token-strategy' })

type SearchTokenEncryptionLookupService = WriteKeyService & {
  getEncryptedFieldNames?: (
    entityId: string,
    tenantId?: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean },
  ) => Promise<string[]>
}

type SearchTokensPurgeTable = {
  entity_type: string | number
  entity_id: string
  tenant_id: string | null
  organization_id: string | null
}

type SearchTokensPurgeDatabase = {
  search_tokens: SearchTokensPurgeTable
  search_tokens_v2: SearchTokensPurgeTable
  custom_field_defs: {
    key: string
    entity_id: string
    kind: string | null
    config_json: unknown
    organization_id: string | null
    tenant_id: string | null
    is_active: boolean
    deleted_at: Date | null
    updated_at: Date | null
  }
}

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
  encryptionService?: SearchTokenEncryptionLookupService | null
  /** Optional KMS service for instance/system search-token HKDF key resolution */
  kmsService?: KmsService | null
}

const SQL_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i

function assertSafeSqlIdentifier(value: string, label: string): string {
  if (!SQL_IDENTIFIER_RE.test(value)) {
    throw new Error(`[internal] TokenSearchStrategy: invalid SQL identifier for ${label}: ${value}`)
  }
  return value
}

function buildWordSlotExpr(
  columnRef: RawBuilder<unknown>,
  hashesByWord: readonly (readonly string[])[],
): RawBuilder<number> {
  if (hashesByWord.length <= 1) return sql<number>`0::integer`
  const whenClauses = hashesByWord.map((wordHashes, idx) =>
    wordHashes.length === 1
      ? sql`when ${columnRef} = ${sql.val(wordHashes[0])}::bigint then ${idx}::integer`
      : sql`when ${columnRef} = any(${sql.val(Array.from(wordHashes))}::bigint[]) then ${idx}::integer`,
  )
  return sql<number>`(case ${sql.join(whenClauses, sql` `)} end)`
}

type TokenMatchRow = {
  entity_type: string
  entity_id: string
  organization_id: string | null
  match_count: string | number
}

/**
 * Pages single-token matches from the combined postings without ranking them. One token gives
 * every surviving group a match count of 1, so the groups are deduplicated inside a subquery and
 * paged in the stable tie order outside it. `OFFSET 0` keeps the page limit out of the grouped
 * input's plan, so PostgreSQL can still use the tenant/hash index for sparse matches.
 */
async function selectSingleTokenMatches(
  db: QueryExecutorProvider,
  input: {
    arms: readonly RawBuilder<unknown>[]
    predicates: readonly RawBuilder<boolean>[]
    limit: number
    offset?: number
  },
): Promise<TokenMatchRow[]> {
  const offsetClause = input.offset !== undefined ? sql` offset ${input.offset}` : sql``
  const result = await sql<TokenMatchRow>`
    select
      matching_records.entity_type as entity_type,
      matching_records.entity_id::text as entity_id,
      matching_records.organization_id as organization_id,
      1::bigint as match_count
    from (
      select
        combined.entity_type as entity_type,
        combined.entity_id as entity_id,
        combined.organization_id as organization_id
      from (${sql.join(input.arms, sql` union all `)}) as combined
      where ${sql.join(input.predicates, sql` and `)}
      group by combined.entity_type, combined.entity_id, combined.organization_id, combined.tenant_id
      offset 0
    ) as matching_records
    order by matching_records.entity_type, matching_records.entity_id, matching_records.organization_id
    limit ${input.limit}${offsetClause}
  `.execute(db)
  return result.rows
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
const TOKEN_STRATEGY_CF_DEFS_SAVEPOINT = 'om_token_strategy_cf_defs'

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
  private readonly encryptionService?: SearchTokenEncryptionLookupService | null

  constructor(
    private readonly db: Kysely<any>,
    config?: TokenStrategyConfig,
  ) {
    this.minMatchRatio = config?.minMatchRatio ?? 1
    this.defaultLimit = config?.defaultLimit ?? 50
    this.encryptionService = config?.encryptionService ?? null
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
    const { getSearchModuleConfigs } = await import('@open-mercato/shared/modules/search')
    const {
      CUSTOMERS_BASE_ENTITY_TYPE,
      indexesCustomerBaseEntity,
      listSearchTokenExcludedEntityTypes,
    } = await import(
      '@open-mercato/core/modules/query_index/lib/search-entity-policy'
    )
    const { resolveQueryIndexSearchScope, buildQueryIndexSearchScopePredicate } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    const globalTypes = new Set(scope.tenantGlobalEntityTypes)

    const config = resolveSearchConfig()
    if (!config.enabled) return []

    const moduleConfigs = getSearchModuleConfigs()
    const enabledConfiguredEntityTypes = new Set<string>()
    const disabledConfiguredEntityTypes = new Set<string>()
    for (const moduleConfig of moduleConfigs) {
      for (const entityConfig of moduleConfig.entities) {
        const entityId = String(entityConfig.entityId)
        if (entityConfig.enabled === false) {
          disabledConfiguredEntityTypes.add(entityId)
        } else {
          enabledConfiguredEntityTypes.add(entityId)
        }
      }
    }
    const customerBaseOptIn = indexesCustomerBaseEntity()
    const excludedEntityTypeSet = new Set<string>(listSearchTokenExcludedEntityTypes())
    for (const entityId of disabledConfiguredEntityTypes) {
      if (enabledConfiguredEntityTypes.has(entityId)) continue
      if (customerBaseOptIn && entityId === CUSTOMERS_BASE_ENTITY_TYPE) continue
      excludedEntityTypeSet.add(entityId)
    }

    // The rows themselves stay in `search_tokens` — list routes and the query engines' encrypted
    // like/ilike rewrite depend on them — so the exclusion is enforced here, at read time.
    const excludedEntityTypes = Array.from(excludedEntityTypeSet)
    const requestedEntityTypes = options.entityTypes?.length
      ? options.entityTypes.filter((entityType) => !excludedEntityTypes.includes(entityType))
      : undefined
    if (options.entityTypes?.length && !requestedEntityTypes?.length) return []

    const { tokens, hashes } = tokenizeQuery(query, config, { maxTerms: resolveSearchMaxQueryTerms(config) })
    if (tokens.length === 0) return []

    const groupKeys = ['entity_type', 'entity_id', 'organization_id'] as const
    const matchCountExpression = sql<string>`count(distinct token_hash)`
    const singleToken = tokens.length === 1
    const minMatches = Math.min(tokens.length, Math.max(1, Math.ceil(tokens.length * this.minMatchRatio)))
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

    const { withSearchTokenStorageModeRetry } = await import('@open-mercato/shared/lib/search/storageMode')

    const blockedSet = new Set<string>(scope.blockedEntityTypes)
    const excludedSet = new Set<string>(excludedEntityTypes)

    // Collect active declarative tokenParentSource entries (e.g. customer_person_profile -> customer_entity)
    // so both `legacy_v1_with_shadow` and `compact_v2` search parent tokens cleanly during zero-downtime cutover.
    const parentSourceArms: Array<{
      profileEntityId: string
      parentEntityId: string
      joinTable: string
      profileIdColumn: string
      parentIdColumn: string
    }> = []
    for (const moduleConfig of moduleConfigs) {
      for (const entityConfig of moduleConfig.entities) {
        if (entityConfig.enabled === false || !entityConfig.tokenParentSource) continue
        const profileEntityId = String(entityConfig.entityId)
        const parentEntityId = String(entityConfig.tokenParentSource.entityId)
        if (excludedSet.has(profileEntityId) || blockedSet.has(profileEntityId)) continue
        if (requestedEntityTypes !== undefined && !requestedEntityTypes.includes(profileEntityId)) continue
        parentSourceArms.push({
          profileEntityId,
          parentEntityId,
          joinTable: assertSafeSqlIdentifier(entityConfig.tokenParentSource.joinTable, 'tokenParentSource.joinTable'),
          profileIdColumn: assertSafeSqlIdentifier(
            entityConfig.tokenParentSource.profileIdColumn ?? 'id',
            'tokenParentSource.profileIdColumn',
          ),
          parentIdColumn: assertSafeSqlIdentifier(
            entityConfig.tokenParentSource.parentIdColumn,
            'tokenParentSource.parentIdColumn',
          ),
        })
      }
    }

    const rows = await withSearchTokenStorageModeRetry(this.db, async (mode) => {
      if (mode !== 'compact_v2') {
        if (parentSourceArms.length > 0) {
          const legacyArms: RawBuilder<unknown>[] = []
          const directPredicates: RawBuilder<boolean>[] = [
            sql<boolean>`st.token_hash = any(${sql.val(hashes)}::text[])`,
          ]
          if (globalEntityTypes.length === 0) {
            directPredicates.push(sql<boolean>`st.tenant_id = ${options.tenantId}`)
          } else {
            directPredicates.push(sql<boolean>`(
              st.tenant_id = ${options.tenantId}
              or (st.tenant_id is null and st.entity_type = any(${sql.val(globalEntityTypes)}::text[]))
            )`)
          }
          if (organizationIds) {
            if (globalEntityTypes.length === 0) {
              directPredicates.push(sql<boolean>`st.organization_id = any(${sql.val(organizationIds)}::uuid[])`)
            } else {
              directPredicates.push(sql<boolean>`(
                st.organization_id = any(${sql.val(organizationIds)}::uuid[])
                or (st.organization_id is null and st.tenant_id is null and st.entity_type = any(${sql.val(globalEntityTypes)}::text[]))
              )`)
            }
          }
          if (requestedEntityTypes?.length) {
            directPredicates.push(sql<boolean>`st.entity_type = any(${sql.val(requestedEntityTypes)}::text[])`)
          } else if (excludedEntityTypes.length) {
            directPredicates.push(sql<boolean>`not (st.entity_type = any(${sql.val(excludedEntityTypes)}::text[]))`)
          }
          if (scope.blockedEntityTypes.length) {
            directPredicates.push(sql<boolean>`not (st.entity_type = any(${sql.val(Array.from(scope.blockedEntityTypes))}::text[]))`)
          }
          legacyArms.push(sql`
            select
              st.entity_type as entity_type,
              st.entity_id as entity_id,
              st.organization_id as organization_id,
              st.tenant_id as tenant_id,
              st.token_hash as token_hash
            from search_tokens as st
            where ${sql.join(directPredicates, sql` and `)}
          `)

          for (const arm of parentSourceArms) {
            const parentPredicates: RawBuilder<boolean>[] = [
              sql<boolean>`st.tenant_id = ${options.tenantId}`,
              sql<boolean>`st.entity_type = ${arm.parentEntityId}`,
              sql<boolean>`st.token_hash = any(${sql.val(hashes)}::text[])`,
              sql<boolean>`p.tenant_id = ${options.tenantId}`,
              sql<boolean>`st.organization_id is not distinct from p.organization_id`,
            ]
            if (organizationIds) {
              parentPredicates.push(sql<boolean>`st.organization_id = any(${sql.val(organizationIds)}::uuid[])`)
              parentPredicates.push(sql<boolean>`p.organization_id = any(${sql.val(organizationIds)}::uuid[])`)
            }
            legacyArms.push(sql`
              select
                ${arm.profileEntityId}::text as entity_type,
                ${sql.ref(`p.${arm.profileIdColumn}`)}::text as entity_id,
                p.organization_id as organization_id,
                p.tenant_id as tenant_id,
                st.token_hash as token_hash
              from search_tokens as st
              inner join ${sql.table(arm.joinTable)} as p
                on ${sql.ref(`p.${arm.parentIdColumn}`)}::text = st.entity_id
              where ${sql.join(parentPredicates, sql` and `)}
            `)
          }

          const legacyOuterPredicates: RawBuilder<boolean>[] = [
            buildQueryIndexSearchScopePredicate(
              scope,
              {
                entityTypeRef: 'combined.entity_type',
                recordIdRef: 'combined.entity_id',
                organizationIdRef: 'combined.organization_id',
              },
              options.tenantId,
            ),
          ]
          if (scope.blockedEntityTypes.length > 0) {
            legacyOuterPredicates.push(
              sql<boolean>`not (combined.entity_type = any(${sql.val(Array.from(scope.blockedEntityTypes))}::text[]))`,
            )
          }
          if (options.indexDocFilter) {
            legacyOuterPredicates.push(
              buildIndexDocFilterExists(options.indexDocFilter, {
                entityTypeRef: 'combined.entity_type',
                recordIdRef: 'combined.entity_id',
                tenantIdRef: 'combined.tenant_id',
                tenantGlobalEntityTypes: globalEntityTypes,
              }),
            )
          }
          if (singleToken) {
            return await selectSingleTokenMatches(this.db, {
              arms: legacyArms,
              predicates: legacyOuterPredicates,
              limit,
              offset: options.offset,
            })
          }
          const legacyOffsetClause = options.offset !== undefined ? sql` offset ${options.offset}` : sql``
          const legacyUnionResult = await sql<{
            entity_type: string
            entity_id: string
            organization_id: string | null
            match_count: string | number
          }>`
            select
              combined.entity_type as entity_type,
              combined.entity_id as entity_id,
              combined.organization_id as organization_id,
              count(distinct combined.token_hash) as match_count
            from (${sql.join(legacyArms, sql` union all `)}) as combined
            where ${sql.join(legacyOuterPredicates, sql` and `)}
            group by combined.entity_type, combined.entity_id, combined.organization_id, combined.tenant_id
            order by count(distinct combined.token_hash) desc, combined.entity_type, combined.entity_id, combined.organization_id
            limit ${limit}${legacyOffsetClause}
          `.execute(this.db)
          return legacyUnionResult.rows
        }

        let scopedPostings = this.db
          .selectFrom('search_tokens' as any)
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

        if (scope.blockedEntityTypes.length) {
          scopedPostings = scopedPostings.where((expression) => expression('entity_type', 'not in', [...scope.blockedEntityTypes]))
        }

        // A declared catalogue's canonical tokens carry no organization either, so the
        // organization filter takes the same declaration-gated branch, narrowed to the fully
        // unscoped row: `SearchService` passes the selected organization even for a superadmin,
        // and an organization-only predicate would drop every catalogue hit.
        if (organizationIds) {
          scopedPostings = scopedPostings.where((eb) => (globalEntityTypes.length === 0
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
          scopedPostings = scopedPostings.where('entity_type' as any, 'in', requestedEntityTypes)
        } else if (excludedEntityTypes.length) {
          scopedPostings = scopedPostings.where('entity_type' as any, 'not in', excludedEntityTypes)
        }

        if (options.indexDocFilter) {
          scopedPostings = scopedPostings.where(
            buildIndexDocFilterExists(options.indexDocFilter, {
              entityTypeRef: 'search_tokens.entity_type',
              recordIdRef: 'search_tokens.entity_id',
              tenantIdRef: 'search_tokens.tenant_id',
              tenantGlobalEntityTypes: globalEntityTypes,
            }),
          )
        }

        const grouped = scopedPostings.groupBy(groupKeys)
        // One hash gives every group the same score. OFFSET 0 keeps the page limit outside
        // the grouped query, so PostgreSQL can use the tenant/hash index for sparse matches.
        const ranked = singleToken
          ? this.db.selectFrom(grouped.select(groupKeys).offset(0).as('matching_records'))
            .select([...groupKeys, sql<string>`1::bigint`.as('match_count')])
          : grouped.select([...groupKeys, matchCountExpression.as('match_count')]).orderBy(matchCountExpression, 'desc')

        let queryBuilder = ranked
          .orderBy('entity_type')
          .orderBy('entity_id')
          .orderBy('organization_id')
          .limit(limit)
        if (options.offset !== undefined) queryBuilder = queryBuilder.offset(options.offset)

        return await queryBuilder.execute() as TokenMatchRow[]
      }

      const { lookupSearchTokenEntityTypeIds } = await import('@open-mercato/shared/lib/search/dictionary')
      const { hashSearchTokenCandidates, resolveSearchTokenReadKeys } = await import('@open-mercato/shared/lib/search/tokenKey')

      const namesToLookup = new Set<string>([
        ...excludedEntityTypes,
        ...scope.blockedEntityTypes,
        ...globalEntityTypes,
        ...(requestedEntityTypes ?? []),
        ...parentSourceArms.map((entry) => entry.parentEntityId),
      ])
      const entityTypeIds = namesToLookup.size > 0
        ? await lookupSearchTokenEntityTypeIds(this.db, namesToLookup)
        : new Map<string, number>()

      const arms: RawBuilder<unknown>[] = []

      // Determine whether Arm 1 (tenant direct) or Arm 2 (tokenParentSource) can produce rows.
      const requestedTenantTypes = requestedEntityTypes?.filter(
        (entityType) => !blockedSet.has(entityType) && !globalTypes.has(entityType),
      )
      const requestedTenantTypeIds = requestedTenantTypes
        ? requestedTenantTypes
            .map((entityType) => entityTypeIds.get(entityType))
            .filter((id): id is number => id !== undefined)
        : null
      const activeParentArms = parentSourceArms
        .map((entry) => ({
          ...entry,
          parentTypeId: entityTypeIds.get(entry.parentEntityId),
        }))
        .filter((entry): entry is typeof entry & { parentTypeId: number } => entry.parentTypeId !== undefined)

      const needsTenantDirectArm = requestedTenantTypeIds === null || requestedTenantTypeIds.length > 0
      const needsTenantKeys = needsTenantDirectArm || activeParentArms.length > 0

      if (needsTenantKeys) {
        const tenantReadKeys = await resolveSearchTokenReadKeys({ tenantId: options.tenantId }, this.keyDeps)
        const { allHashes: tenantAllHashes, hashesByWord: tenantHashesByWord } = hashSearchTokenCandidates(
          tokens,
          tenantReadKeys,
        )
        if (tenantAllHashes.length > 0) {
          const tenantWordSlot = buildWordSlotExpr(sql.ref('st.token_hash'), tenantHashesByWord)

          // Arm 1: Tenant direct tokens
          if (needsTenantDirectArm) {
            const directPredicates: RawBuilder<boolean>[] = [
              sql<boolean>`st.tenant_id = ${options.tenantId}`,
              sql<boolean>`st.token_hash = any(${sql.val(tenantAllHashes)}::bigint[])`,
            ]
            if (organizationIds) {
              directPredicates.push(sql<boolean>`st.organization_id = any(${sql.val(organizationIds)}::uuid[])`)
            }
            if (requestedTenantTypeIds !== null) {
              directPredicates.push(sql<boolean>`st.entity_type = any(${sql.val(requestedTenantTypeIds)}::smallint[])`)
            } else {
              const disallowedIds = Array.from(new Set([
                ...excludedEntityTypes,
                ...scope.blockedEntityTypes,
              ]))
                .map((entityType) => entityTypeIds.get(entityType))
                .filter((id): id is number => id !== undefined)
              if (disallowedIds.length > 0) {
                directPredicates.push(sql<boolean>`not (st.entity_type = any(${sql.val(disallowedIds)}::smallint[]))`)
              }
            }
            arms.push(sql`
              select
                et.name as entity_type,
                st.entity_id as entity_id,
                st.organization_id as organization_id,
                st.tenant_id as tenant_id,
                ${tenantWordSlot} as word_slot
              from search_tokens as st
              inner join search_token_entity_types as et on et.id = st.entity_type
              where ${sql.join(directPredicates, sql` and `)}
            `)
          }

          // Arm 2: Tenant declarative tokenParentSource arms (e.g. customer_entity -> profile rows)
          for (const arm of activeParentArms) {
            const parentPredicates: RawBuilder<boolean>[] = [
              sql<boolean>`st.tenant_id = ${options.tenantId}`,
              sql<boolean>`st.entity_type = ${arm.parentTypeId}::smallint`,
              sql<boolean>`st.token_hash = any(${sql.val(tenantAllHashes)}::bigint[])`,
              sql<boolean>`p.tenant_id = ${options.tenantId}`,
              sql<boolean>`st.organization_id is not distinct from p.organization_id`,
            ]
            if (organizationIds) {
              parentPredicates.push(sql<boolean>`st.organization_id = any(${sql.val(organizationIds)}::uuid[])`)
              parentPredicates.push(sql<boolean>`p.organization_id = any(${sql.val(organizationIds)}::uuid[])`)
            }
            arms.push(sql`
              select
                ${arm.profileEntityId}::text as entity_type,
                ${sql.ref(`p.${arm.profileIdColumn}`)} as entity_id,
                p.organization_id as organization_id,
                p.tenant_id as tenant_id,
                ${tenantWordSlot} as word_slot
              from search_tokens as st
              inner join ${sql.table(arm.joinTable)} as p
                on ${sql.ref(`p.${arm.parentIdColumn}`)} = st.entity_id
              where ${sql.join(parentPredicates, sql` and `)}
            `)
          }
        }
      }

      // Arm 3: Platform-wide global catalogue tokens (`tenant_id IS NULL`, instance HKDF key)
      const globalTypeIds = globalEntityTypes
        .filter((entityType) => !blockedSet.has(entityType))
        .map((entityType) => entityTypeIds.get(entityType))
        .filter((id): id is number => id !== undefined)
      if (globalTypeIds.length > 0) {
        const instanceReadKeys = await resolveSearchTokenReadKeys({ tenantId: null }, this.keyDeps)
        const { allHashes: instanceAllHashes, hashesByWord: instanceHashesByWord } = hashSearchTokenCandidates(
          tokens,
          instanceReadKeys,
        )
        if (instanceAllHashes.length > 0) {
          const instanceWordSlot = buildWordSlotExpr(sql.ref('st.token_hash'), instanceHashesByWord)
          const globalPredicates: RawBuilder<boolean>[] = [
            sql<boolean>`st.tenant_id is null`,
            sql<boolean>`st.token_hash = any(${sql.val(instanceAllHashes)}::bigint[])`,
            sql<boolean>`st.entity_type = any(${sql.val(globalTypeIds)}::smallint[])`,
          ]
          if (organizationIds) {
            globalPredicates.push(sql<boolean>`st.organization_id is null`)
          }
          arms.push(sql`
            select
              et.name as entity_type,
              st.entity_id as entity_id,
              st.organization_id as organization_id,
              st.tenant_id as tenant_id,
              ${instanceWordSlot} as word_slot
            from search_tokens as st
            inner join search_token_entity_types as et on et.id = st.entity_type
            where ${sql.join(globalPredicates, sql` and `)}
          `)
        }
      }

      if (arms.length === 0) return []

      const unionSql = sql.join(arms, sql` union all `)
      const outerPredicates: RawBuilder<boolean>[] = [
        buildQueryIndexSearchScopePredicate(
          scope,
          {
            entityTypeRef: 'combined.entity_type',
            recordIdRef: 'combined.entity_id',
            organizationIdRef: 'combined.organization_id',
          },
          options.tenantId,
        ),
      ]
      if (scope.blockedEntityTypes.length > 0) {
        outerPredicates.push(
          sql<boolean>`not (combined.entity_type = any(${sql.val(Array.from(scope.blockedEntityTypes))}::text[]))`,
        )
      }
      if (!requestedEntityTypes?.length && excludedEntityTypes.length > 0) {
        outerPredicates.push(
          sql<boolean>`not (combined.entity_type = any(${sql.val(excludedEntityTypes)}::text[]))`,
        )
      }
      if (options.indexDocFilter) {
        outerPredicates.push(
          buildIndexDocFilterExists(options.indexDocFilter, {
            entityTypeRef: 'combined.entity_type',
            recordIdRef: 'combined.entity_id',
            tenantIdRef: 'combined.tenant_id',
            tenantGlobalEntityTypes: globalEntityTypes,
          }),
        )
      }

      if (singleToken) {
        return await selectSingleTokenMatches(this.db, {
          arms,
          predicates: outerPredicates,
          limit,
          offset: options.offset,
        })
      }

      const offsetClause = options.offset !== undefined ? sql` offset ${options.offset}` : sql``
      const result = await sql<{
        entity_type: string
        entity_id: string
        organization_id: string | null
        match_count: string | number
      }>`
        select
          combined.entity_type as entity_type,
          combined.entity_id::text as entity_id,
          combined.organization_id as organization_id,
          count(distinct combined.word_slot) as match_count
        from (${unionSql}) as combined
        where ${sql.join(outerPredicates, sql` and `)}
        group by combined.entity_type, combined.entity_id, combined.organization_id, combined.tenant_id
        order by count(distinct combined.word_slot) desc, combined.entity_type, combined.entity_id, combined.organization_id
        limit ${limit}${offsetClause}
      `.execute(this.db)

      return result.rows
    })

    // Rows arrive best-first, so the full matches are a prefix of the page. The partial ones are
    // flagged, not dropped: whether any full match is left can only be decided after the per-record
    // visibility filters that run downstream (`preferFullMatches`).
    return rows.map((row) => {
      const matchCount = typeof row.match_count === 'string' ? parseInt(row.match_count, 10) : row.match_count
      return {
        entityId: row.entity_type as EntityId,
        recordId: row.entity_id,
        score: matchCount / tokens.length,
        source: this.id,
        organizationId: row.organization_id ?? null,
        ...(matchCount < minMatches ? { partialMatch: true } : {}),
      }
    })
  }

  private isInTransaction(): boolean {
    return (this.db as { isTransaction?: boolean }).isTransaction === true
  }

  private asTransactionalBatchExecutor(): Kysely<any> {
    if (!this.isInTransaction()) return this.db
    const existingTrx = this.db
    const passthroughTransactionBuilder = {
      setIsolationLevel: () => passthroughTransactionBuilder,
      setAccessMode: () => passthroughTransactionBuilder,
      execute: async <T>(callback: (trx: Transaction<any>) => Promise<T>): Promise<T> =>
        callback(existingTrx as unknown as Transaction<any>),
    }
    return new Proxy(existingTrx, {
      get(target, prop) {
        if (prop === 'transaction') {
          return () => passthroughTransactionBuilder
        }
        // Pass `target` (not Proxy receiver) so Kysely/Transaction `#props` getters work.
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  private async resolvePolicyMetadataForDocs(
    records: ReadonlyArray<{
      entityType: string
      tenantId: string | null
      organizationId: string | null
      doc: Record<string, unknown> | null | undefined
    }>,
  ): Promise<Array<{ encryptedFields: Set<string> | null; multilineCustomFields: Set<string> }>> {
    const { resolveEncryptedFieldsForTokenPolicy } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )
    const { resolveEntitySearchFieldPolicy } = await import(
      '@open-mercato/shared/lib/search/fieldPolicy'
    )

    const cfKeysByEntity = new Map<string, {
      keys: Set<string>
      tenantIds: Set<string>
      organizationIds: Set<string>
    }>()
    for (const record of records) {
      if (!record.doc) continue
      for (const key of Object.keys(record.doc)) {
        if (!key.startsWith('cf:')) continue
        const bare = key.slice(3)
        if (!bare) continue
        let bucket = cfKeysByEntity.get(record.entityType)
        if (!bucket) {
          bucket = {
            keys: new Set<string>(),
            tenantIds: new Set<string>(),
            organizationIds: new Set<string>(),
          }
          cfKeysByEntity.set(record.entityType, bucket)
        }
        bucket.keys.add(bare)
        if (record.tenantId) bucket.tenantIds.add(record.tenantId)
        if (record.organizationId) bucket.organizationIds.add(record.organizationId)
      }
    }

    const defIndexByEntity = new Map<string, ReturnType<typeof buildCustomFieldDefinitionIndexFromRows> | null>()
    const typedDb = this.db as unknown as Kysely<SearchTokensPurgeDatabase>
    const inTransaction = this.isInTransaction()
    const canUseSavepoint = inTransaction && typeof (typedDb as { getExecutor?: unknown })?.getExecutor === 'function'
    for (const [entityType, bucket] of cfKeysByEntity.entries()) {
      if (typeof typedDb?.selectFrom !== 'function') {
        defIndexByEntity.set(entityType, null)
        continue
      }
      let savepointCreated = false
      try {
        if (canUseSavepoint) {
          await sql.raw(`SAVEPOINT ${TOKEN_STRATEGY_CF_DEFS_SAVEPOINT}`).execute(typedDb)
          savepointCreated = true
        }
        let defQuery = typedDb
          .selectFrom('custom_field_defs')
          .select(['key', 'kind', 'config_json', 'organization_id', 'tenant_id', 'updated_at'])
          .where('entity_id', '=', entityType)
          .where('key', 'in', Array.from(bucket.keys))
          .where('is_active', '=', true)
          .where('deleted_at', 'is', null)
        const tenantList = Array.from(bucket.tenantIds)
        if (tenantList.length > 0) {
          defQuery = defQuery.where((eb) => eb.or([
            eb('tenant_id', 'in', tenantList),
            eb('tenant_id', 'is', null),
          ]))
        } else {
          defQuery = defQuery.where('tenant_id', 'is', null)
        }
        const organizationList = Array.from(bucket.organizationIds)
        if (organizationList.length > 0) {
          defQuery = defQuery.where((eb) => eb.or([
            eb('organization_id', 'in', organizationList),
            eb('organization_id', 'is', null),
          ]))
        } else {
          defQuery = defQuery.where('organization_id', 'is', null)
        }
        const defRows = await defQuery.execute()
        if (savepointCreated) {
          await sql.raw(`RELEASE SAVEPOINT ${TOKEN_STRATEGY_CF_DEFS_SAVEPOINT}`).execute(typedDb)
          savepointCreated = false
        }
        defIndexByEntity.set(
          entityType,
          buildCustomFieldDefinitionIndexFromRows(
            defRows.map((row): CustomFieldDefinitionRow => ({
              key: String(row.key ?? ''),
              entityId: entityType,
              kind: typeof row.kind === 'string' ? row.kind : null,
              configJson: row.config_json,
              organizationId: row.organization_id ?? null,
              tenantId: row.tenant_id ?? null,
              deletedAt: null,
              updatedAt: row.updated_at ?? null,
            })),
            { organizationIds: organizationList },
          ),
        )
      } catch (error) {
        let savepointRecovered = false
        if (savepointCreated) {
          try {
            await sql.raw(`ROLLBACK TO SAVEPOINT ${TOKEN_STRATEGY_CF_DEFS_SAVEPOINT}`).execute(typedDb)
            await sql.raw(`RELEASE SAVEPOINT ${TOKEN_STRATEGY_CF_DEFS_SAVEPOINT}`).execute(typedDb)
            savepointRecovered = true
          } catch {
            // Outer transaction cannot be recovered via savepoint; rethrow below.
          }
        }
        logger.warn('Failed to load custom_field_defs for TokenSearchStrategy write; failing closed', {
          entityType,
          err: error,
        })
        try {
          reportTelemetryError(error, {
            module: 'search',
            code: 'search.token_strategy_cf_defs_failed',
            attributes: { entityType },
          })
        } catch {
          // Telemetry faults must never fail indexing.
        }
        if (inTransaction && !savepointRecovered) {
          throw error
        }
        defIndexByEntity.set(entityType, null)
      }
    }

    const encryptionEnabled = isTenantDataEncryptionEnabled()
    const hasEncryptionLookup = typeof this.encryptionService?.getEncryptedFieldNames === 'function'
    const baseEncryptedCache = new Map<string, Set<string> | null>()
    const results: Array<{ encryptedFields: Set<string> | null; multilineCustomFields: Set<string> }> = []

    for (const record of records) {
      const multilineCustomFields = new Set<string>()
      let encryptedCustomFields: Set<string> | null = new Set<string>()

      if (record.doc) {
        const hasCfKeys = Object.keys(record.doc).some((key) => key.startsWith('cf:'))
        if (hasCfKeys) {
          const defIndex = defIndexByEntity.get(record.entityType) ?? null
          if (!defIndex) {
            encryptedCustomFields = encryptionEnabled ? null : new Set<string>()
          } else {
            for (const key of Object.keys(record.doc)) {
              if (!key.startsWith('cf:')) continue
              const bare = key.slice(3)
              const definitions = defIndex.get(normalizeDefinitionKey(bare)) ?? []
              const scopedDefinitions = definitions.filter((candidate) => {
                const candidateTenantId = candidate.tenantId ?? null
                const candidateOrgId = candidate.organizationId ?? null
                if (candidateTenantId !== null && candidateTenantId !== record.tenantId) {
                  return false
                }
                if (candidateOrgId !== null && candidateOrgId !== record.organizationId) {
                  return false
                }
                return true
              })
              const def = selectDefinitionForRecord(scopedDefinitions, record.organizationId, record.tenantId)
              if (!def) continue
              const normalizedCf = `cf:${bare.toLowerCase()}`
              if (encryptionEnabled && def.encrypted === true) encryptedCustomFields.add(normalizedCf)
              if (def.kind === 'multiline') multilineCustomFields.add(normalizedCf)
            }
          }
        }
      }

      if (encryptedCustomFields === null) {
        results.push({ encryptedFields: null, multilineCustomFields })
        continue
      }

      if (!encryptionEnabled) {
        results.push({ encryptedFields: encryptedCustomFields, multilineCustomFields })
        continue
      }

      if (!hasEncryptionLookup) {
        results.push({ encryptedFields: null, multilineCustomFields })
        continue
      }

      const policy = resolveEntitySearchFieldPolicy(record.entityType)
      const cacheKey = `${record.entityType}|${record.tenantId ?? '__null__'}|${record.organizationId ?? '__null__'}`
      let baseEncrypted: Set<string> | null
      const cached = baseEncryptedCache.get(cacheKey)
      if (cached !== undefined) {
        baseEncrypted = cached
      } else {
        const getEncryptedFieldNames = this.encryptionService!.getEncryptedFieldNames!.bind(this.encryptionService)
        baseEncrypted = await resolveEncryptedFieldsForTokenPolicy({
          entityType: record.entityType,
          tenantId: record.tenantId,
          organizationId: record.organizationId,
          encryption: { getEncryptedFieldNames },
          policy,
        })
        baseEncryptedCache.set(cacheKey, baseEncrypted)
      }

      if (baseEncrypted === null) {
        results.push({ encryptedFields: null, multilineCustomFields })
      } else {
        const merged = new Set<string>(baseEncrypted)
        for (const field of encryptedCustomFields) merged.add(field)
        results.push({ encryptedFields: merged, multilineCustomFields })
      }
    }

    return results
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
    const normalizedDoc = normalizeCustomFieldKeys(record.fields)
    const tenantId = global ? null : record.tenantId
    const organizationId = global ? null : (record.organizationId ?? null)
    const [policyMeta] = await this.resolvePolicyMetadataForDocs([{
      entityType: record.entityId,
      tenantId,
      organizationId,
      doc: normalizedDoc,
    }])
    await replaceSearchTokensForRecord(this.db, {
      entityType: record.entityId,
      recordId: record.recordId,
      tenantId,
      organizationId,
      doc: normalizedDoc,
      encryptedFields: policyMeta?.encryptedFields,
      multilineCustomFields: policyMeta?.multilineCustomFields,
      keyDeps: this.keyDeps,
    }, {
      ...(this.isInTransaction() ? { trx: this.db } : {}),
      scopeDeleteToDocFields: true,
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
      anyOrganization: true,
    }, this.isInTransaction() ? { trx: this.db } : undefined)
  }

  async bulkIndex(records: IndexableRecord[]): Promise<void> {
    if (records.length === 0) return

    const { replaceSearchTokensForBatch } = await import(
      '@open-mercato/core/modules/query_index/lib/search-tokens'
    )

    const { resolveQueryIndexSearchScope, filterQueryIndexSearchRecords } = await import('@open-mercato/core/modules/query_index/lib/search-scope')
    const scope = await resolveQueryIndexSearchScope()
    const allowedRecords = await filterQueryIndexSearchRecords(this.db, scope, records)
    const normalizedEntries = allowedRecords.map((record) => {
      const global = scope.tenantGlobalEntityTypes.includes(record.entityId)
      return {
        entityType: record.entityId,
        recordId: record.recordId,
        tenantId: global ? null : record.tenantId,
        organizationId: global ? null : (record.organizationId ?? null),
        doc: normalizeCustomFieldKeys(record.fields) as Record<string, unknown>,
      }
    })
    const policyMetas = await this.resolvePolicyMetadataForDocs(normalizedEntries)
    const payloads = normalizedEntries.map((entry, idx) => ({
      ...entry,
      encryptedFields: policyMetas[idx]?.encryptedFields,
      multilineCustomFields: policyMetas[idx]?.multilineCustomFields,
      keyDeps: this.keyDeps,
    }))

    if (payloads.length) {
      await replaceSearchTokensForBatch(this.asTransactionalBatchExecutor(), payloads, {
        scopeDeleteToDocFields: true,
      })
    }
  }

  async purge(entityId: EntityId, tenantId: string, organizationId?: string | null): Promise<void> {
    const normalizedOrganizationId =
      typeof organizationId === 'string' && organizationId.trim().length > 0 ? organizationId.trim() : null
    const { lookupSearchTokenEntityTypeId } = await import('@open-mercato/shared/lib/search/dictionary')
    const { withSearchTokenStorageModeRetry } = await import('@open-mercato/shared/lib/search/storageMode')
    const typedDb = this.db as unknown as Kysely<SearchTokensPurgeDatabase>

    const deleteFromTable = async (
      executor: Kysely<SearchTokensPurgeDatabase> | Transaction<SearchTokensPurgeDatabase>,
      tableName: 'search_tokens' | 'search_tokens_v2',
      entityTypeValue: string | number,
      entityIds?: readonly string[],
    ): Promise<void> => {
      let query = executor.deleteFrom(tableName)
      query = typeof entityTypeValue === 'number'
        ? query.where(sql<boolean>`entity_type = ${entityTypeValue}::smallint`)
        : query.where('entity_type', '=', entityTypeValue)
      query = query.where('tenant_id', '=', tenantId)
      if (normalizedOrganizationId !== null) {
        query = query.where('organization_id', '=', normalizedOrganizationId)
      }
      if (entityIds?.length) {
        query = query.where('entity_id', 'in', Array.from(entityIds))
      }
      await query.execute()
    }

    const purgeCompactTableLocked = async (
      tableName: 'search_tokens' | 'search_tokens_v2',
      entityTypeId: number,
    ): Promise<void> => {
      const {
        acquireSearchTokenShadowLocks,
        isSearchTokenUuid,
        normalizeSearchTokenUuid,
        runReadCommittedTransaction,
      } = await import('@open-mercato/core/modules/query_index/lib/search-tokens')
      const COMPACT_PURGE_LOCK_BATCH_SIZE = 500
      let cursorId: string | null = null
      while (true) {
        let idQuery = typedDb
          .selectFrom(tableName)
          .select('entity_id')
          .distinct()
          .where(sql<boolean>`entity_type = ${entityTypeId}::smallint`)
          .where('tenant_id', '=', tenantId)
        if (normalizedOrganizationId !== null) {
          idQuery = idQuery.where('organization_id', '=', normalizedOrganizationId)
        }
        if (cursorId !== null) {
          idQuery = idQuery.where('entity_id', '>', cursorId)
        }
        const idRows = await idQuery
          .orderBy('entity_id', 'asc')
          .limit(COMPACT_PURGE_LOCK_BATCH_SIZE)
          .execute()
        if (!idRows.length) break

        cursorId = normalizeSearchTokenUuid(String(idRows[idRows.length - 1]!.entity_id))
        const candidateIds = idRows
          .map((row) => String(row.entity_id))
          .filter((id) => isSearchTokenUuid(id))
          .map((id) => normalizeSearchTokenUuid(id))

        if (candidateIds.length > 0) {
          const deleteLockedBatch = async (
            trx: Kysely<SearchTokensPurgeDatabase> | Transaction<SearchTokensPurgeDatabase>,
          ): Promise<void> => {
            await acquireSearchTokenShadowLocks(trx as unknown as Kysely<any>, entityId, candidateIds)
            await deleteFromTable(trx, tableName, entityTypeId, candidateIds)
          }
          if (this.isInTransaction()) {
            await deleteLockedBatch(typedDb)
          } else {
            await runReadCommittedTransaction(typedDb as unknown as Kysely<any>, async (trx) => {
              await deleteLockedBatch(trx as unknown as Transaction<SearchTokensPurgeDatabase>)
            })
          }
        }

        if (idRows.length < COMPACT_PURGE_LOCK_BATCH_SIZE) break
      }
    }

    await withSearchTokenStorageModeRetry(typedDb, async (mode) => {
      if (mode === 'compact_v2') {
        const entityTypeId = await lookupSearchTokenEntityTypeId(typedDb, entityId, {
          bypassNegativeCache: true,
        })
        if (entityTypeId === null) return
        await purgeCompactTableLocked('search_tokens', entityTypeId)
        return
      }

      await deleteFromTable(typedDb, 'search_tokens', entityId)
      if (mode === 'legacy_v1_with_shadow') {
        const entityTypeId = await lookupSearchTokenEntityTypeId(typedDb, entityId, {
          bypassNegativeCache: true,
        })
        if (entityTypeId !== null) {
          await purgeCompactTableLocked('search_tokens_v2', entityTypeId)
        }
      }
    })
  }
}
