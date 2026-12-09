import {
  type ExpressionBuilder,
  type Kysely,
  type OperationNodeSource,
  type RawBuilder,
  type SelectQueryBuilder,
  sql,
} from 'kysely'
import {
  resolveSearchConfig,
  resolveSearchMaxCrossTenantScopes,
  resolveSearchMaxQueryTerms,
  type SearchConfig,
} from './config'
import { mapWithConcurrency } from '../query/bounded-decrypt'
import {
  lookupSearchTokenEntityTypeId,
  lookupSearchTokenEntityTypeIds,
  lookupSearchTokenFieldIds,
} from './dictionary'
import { isLongTextSearchField, resolveEntitySearchFieldPolicy } from './fieldPolicy'
import {
  detectSearchTokenStorageMode,
  withSearchTokenStorageModeRetry,
  type SearchTokenStorageMode,
} from './storageMode'
import {
  hashSearchTokenCandidates,
  resolveSearchTokenReadKeys,
  type SearchTokenKeyDeps,
  type SearchTokenKeyMaterial,
} from './tokenKey'
import { tokenizeQueryForField } from './tokenize'

const SQL_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i
const AGGREGATE_SEARCH_FIELD = 'search_text'

export type SearchTokenDatabase = {
  search_tokens: {
    entity_id: string
    entity_type: string | number
    field: string | number
    token_hash: string | bigint
    tenant_id: string | null
    organization_id: string | null
  }
}

/**
 * Tenant/organization scoping for a `search_tokens` lookup.
 *
 * `undefined` and `null` are NOT interchangeable:
 * - `undefined` performs a complete keyset-paged cross-tenant superadmin lookup across all
 *   authorized active tenants (in deterministic `tenant_id` pages sized by
 *   `OM_SEARCH_MAX_CROSS_TENANT_SCOPES`) plus one authorized global (`tenant_id IS NULL`) pass.
 * - `null` emits `IS NULL` matching only globally scoped rows (hashed with the instance key).
 * - `organizationIds: []` (with `organizationId === undefined`) fails closed and returns empty matches.
 */
export type SearchTokenScope = {
  tenantId?: string | null
  organizationId?: string | null
  organizationIds?: readonly string[] | null
}

/**
 * Why a lookup could not produce an id set. Callers MUST NOT read these as
 * "nothing matched" — the token index was never consulted, so the caller's own
 * predicate (usually an `ilike`) is still the authoritative one.
 */
export type SearchTokenLookupSkipReason = 'empty-query' | 'search-disabled' | 'no-tokens'

export type SearchTokenLookupResult =
  | { matched: true; ids: string[] }
  | { matched: false; reason: SearchTokenLookupSkipReason }

export type FindEntityIdsBySearchTokensInput<DB = SearchTokenDatabase> = {
  db: Kysely<DB>
  entityType: string
  query: string
  fields?: readonly string[] | null
  scope?: SearchTokenScope
  config?: SearchConfig
  keyDeps?: SearchTokenKeyDeps
}

export type SearchTokenCrossSourceSpec = {
  entityType: string
  fields?: readonly string[] | null
  mapToEntityIds?: {
    table: string
    sourceColumn?: string
    targetColumn: string
    tenantColumn?: string
    organizationColumn?: string
  }
}

export type FindEntityIdsBySearchTokensAcrossSourcesInput<DB = SearchTokenDatabase> = {
  db: Kysely<DB>
  sources: readonly SearchTokenCrossSourceSpec[]
  query: string
  scope?: SearchTokenScope
  config?: SearchConfig
  keyDeps?: SearchTokenKeyDeps
}

function assertValidSqlIdentifier(identifier: string, label: string): string {
  if (typeof identifier !== 'string' || !SQL_IDENTIFIER_RE.test(identifier)) {
    throw new Error(`[internal] Invalid SQL identifier for ${label}: ${String(identifier)}`)
  }
  return identifier
}

function isExplicitEmptyOrganizationScope(scope: SearchTokenScope | undefined): boolean {
  return scope?.organizationId === undefined
    && Array.isArray(scope?.organizationIds)
    && scope.organizationIds.length === 0
}

function includesLongTextField(
  entityType: string,
  fields: readonly string[],
  config: SearchConfig,
): boolean {
  if (!fields.length) return false
  const policy = resolveEntitySearchFieldPolicy(entityType, config)
  return fields.some((field) => isLongTextSearchField(policy, field))
}

function buildCompactWordSlotCaseSql(
  hashColumnRef: RawBuilder<unknown>,
  hashesByWord: readonly (readonly string[])[],
): RawBuilder<number> {
  const whenClauses = hashesByWord.map((wordHashes, wordIndex) =>
    sql`when ${hashColumnRef} = any(${sql.val(Array.from(wordHashes))}::bigint[]) then ${wordIndex}`,
  )
  return sql<number>`case ${sql.join(whenClauses, sql` `)} end`
}

function buildCompactMultiWordHavingSql(
  hashColumnRef: RawBuilder<unknown>,
  hashesByWord: readonly (readonly string[])[],
  isMultiKey: boolean,
): RawBuilder<boolean> {
  if (!isMultiKey) {
    return sql<boolean>`count(distinct ${hashColumnRef}) >= ${hashesByWord.length}`
  }
  const slotCase = buildCompactWordSlotCaseSql(hashColumnRef, hashesByWord)
  return sql<boolean>`count(distinct (${slotCase})) >= ${hashesByWord.length}`
}

function resolveOrganizationIds(scope: SearchTokenScope | undefined): string[] | null {
  return scope?.organizationId === undefined && scope?.organizationIds && scope.organizationIds.length > 0
    ? Array.from(scope.organizationIds)
    : null
}

function appendOrganizationPredicates(
  predicates: RawBuilder<boolean>[],
  columnRef: RawBuilder<unknown>,
  scope: SearchTokenScope | undefined,
  orgIds: string[] | null,
): void {
  if (scope?.organizationId !== undefined) {
    predicates.push(
      scope.organizationId === null
        ? sql<boolean>`${columnRef} is null`
        : sql<boolean>`${columnRef} = ${scope.organizationId}`,
    )
  } else if (orgIds) {
    predicates.push(sql<boolean>`${columnRef} = any(${sql.val(orgIds)}::uuid[])`)
  }
}

async function resolveCompactFieldFilterIds(
  db: Kysely<any>,
  scopedFields: readonly string[],
): Promise<{ mode: 'all' } | { mode: 'none' } | { mode: 'ids'; ids: number[] }> {
  if (!scopedFields.length || scopedFields.includes(AGGREGATE_SEARCH_FIELD)) {
    return { mode: 'all' }
  }
  const fieldMap = await lookupSearchTokenFieldIds(db, scopedFields)
  const ids = Array.from(new Set(fieldMap.values()))
  if (!ids.length) return { mode: 'none' }
  return { mode: 'ids', ids }
}

async function fetchNextCrossTenantPage(params: {
  db: Kysely<any>
  entityTypePredicate: RawBuilder<boolean>
  scope: SearchTokenScope | undefined
  orgIds: string[] | null
  cursor: string | null
  pageSize: number
}): Promise<string[]> {
  const predicates: RawBuilder<boolean>[] = [
    params.entityTypePredicate,
    sql<boolean>`tenant_id is not null`,
  ]
  appendOrganizationPredicates(predicates, sql.ref('organization_id'), params.scope, params.orgIds)
  if (params.cursor !== null) {
    predicates.push(sql<boolean>`tenant_id > ${params.cursor}::uuid`)
  }
  const tenantRows = await sql<{ tenant_id: string | null }>`
    select distinct tenant_id
    from search_tokens
    where ${sql.join(predicates, sql` and `)}
    order by tenant_id asc
    limit ${params.pageSize}
  `.execute(params.db)

  return tenantRows.rows
    .map((row) => (typeof row.tenant_id === 'string' && row.tenant_id.length > 0 ? row.tenant_id : null))
    .filter((id): id is string => id !== null)
}

async function hasAuthorizedNullTenantTokens(params: {
  db: Kysely<any>
  entityTypePredicate: RawBuilder<boolean>
  scope: SearchTokenScope | undefined
  orgIds: string[] | null
}): Promise<boolean> {
  const predicates: RawBuilder<boolean>[] = [
    params.entityTypePredicate,
    sql<boolean>`tenant_id is null`,
  ]
  appendOrganizationPredicates(predicates, sql.ref('organization_id'), params.scope, params.orgIds)
  const probe = await sql`
    select 1
    from search_tokens
    where ${sql.join(predicates, sql` and `)}
    limit 1
  `.execute(params.db)
  return probe.rows.length > 0
}

const CROSS_TENANT_KEY_RESOLUTION_CONCURRENCY = 16

async function buildCrossTenantUnnestVectors(
  tenantIds: readonly string[],
  tokens: readonly string[],
  keyDeps: SearchTokenKeyDeps | undefined,
): Promise<{ vTenantIds: string[]; vTokenHashes: string[]; vWordSlots: number[] }> {
  const vTenantIds: string[] = []
  const vTokenHashes: string[] = []
  const vWordSlots: number[] = []
  const resolvedByTenant = await mapWithConcurrency(
    tenantIds,
    CROSS_TENANT_KEY_RESOLUTION_CONCURRENCY,
    async (tenantId) => {
      const readKeys = await resolveSearchTokenReadKeys({ tenantId }, keyDeps, {
        updateScopeWarmCache: false,
      })
      const { hashesByWord } = hashSearchTokenCandidates(tokens, readKeys)
      return { tenantId, hashesByWord }
    },
  )
  for (const { tenantId, hashesByWord } of resolvedByTenant) {
    for (let wordSlot = 0; wordSlot < hashesByWord.length; wordSlot += 1) {
      for (const hash of hashesByWord[wordSlot]) {
        vTenantIds.push(tenantId)
        vTokenHashes.push(hash)
        vWordSlots.push(wordSlot)
      }
    }
  }
  return { vTenantIds, vTokenHashes, vWordSlots }
}

async function findCompactEntityIdsCrossTenant(params: {
  db: Kysely<any>
  entityType: string
  entityTypeId: number
  fieldFilter: { mode: 'all' } | { mode: 'ids'; ids: number[] }
  tokens: readonly string[]
  scope: SearchTokenScope | undefined
  config: SearchConfig
  keyDeps?: SearchTokenKeyDeps
}): Promise<string[]> {
  const pageSize = resolveSearchMaxCrossTenantScopes(params.config)
  const entityTypePredicate = sql<boolean>`entity_type = ${params.entityTypeId}`
  const orgIds = resolveOrganizationIds(params.scope)
  const matchedIds = new Set<string>()

  const buildFieldPredicates = (): RawBuilder<boolean>[] => {
    if (params.fieldFilter.mode === 'all') return []
    if (params.fieldFilter.ids.length === 1) {
      return [sql<boolean>`st.field = ${params.fieldFilter.ids[0]}`]
    }
    return [sql<boolean>`st.field = any(${sql.val(params.fieldFilter.ids)}::int[])`]
  }

  let cursor: string | null = null
  while (true) {
    const pageTenants = await fetchNextCrossTenantPage({
      db: params.db,
      entityTypePredicate,
      scope: params.scope,
      orgIds,
      cursor,
      pageSize,
    })
    if (!pageTenants.length) break

    const { vTenantIds, vTokenHashes, vWordSlots } = await buildCrossTenantUnnestVectors(
      pageTenants,
      params.tokens,
      params.keyDeps,
    )

    if (vTenantIds.length > 0) {
      const predicates: RawBuilder<boolean>[] = [
        sql<boolean>`st.entity_type = ${params.entityTypeId}`,
        ...buildFieldPredicates(),
      ]
      appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), params.scope, orgIds)
      const pageSql = params.tokens.length === 1
        ? sql<{ entity_id: unknown }>`
            select distinct st.entity_id::text as entity_id
            from search_tokens st
            inner join unnest(
              ${sql.val(vTenantIds)}::uuid[],
              ${sql.val(vTokenHashes)}::bigint[],
              ${sql.val(vWordSlots)}::integer[]
            ) as v(tenant_id, token_hash, word_slot)
              on st.tenant_id = v.tenant_id and st.token_hash = v.token_hash
            where ${sql.join(predicates, sql` and `)}
          `
        : sql<{ entity_id: unknown }>`
            select distinct st.entity_id::text as entity_id
            from search_tokens st
            inner join unnest(
              ${sql.val(vTenantIds)}::uuid[],
              ${sql.val(vTokenHashes)}::bigint[],
              ${sql.val(vWordSlots)}::integer[]
            ) as v(tenant_id, token_hash, word_slot)
              on st.tenant_id = v.tenant_id and st.token_hash = v.token_hash
            where ${sql.join(predicates, sql` and `)}
            group by st.tenant_id, st.entity_id
            having count(distinct v.word_slot) >= ${params.tokens.length}
          `
      const pageResult = await pageSql.execute(params.db)
      for (const row of pageResult.rows) {
        if (typeof row.entity_id === 'string' && row.entity_id.length > 0) {
          matchedIds.add(row.entity_id)
        }
      }
    }

    if (pageTenants.length < pageSize) break
    const nextCursor = pageTenants[pageTenants.length - 1]
    if (nextCursor === cursor) break
    cursor = nextCursor
  }

  const hasNullTenant = await hasAuthorizedNullTenantTokens({
    db: params.db,
    entityTypePredicate,
    scope: params.scope,
    orgIds,
  })
  if (hasNullTenant) {
    const readKeys = await resolveSearchTokenReadKeys({ tenantId: null }, params.keyDeps)
    const { allHashes, hashesByWord } = hashSearchTokenCandidates(params.tokens, readKeys)
    if (allHashes.length > 0) {
      const predicates: RawBuilder<boolean>[] = [
        sql<boolean>`st.tenant_id is null`,
        sql<boolean>`st.token_hash = any(${sql.val(allHashes)}::bigint[])`,
        sql<boolean>`st.entity_type = ${params.entityTypeId}`,
        ...buildFieldPredicates(),
      ]
      appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), params.scope, orgIds)
      const isMultiKey = readKeys.length > 1
      const nullSql = params.tokens.length === 1
        ? sql<{ entity_id: unknown }>`
            select distinct st.entity_id::text as entity_id
            from search_tokens st
            where ${sql.join(predicates, sql` and `)}
          `
        : sql<{ entity_id: unknown }>`
            select st.entity_id::text as entity_id
            from search_tokens st
            where ${sql.join(predicates, sql` and `)}
            group by st.entity_id
            having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), hashesByWord, isMultiKey)}
          `
      const nullResult = await nullSql.execute(params.db)
      for (const row of nullResult.rows) {
        if (typeof row.entity_id === 'string' && row.entity_id.length > 0) {
          matchedIds.add(row.entity_id)
        }
      }
    }
  }

  return Array.from(matchedIds)
}

/**
 * Resolve the record ids whose indexed `search_tokens` cover every token in
 * `query`.
 */
export async function findEntityIdsBySearchTokens<DB = SearchTokenDatabase>({
  db,
  entityType,
  query,
  fields,
  scope,
  config,
  keyDeps,
}: FindEntityIdsBySearchTokensInput<DB>): Promise<SearchTokenLookupResult> {
  const trimmed = query.trim()
  if (!trimmed) return { matched: false, reason: 'empty-query' }

  const searchConfig = config ?? resolveSearchConfig()
  if (!searchConfig.enabled) return { matched: false, reason: 'search-disabled' }

  if (isExplicitEmptyOrganizationScope(scope)) {
    return { matched: true, ids: [] }
  }

  const scopedFields = (fields ?? []).filter((field) => typeof field === 'string' && field.length > 0)
  const isLongText = includesLongTextField(entityType, scopedFields, searchConfig)
  const { tokens, hashes } = tokenizeQueryForField(trimmed, searchConfig, {
    isLongText,
    maxTerms: resolveSearchMaxQueryTerms(searchConfig),
  })
  if (!tokens.length) return { matched: false, reason: 'no-tokens' }

  const orgIds = resolveOrganizationIds(scope)

  const ids = await withSearchTokenStorageModeRetry(db as Kysely<any>, async (mode) => {
    if (mode !== 'compact_v2') {
      let builder = (db as Kysely<any>)
        .selectFrom('search_tokens')
        .select('entity_id')
        .where('entity_type', '=', entityType)
        .where('token_hash', 'in', hashes)

      const hasLegacyAggregateField = scopedFields.includes(AGGREGATE_SEARCH_FIELD)
      if (!hasLegacyAggregateField) {
        if (scopedFields.length === 1) {
          builder = builder.where('field', '=', scopedFields[0])
        } else if (scopedFields.length > 1) {
          builder = builder.where('field', 'in', Array.from(scopedFields))
        }
      }

      if (scope?.tenantId !== undefined) {
        builder = scope.tenantId === null
          ? builder.where('tenant_id', 'is', null)
          : builder.where('tenant_id', '=', scope.tenantId)
      }

      if (scope?.organizationId !== undefined) {
        builder = scope.organizationId === null
          ? builder.where('organization_id', 'is', null)
          : builder.where('organization_id', '=', scope.organizationId)
      } else if (orgIds) {
        builder = builder.where('organization_id', 'in', orgIds)
      }

      const rows = (await builder
        .groupBy('entity_id')
        .having(sql<boolean>`count(distinct token_hash) >= ${hashes.length}`)
        .execute()) as Array<{ entity_id?: unknown }>

      return rows
        .map((row) => (typeof row.entity_id === 'string' ? row.entity_id : null))
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    }

    const entityTypeId = await lookupSearchTokenEntityTypeId(db as Kysely<any>, entityType)
    if (entityTypeId === null) return []

    const fieldFilter = await resolveCompactFieldFilterIds(db as Kysely<any>, scopedFields)
    if (fieldFilter.mode === 'none') return []

    if (scope?.tenantId === undefined) {
      return findCompactEntityIdsCrossTenant({
        db: db as Kysely<any>,
        entityType,
        entityTypeId,
        fieldFilter,
        tokens,
        scope,
        config: searchConfig,
        keyDeps,
      })
    }

    const readKeys = await resolveSearchTokenReadKeys({ tenantId: scope.tenantId }, keyDeps)
    const { allHashes, hashesByWord } = hashSearchTokenCandidates(tokens, readKeys)
    if (!allHashes.length) return []

    const predicates: RawBuilder<boolean>[] = [
      scope.tenantId === null
        ? sql<boolean>`st.tenant_id is null`
        : sql<boolean>`st.tenant_id = ${scope.tenantId}`,
      sql<boolean>`st.token_hash = any(${sql.val(allHashes)}::bigint[])`,
      sql<boolean>`st.entity_type = ${entityTypeId}`,
    ]

    if (fieldFilter.mode === 'ids') {
      predicates.push(
        fieldFilter.ids.length === 1
          ? sql<boolean>`st.field = ${fieldFilter.ids[0]}`
          : sql<boolean>`st.field = any(${sql.val(fieldFilter.ids)}::int[])`,
      )
    }

    appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), scope, orgIds)

    const isMultiKey = readKeys.length > 1
    const querySql = tokens.length === 1
      ? sql<{ entity_id: unknown }>`
          select distinct st.entity_id::text as entity_id
          from search_tokens st
          where ${sql.join(predicates, sql` and `)}
        `
      : sql<{ entity_id: unknown }>`
          select st.entity_id::text as entity_id
          from search_tokens st
          where ${sql.join(predicates, sql` and `)}
          group by st.entity_id
          having ${buildCompactMultiWordHavingSql(sql.ref('st.token_hash'), hashesByWord, isMultiKey)}
        `

    const result = await querySql.execute(db as Kysely<any>)
    return result.rows
      .map((row) => (typeof row.entity_id === 'string' ? row.entity_id : null))
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  })

  return { matched: true, ids }
}

/**
 * Resolve entity ids matching ALL query words across one or more token sources
 * in a single SQL `UNION ALL` query, joining mapped child/profile tables before
 * `GROUP BY resolved_entity_id HAVING ...` so cross-source multi-word phrases
 * (e.g. customer entity + person/company profile) match in one round trip.
 */
export async function findEntityIdsBySearchTokensAcrossSources<DB = SearchTokenDatabase>({
  db,
  sources,
  query,
  scope,
  config,
  keyDeps,
}: FindEntityIdsBySearchTokensAcrossSourcesInput<DB>): Promise<SearchTokenLookupResult> {
  const trimmed = query.trim()
  if (!trimmed) return { matched: false, reason: 'empty-query' }

  const searchConfig = config ?? resolveSearchConfig()
  if (!searchConfig.enabled) return { matched: false, reason: 'search-disabled' }

  if (!sources.length) return { matched: true, ids: [] }

  if (isExplicitEmptyOrganizationScope(scope)) {
    return { matched: true, ids: [] }
  }

  if (sources.length === 1 && !sources[0].mapToEntityIds) {
    return findEntityIdsBySearchTokens({
      db,
      entityType: sources[0].entityType,
      query: trimmed,
      fields: sources[0].fields,
      scope,
      config: searchConfig,
      keyDeps,
    })
  }

  const normalizedSources = sources.map((source) => ({
    entityType: source.entityType,
    fields: (source.fields ?? []).filter((field) => typeof field === 'string' && field.length > 0),
    mapToEntityIds: source.mapToEntityIds,
  }))

  for (const source of normalizedSources) {
    if (!source.mapToEntityIds) continue
    assertValidSqlIdentifier(source.mapToEntityIds.table, 'table')
    assertValidSqlIdentifier(source.mapToEntityIds.sourceColumn ?? 'id', 'sourceColumn')
    assertValidSqlIdentifier(source.mapToEntityIds.targetColumn, 'targetColumn')
    assertValidSqlIdentifier(source.mapToEntityIds.tenantColumn ?? 'tenant_id', 'tenantColumn')
    assertValidSqlIdentifier(source.mapToEntityIds.organizationColumn ?? 'organization_id', 'organizationColumn')
  }

  const isLongText = normalizedSources.some((source) =>
    includesLongTextField(source.entityType, source.fields, searchConfig),
  )
  const { tokens, hashes } = tokenizeQueryForField(trimmed, searchConfig, {
    isLongText,
    maxTerms: resolveSearchMaxQueryTerms(searchConfig),
  })
  if (!tokens.length) return { matched: false, reason: 'no-tokens' }

  const orgIds = resolveOrganizationIds(scope)

  const ids = await withSearchTokenStorageModeRetry(db as Kysely<any>, async (mode) => {
    if (mode !== 'compact_v2') {
      const branches: RawBuilder<unknown>[] = normalizedSources.map((source) => {
        const predicates: RawBuilder<boolean>[] = [
          sql<boolean>`st.entity_type = ${source.entityType}`,
          sql<boolean>`st.token_hash = any(${sql.val(hashes)}::text[])`,
        ]

        const hasLegacyAggregateField = source.fields.includes(AGGREGATE_SEARCH_FIELD)
        if (!hasLegacyAggregateField) {
          if (source.fields.length === 1) {
            predicates.push(sql<boolean>`st.field = ${source.fields[0]}`)
          } else if (source.fields.length > 1) {
            predicates.push(sql<boolean>`st.field = any(${sql.val(source.fields)}::text[])`)
          }
        }

        if (scope?.tenantId !== undefined) {
          predicates.push(
            scope.tenantId === null
              ? sql<boolean>`st.tenant_id is null`
              : sql<boolean>`st.tenant_id = ${scope.tenantId}`,
          )
        }

        appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), scope, orgIds)

        if (!source.mapToEntityIds) {
          return sql`select st.entity_id::text as resolved_entity_id, st.token_hash from search_tokens st where ${sql.join(predicates, sql` and `)}`
        }

        const table = assertValidSqlIdentifier(source.mapToEntityIds.table, 'table')
        const sourceColumn = assertValidSqlIdentifier(source.mapToEntityIds.sourceColumn ?? 'id', 'sourceColumn')
        const targetColumn = assertValidSqlIdentifier(source.mapToEntityIds.targetColumn, 'targetColumn')
        const tenantColumn = assertValidSqlIdentifier(source.mapToEntityIds.tenantColumn ?? 'tenant_id', 'tenantColumn')
        const organizationColumn = assertValidSqlIdentifier(
          source.mapToEntityIds.organizationColumn ?? 'organization_id',
          'organizationColumn',
        )

        if (scope?.tenantId !== undefined) {
          predicates.push(
            scope.tenantId === null
              ? sql<boolean>`${sql.ref(`m.${tenantColumn}`)} is null`
              : sql<boolean>`${sql.ref(`m.${tenantColumn}`)} = ${scope.tenantId}`,
          )
        } else {
          predicates.push(sql<boolean>`${sql.ref(`m.${tenantColumn}`)} is not distinct from st.tenant_id`)
        }

        appendOrganizationPredicates(predicates, sql.ref(`m.${organizationColumn}`), scope, orgIds)
        if (organizationColumn) {
          predicates.push(sql<boolean>`${sql.ref(`m.${organizationColumn}`)} is not distinct from st.organization_id`)
        }

        return sql`select ${sql.ref(`m.${targetColumn}`)}::text as resolved_entity_id, st.token_hash from search_tokens st inner join ${sql.table(table)} as m on ${sql.ref(`m.${sourceColumn}`)}::text = st.entity_id where ${sql.join(predicates, sql` and `)}`
      })

      const unionSql = sql.join(branches, sql` union all `)
      const outerSql = hashes.length === 1
        ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${unionSql}) as combined`
        : sql<{ entity_id: unknown }>`select combined.resolved_entity_id as entity_id from (${unionSql}) as combined group by combined.resolved_entity_id having count(distinct combined.token_hash) >= ${hashes.length}`

      const result = await outerSql.execute(db as Kysely<any>)
      return result.rows
        .map((row) => (typeof row.entity_id === 'string' ? row.entity_id : null))
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    }

    const entityTypeIds = await lookupSearchTokenEntityTypeIds(
      db as Kysely<any>,
      normalizedSources.map((source) => source.entityType),
    )
    const allRequestedFields = new Set<string>()
    for (const source of normalizedSources) {
      if (source.fields.includes(AGGREGATE_SEARCH_FIELD)) continue
      for (const field of source.fields) allRequestedFields.add(field)
    }
    const fieldIdsByName = allRequestedFields.size > 0
      ? await lookupSearchTokenFieldIds(db as Kysely<any>, allRequestedFields)
      : new Map<string, number>()

    const activeSources: Array<{
      source: (typeof normalizedSources)[number]
      entityTypeId: number
      fieldIds: number[] | null
    }> = []
    for (const source of normalizedSources) {
      const entityTypeId = entityTypeIds.get(source.entityType)
      if (entityTypeId === undefined) continue
      if (!source.fields.length || source.fields.includes(AGGREGATE_SEARCH_FIELD)) {
        activeSources.push({ source, entityTypeId, fieldIds: null })
        continue
      }
      const fieldIds = Array.from(new Set(
        source.fields
          .map((field) => fieldIdsByName.get(field))
          .filter((id): id is number => id !== undefined),
      ))
      if (!fieldIds.length) continue
      activeSources.push({ source, entityTypeId, fieldIds })
    }
    if (!activeSources.length) return []

    if (scope?.tenantId === undefined) {
      const pageSize = resolveSearchMaxCrossTenantScopes(searchConfig)
      const activeEntityTypeIds = Array.from(new Set(activeSources.map((entry) => entry.entityTypeId)))
      const entityTypePredicate = sql<boolean>`entity_type = any(${sql.val(activeEntityTypeIds)}::smallint[])`
      const matchedIds = new Set<string>()

      const preparedSources = activeSources.map(({ source, entityTypeId, fieldIds }) => {
        const basePredicates: RawBuilder<boolean>[] = [sql<boolean>`st.entity_type = ${entityTypeId}`]
        if (fieldIds) {
          basePredicates.push(
            fieldIds.length === 1
              ? sql<boolean>`st.field = ${fieldIds[0]}`
              : sql<boolean>`st.field = any(${sql.val(fieldIds)}::int[])`,
          )
        }
        appendOrganizationPredicates(basePredicates, sql.ref('st.organization_id'), scope, orgIds)

        const mapped = source.mapToEntityIds
          ? {
              table: assertValidSqlIdentifier(source.mapToEntityIds.table, 'table'),
              sourceColumn: assertValidSqlIdentifier(source.mapToEntityIds.sourceColumn ?? 'id', 'sourceColumn'),
              targetColumn: assertValidSqlIdentifier(source.mapToEntityIds.targetColumn, 'targetColumn'),
              tenantColumn: assertValidSqlIdentifier(source.mapToEntityIds.tenantColumn ?? 'tenant_id', 'tenantColumn'),
              organizationColumn: assertValidSqlIdentifier(
                source.mapToEntityIds.organizationColumn ?? 'organization_id',
                'organizationColumn',
              ),
            }
          : null

        return { basePredicates, mapped }
      })

      let cursor: string | null = null
      while (true) {
        const pageTenants = await fetchNextCrossTenantPage({
          db: db as Kysely<any>,
          entityTypePredicate,
          scope,
          orgIds,
          cursor,
          pageSize,
        })
        if (!pageTenants.length) break

        const { vTenantIds, vTokenHashes, vWordSlots } = await buildCrossTenantUnnestVectors(
          pageTenants,
          tokens,
          keyDeps,
        )

        if (vTenantIds.length > 0) {
          const pageBranches: RawBuilder<unknown>[] = preparedSources.map(({ basePredicates, mapped }) => {
            const predicates = [...basePredicates]
            if (!mapped) {
              return sql`
                select st.tenant_id, st.entity_id::text as resolved_entity_id, v.word_slot
                from search_tokens st
                inner join unnest(
                  ${sql.val(vTenantIds)}::uuid[],
                  ${sql.val(vTokenHashes)}::bigint[],
                  ${sql.val(vWordSlots)}::integer[]
                ) as v(tenant_id, token_hash, word_slot)
                  on st.tenant_id = v.tenant_id and st.token_hash = v.token_hash
                where ${sql.join(predicates, sql` and `)}
              `
            }
            predicates.push(sql<boolean>`${sql.ref(`m.${mapped.tenantColumn}`)} = st.tenant_id`)
            appendOrganizationPredicates(predicates, sql.ref(`m.${mapped.organizationColumn}`), scope, orgIds)
            if (mapped.organizationColumn) {
              predicates.push(sql<boolean>`${sql.ref(`m.${mapped.organizationColumn}`)} is not distinct from st.organization_id`)
            }
            return sql`
              select st.tenant_id, ${sql.ref(`m.${mapped.targetColumn}`)}::text as resolved_entity_id, v.word_slot
              from search_tokens st
              inner join unnest(
                ${sql.val(vTenantIds)}::uuid[],
                ${sql.val(vTokenHashes)}::bigint[],
                ${sql.val(vWordSlots)}::integer[]
              ) as v(tenant_id, token_hash, word_slot)
                on st.tenant_id = v.tenant_id and st.token_hash = v.token_hash
              inner join ${sql.table(mapped.table)} as m on ${sql.ref(`m.${mapped.sourceColumn}`)} = st.entity_id
              where ${sql.join(predicates, sql` and `)}
            `
          })

          const pageUnionSql = sql.join(pageBranches, sql` union all `)
          const pageOuterSql = tokens.length === 1
            ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${pageUnionSql}) as combined`
            : sql<{ entity_id: unknown }>`
                select distinct combined.resolved_entity_id as entity_id
                from (${pageUnionSql}) as combined
                group by combined.tenant_id, combined.resolved_entity_id
                having count(distinct combined.word_slot) >= ${tokens.length}
              `
          const pageResult = await pageOuterSql.execute(db as Kysely<any>)
          for (const row of pageResult.rows) {
            if (typeof row.entity_id === 'string' && row.entity_id.length > 0) {
              matchedIds.add(row.entity_id)
            }
          }
        }

        if (pageTenants.length < pageSize) break
        const nextCursor = pageTenants[pageTenants.length - 1]
        if (nextCursor === cursor) break
        cursor = nextCursor
      }

      const hasNullTenant = await hasAuthorizedNullTenantTokens({
        db: db as Kysely<any>,
        entityTypePredicate,
        scope,
        orgIds,
      })
      if (hasNullTenant) {
        const nullReadKeys = await resolveSearchTokenReadKeys({ tenantId: null }, keyDeps)
        const nullTenantRead = hashSearchTokenCandidates(tokens, nullReadKeys)
        if (nullTenantRead.allHashes.length > 0) {
          const nullBranches: RawBuilder<unknown>[] = preparedSources.map(({ basePredicates, mapped }) => {
            const predicates: RawBuilder<boolean>[] = [
              sql<boolean>`st.tenant_id is null`,
              sql<boolean>`st.token_hash = any(${sql.val(nullTenantRead.allHashes)}::bigint[])`,
              ...basePredicates,
            ]
            const wordSlotExpr = tokens.length === 1
              ? sql<number>`0::integer`
              : buildCompactWordSlotCaseSql(sql.ref('st.token_hash'), nullTenantRead.hashesByWord)
            if (!mapped) {
              return sql`
                select st.entity_id::text as resolved_entity_id, (${wordSlotExpr})::integer as word_slot
                from search_tokens st
                where ${sql.join(predicates, sql` and `)}
              `
            }
            predicates.push(sql<boolean>`${sql.ref(`m.${mapped.tenantColumn}`)} is null`)
            appendOrganizationPredicates(predicates, sql.ref(`m.${mapped.organizationColumn}`), scope, orgIds)
            if (mapped.organizationColumn) {
              predicates.push(sql<boolean>`${sql.ref(`m.${mapped.organizationColumn}`)} is not distinct from st.organization_id`)
            }
            return sql`
              select ${sql.ref(`m.${mapped.targetColumn}`)}::text as resolved_entity_id, (${wordSlotExpr})::integer as word_slot
              from search_tokens st
              inner join ${sql.table(mapped.table)} as m on ${sql.ref(`m.${mapped.sourceColumn}`)} = st.entity_id
              where ${sql.join(predicates, sql` and `)}
            `
          })

          const nullUnionSql = sql.join(nullBranches, sql` union all `)
          const nullOuterSql = tokens.length === 1
            ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${nullUnionSql}) as combined`
            : sql<{ entity_id: unknown }>`
                select combined.resolved_entity_id as entity_id
                from (${nullUnionSql}) as combined
                group by combined.resolved_entity_id
                having count(distinct combined.word_slot) >= ${tokens.length}
              `
          const nullResult = await nullOuterSql.execute(db as Kysely<any>)
          for (const row of nullResult.rows) {
            if (typeof row.entity_id === 'string' && row.entity_id.length > 0) {
              matchedIds.add(row.entity_id)
            }
          }
        }
      }

      return Array.from(matchedIds)
    }

    const readKeys = await resolveSearchTokenReadKeys({ tenantId: scope.tenantId }, keyDeps)
    const { allHashes, hashesByWord } = hashSearchTokenCandidates(tokens, readKeys)
    if (!allHashes.length) return []

    const isMultiKey = readKeys.length > 1
    const branches: RawBuilder<unknown>[] = activeSources.map(({ source, entityTypeId, fieldIds }) => {
      const predicates: RawBuilder<boolean>[] = [
        scope.tenantId === null
          ? sql<boolean>`st.tenant_id is null`
          : sql<boolean>`st.tenant_id = ${scope.tenantId}`,
        sql<boolean>`st.token_hash = any(${sql.val(allHashes)}::bigint[])`,
        sql<boolean>`st.entity_type = ${entityTypeId}`,
      ]

      if (fieldIds) {
        predicates.push(
          fieldIds.length === 1
            ? sql<boolean>`st.field = ${fieldIds[0]}`
            : sql<boolean>`st.field = any(${sql.val(fieldIds)}::int[])`,
        )
      }

      appendOrganizationPredicates(predicates, sql.ref('st.organization_id'), scope, orgIds)

      if (!source.mapToEntityIds) {
        return sql`select st.entity_id::text as resolved_entity_id, st.token_hash from search_tokens st where ${sql.join(predicates, sql` and `)}`
      }

      const table = assertValidSqlIdentifier(source.mapToEntityIds.table, 'table')
      const sourceColumn = assertValidSqlIdentifier(source.mapToEntityIds.sourceColumn ?? 'id', 'sourceColumn')
      const targetColumn = assertValidSqlIdentifier(source.mapToEntityIds.targetColumn, 'targetColumn')
      const tenantColumn = assertValidSqlIdentifier(source.mapToEntityIds.tenantColumn ?? 'tenant_id', 'tenantColumn')
      const organizationColumn = assertValidSqlIdentifier(
        source.mapToEntityIds.organizationColumn ?? 'organization_id',
        'organizationColumn',
      )

      if (scope?.tenantId !== undefined) {
        predicates.push(
          scope.tenantId === null
            ? sql<boolean>`${sql.ref(`m.${tenantColumn}`)} is null`
            : sql<boolean>`${sql.ref(`m.${tenantColumn}`)} = ${scope.tenantId}`,
        )
      }

      appendOrganizationPredicates(predicates, sql.ref(`m.${organizationColumn}`), scope, orgIds)
      if (organizationColumn) {
        predicates.push(sql<boolean>`${sql.ref(`m.${organizationColumn}`)} is not distinct from st.organization_id`)
      }

      // Compact `search_tokens.entity_id` is `uuid` — join directly without `::text` cast.
      return sql`select ${sql.ref(`m.${targetColumn}`)}::text as resolved_entity_id, st.token_hash from search_tokens st inner join ${sql.table(table)} as m on ${sql.ref(`m.${sourceColumn}`)} = st.entity_id where ${sql.join(predicates, sql` and `)}`
    })

    const unionSql = sql.join(branches, sql` union all `)
    const outerSql = tokens.length === 1
      ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${unionSql}) as combined`
      : sql<{ entity_id: unknown }>`
          select combined.resolved_entity_id as entity_id
          from (${unionSql}) as combined
          group by combined.resolved_entity_id
          having ${buildCompactMultiWordHavingSql(sql.ref('combined.token_hash'), hashesByWord, isMultiKey)}
        `

    const result = await outerSql.execute(db as Kysely<any>)
    return result.rows
      .map((row) => (typeof row.entity_id === 'string' ? row.entity_id : null))
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  })

  return { matched: true, ids }
}

/**
 * Pre-resolved compact `search_tokens` read context passed into synchronous Kysely
 * subquery builders (`BasicQueryEngine`, `HybridQueryEngine`, `not-ilike`).
 */
export type CompactSearchTokenReadContext = {
  storageMode: SearchTokenStorageMode
  entityTypeIds: ReadonlyMap<string, number>
  fieldIds: ReadonlyMap<string, number>
  readKeys: readonly SearchTokenKeyMaterial[]
}

export async function prepareCompactSearchTokenReadContext<DB = SearchTokenDatabase>(params: {
  db: Kysely<DB>
  tenantId: string | null
  entityTypes: Iterable<string>
  fields: Iterable<string>
  keyDeps?: SearchTokenKeyDeps
}): Promise<CompactSearchTokenReadContext> {
  const storageMode = await detectSearchTokenStorageMode(params.db)
  if (storageMode !== 'compact_v2') {
    return {
      storageMode,
      entityTypeIds: new Map(),
      fieldIds: new Map(),
      readKeys: [],
    }
  }
  const fieldsToLookup: string[] = []
  for (const field of params.fields) {
    if (field && field !== AGGREGATE_SEARCH_FIELD) fieldsToLookup.push(field)
  }
  const [readKeys, entityTypeIds, fieldIds] = await Promise.all([
    resolveSearchTokenReadKeys({ tenantId: params.tenantId }, params.keyDeps),
    lookupSearchTokenEntityTypeIds(params.db, params.entityTypes),
    fieldsToLookup.length ? lookupSearchTokenFieldIds(params.db, fieldsToLookup) : Promise.resolve(new Map<string, number>()),
  ])
  return {
    storageMode,
    entityTypeIds,
    fieldIds,
    readKeys,
  }
}

export type SearchTokensOrganizationScope = { ids: string[]; includeNull: boolean }

export type SearchTokensSubqueryExpression = OperationNodeSource

export type BuildSearchTokensSubqueryResult =
  | { kind: 'never' }
  | { kind: 'subquery'; subquery: SearchTokensSubqueryExpression; recordIdIsUuid: boolean }

export type SearchTokensOrganizationScopeApplier<
  Q = SelectQueryBuilder<Record<string, Record<string, unknown>>, string, Record<string, unknown>>,
> = (query: Q, column: string, scope: SearchTokensOrganizationScope) => Q

export function buildSearchTokensSubquery<
  DB = Record<string, Record<string, unknown>>,
  TB extends keyof DB = keyof DB,
  Q = SelectQueryBuilder<Record<string, Record<string, unknown>>, string, Record<string, unknown>>,
>(params: {
  eb: ExpressionBuilder<DB, TB>
  alias: string
  entity: string
  field: string
  tokens?: readonly string[]
  legacyHashes: readonly string[]
  recordIdIsUuid?: boolean
  tenantId?: string | null
  organizationScope?: SearchTokensOrganizationScope | null
  applyOrganizationScope: SearchTokensOrganizationScopeApplier<Q>
  compactContext?: CompactSearchTokenReadContext | null
}): BuildSearchTokensSubqueryResult {
  const { eb, alias, entity, field, tenantId, organizationScope, applyOrganizationScope, compactContext } = params
  const dynamicEb = eb as unknown as ExpressionBuilder<Record<string, Record<string, unknown>>, string>
  const applyOrg = <S>(
    query: S,
    column: string,
    scope: SearchTokensOrganizationScope,
  ): S => applyOrganizationScope(query as unknown as Q, column, scope) as unknown as S

  if (compactContext?.storageMode === 'compact_v2') {
    const entityTypeId = compactContext.entityTypeIds.get(entity)
    if (entityTypeId === undefined) return { kind: 'never' }
    const isAggregateField = field === AGGREGATE_SEARCH_FIELD
    const fieldId = isAggregateField ? null : compactContext.fieldIds.get(field)
    if (!isAggregateField && fieldId === undefined) return { kind: 'never' }
    const normalizedTokens = params.tokens ?? []
    if (!normalizedTokens.length || !compactContext.readKeys.length) return { kind: 'never' }
    const { allHashes, hashesByWord } = hashSearchTokenCandidates(normalizedTokens, compactContext.readKeys)
    if (!allHashes.length) return { kind: 'never' }

    const recordIdIsUuid = params.recordIdIsUuid === true
    let sub = dynamicEb
      .selectFrom(`search_tokens as ${alias}`)
      .select(recordIdIsUuid ? `${alias}.entity_id` : sql<string>`${sql.ref(`${alias}.entity_id`)}::text`.as('entity_id'))
      .where(`${alias}.entity_type`, '=', entityTypeId)
      .where(sql<boolean>`${sql.ref(`${alias}.token_hash`)} = any(${sql.val(allHashes)}::bigint[])`)

    if (fieldId !== null) {
      sub = sub.where(`${alias}.field`, '=', fieldId)
    }

    if (tenantId !== undefined) {
      sub = tenantId === null
        ? sub.where(`${alias}.tenant_id`, 'is', null)
        : sub.where(`${alias}.tenant_id`, '=', tenantId)
    }
    if (organizationScope) {
      sub = applyOrg(sub, `${alias}.organization_id`, organizationScope)
    }

    if (hashesByWord.length === 1) {
      sub = sub.distinct()
    } else {
      sub = sub
        .groupBy(`${alias}.entity_id`)
        .having(
          buildCompactMultiWordHavingSql(
            sql.ref(`${alias}.token_hash`),
            hashesByWord,
            compactContext.readKeys.length > 1,
          ),
        )
    }

    return { kind: 'subquery', subquery: sub, recordIdIsUuid }
  }

  let sub = dynamicEb
    .selectFrom(`search_tokens as ${alias}`)
    .select(`${alias}.entity_id`)
    .where(`${alias}.entity_type`, '=', entity)
    .where(`${alias}.token_hash`, 'in', Array.from(params.legacyHashes))
    .groupBy(`${alias}.entity_id`)
    .having(sql<boolean>`count(distinct ${sql.ref(`${alias}.token_hash`)}) >= ${params.legacyHashes.length}`)
  if (field !== AGGREGATE_SEARCH_FIELD) {
    sub = sub.where(`${alias}.field`, '=', field)
  }
  if (tenantId !== undefined) {
    sub = tenantId === null
      ? sub.where(`${alias}.tenant_id`, 'is', null)
      : sub.where(`${alias}.tenant_id`, '=', tenantId)
  }
  if (organizationScope) {
    sub = applyOrg(sub, `${alias}.organization_id`, organizationScope)
  }
  return { kind: 'subquery', subquery: sub, recordIdIsUuid: false }
}

export function buildSearchTokensInPredicate<
  DB = Record<string, Record<string, unknown>>,
  TB extends keyof DB = keyof DB,
  Q = SelectQueryBuilder<Record<string, Record<string, unknown>>, string, Record<string, unknown>>,
>(params: {
  eb: ExpressionBuilder<DB, TB>
  alias: string
  entity: string
  field: string
  tokens?: readonly string[]
  legacyHashes: readonly string[]
  recordIdColumn: string
  recordIdIsUuid?: boolean
  tenantId?: string | null
  organizationScope?: SearchTokensOrganizationScope | null
  applyOrganizationScope: SearchTokensOrganizationScopeApplier<Q>
  compactContext?: CompactSearchTokenReadContext | null
}): RawBuilder<boolean> {
  const built = buildSearchTokensSubquery(params)
  if (built.kind === 'never') return sql<boolean>`false`
  return built.recordIdIsUuid
    ? sql<boolean>`${sql.ref(params.recordIdColumn)} in ${built.subquery}`
    : sql<boolean>`${sql.ref(params.recordIdColumn)}::text in ${built.subquery}`
}

/**
 * Legacy-shaped adapter for call sites that predate
 * {@link SearchTokenLookupResult}: `null` for a blank query, `[]` for every
 * other non-answer, otherwise the matched ids.
 */
export async function findEntityIdsBySearchTokensCompat<DB = SearchTokenDatabase>(
  input: FindEntityIdsBySearchTokensInput<DB>,
): Promise<string[] | null> {
  const result = await findEntityIdsBySearchTokens(input)
  if (result.matched) return result.ids
  return result.reason === 'empty-query' ? null : []
}
