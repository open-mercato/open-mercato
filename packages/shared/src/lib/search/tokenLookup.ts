import { type Kysely, sql, type RawBuilder } from 'kysely'
import { resolveSearchConfig, type SearchConfig } from './config'
import { isLongTextSearchField, resolveEntitySearchFieldPolicy } from './fieldPolicy'
import { tokenizeQueryForField } from './tokenize'
import type { SearchTokenKeyDeps } from './tokenKey'

const SQL_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i

export type SearchTokenDatabase = {
  search_tokens: {
    entity_id: string
    entity_type: string
    field: string
    token_hash: string
    tenant_id: string | null
    organization_id: string | null
  }
}

/**
 * Tenant/organization scoping for a `search_tokens` lookup.
 *
 * `undefined` and `null` are NOT interchangeable:
 * - `undefined` omits the predicate entirely (the caller owns visibility).
 * - `null` emits `IS NULL` matching only globally scoped rows.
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

export type FindEntityIdsBySearchTokensInput = {
  db: Kysely<SearchTokenDatabase>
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

export type FindEntityIdsBySearchTokensAcrossSourcesInput = {
  db: Kysely<SearchTokenDatabase>
  sources: readonly SearchTokenCrossSourceSpec[]
  query: string
  scope?: SearchTokenScope
  config?: SearchConfig
  keyDeps?: SearchTokenKeyDeps
}

function assertValidSqlIdentifier(identifier: string, label: string): string {
  if (!SQL_IDENTIFIER_RE.test(identifier)) {
    throw new Error(`[internal] Invalid SQL identifier for ${label}: ${identifier}`)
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

/**
 * Resolve the record ids whose indexed `search_tokens` cover every token in
 * `query`.
 *
 * This is the encryption-safe replacement for `ilike` filtering on columns an
 * encryption map covers: the stored column holds ciphertext, so
 * `ilike '%term%'` silently matches nothing, while the token index stores
 * hashes of the plaintext and keeps matching. See issue #2990.
 *
 * Matching requires ALL query words to be present on the record, each as a
 * whole indexed word or as a prefix of one. Short fields use strict full-word
 * tokenization (`tokenizeStrictQuery`), while queries targeting `longTextFields`
 * use non-prefix-pruning `tokenizeQuery` so multi-word queries like
 * `"anna annabelle"` match both words.
 */
export async function findEntityIdsBySearchTokens({
  db,
  entityType,
  query,
  fields,
  scope,
  config,
}: FindEntityIdsBySearchTokensInput): Promise<SearchTokenLookupResult> {
  const trimmed = query.trim()
  if (!trimmed) return { matched: false, reason: 'empty-query' }

  const searchConfig = config ?? resolveSearchConfig()
  if (!searchConfig.enabled) return { matched: false, reason: 'search-disabled' }

  if (isExplicitEmptyOrganizationScope(scope)) {
    return { matched: true, ids: [] }
  }

  const scopedFields = (fields ?? []).filter((field) => typeof field === 'string' && field.length > 0)
  const isLongText = includesLongTextField(entityType, scopedFields, searchConfig)
  const { hashes } = tokenizeQueryForField(trimmed, searchConfig, { isLongText })
  if (!hashes.length) return { matched: false, reason: 'no-tokens' }

  let builder = db
    .selectFrom('search_tokens')
    .select('entity_id')
    .where('entity_type', '=', entityType)
    .where('token_hash', 'in', hashes)

  if (scopedFields.length === 1) {
    builder = builder.where('field', '=', scopedFields[0])
  } else if (scopedFields.length > 1) {
    builder = builder.where('field', 'in', Array.from(scopedFields))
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
  } else if (scope?.organizationIds && scope.organizationIds.length > 0) {
    builder = builder.where('organization_id', 'in', Array.from(scope.organizationIds))
  }

  const rows = (await builder
    .groupBy('entity_id')
    .having(sql<boolean>`count(distinct token_hash) >= ${hashes.length}`)
    .execute()) as Array<{ entity_id?: unknown }>

  const ids = rows
    .map((row) => (typeof row.entity_id === 'string' ? row.entity_id : null))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  return { matched: true, ids }
}

/**
 * Resolve entity ids matching ALL query words across one or more token sources
 * in a single SQL `UNION ALL` query, joining mapped child/profile tables before
 * `GROUP BY resolved_entity_id HAVING ...` so cross-source multi-word phrases
 * (e.g. customer entity + person/company profile) match in one round trip.
 */
export async function findEntityIdsBySearchTokensAcrossSources({
  db,
  sources,
  query,
  scope,
  config,
  keyDeps,
}: FindEntityIdsBySearchTokensAcrossSourcesInput): Promise<SearchTokenLookupResult> {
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

  const isLongText = normalizedSources.some((source) =>
    includesLongTextField(source.entityType, source.fields, searchConfig),
  )
  const { hashes } = tokenizeQueryForField(trimmed, searchConfig, { isLongText })
  if (!hashes.length) return { matched: false, reason: 'no-tokens' }

  const orgIds = scope?.organizationId === undefined && scope?.organizationIds && scope.organizationIds.length > 0
    ? Array.from(scope.organizationIds)
    : null

  const branches: RawBuilder<unknown>[] = normalizedSources.map((source) => {
    const predicates: RawBuilder<boolean>[] = [
      sql<boolean>`st.entity_type = ${source.entityType}`,
      sql<boolean>`st.token_hash = any(${sql.val(hashes)}::text[])`,
    ]

    if (source.fields.length === 1) {
      predicates.push(sql<boolean>`st.field = ${source.fields[0]}`)
    } else if (source.fields.length > 1) {
      predicates.push(sql<boolean>`st.field = any(${sql.val(source.fields)}::text[])`)
    }

    if (scope?.tenantId !== undefined) {
      predicates.push(
        scope.tenantId === null
          ? sql<boolean>`st.tenant_id is null`
          : sql<boolean>`st.tenant_id = ${scope.tenantId}`,
      )
    }

    if (scope?.organizationId !== undefined) {
      predicates.push(
        scope.organizationId === null
          ? sql<boolean>`st.organization_id is null`
          : sql<boolean>`st.organization_id = ${scope.organizationId}`,
      )
    } else if (orgIds) {
      predicates.push(sql<boolean>`st.organization_id = any(${sql.val(orgIds)}::uuid[])`)
    }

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

    if (scope?.organizationId !== undefined) {
      predicates.push(
        scope.organizationId === null
          ? sql<boolean>`${sql.ref(`m.${organizationColumn}`)} is null`
          : sql<boolean>`${sql.ref(`m.${organizationColumn}`)} = ${scope.organizationId}`,
      )
    } else if (orgIds) {
      predicates.push(sql<boolean>`${sql.ref(`m.${organizationColumn}`)} = any(${sql.val(orgIds)}::uuid[])`)
    }

    return sql`select ${sql.ref(`m.${targetColumn}`)}::text as resolved_entity_id, st.token_hash from search_tokens st inner join ${sql.table(table)} as m on ${sql.ref(`m.${sourceColumn}`)}::text = st.entity_id where ${sql.join(predicates, sql` and `)}`
  })

  const unionSql = sql.join(branches, sql` union all `)
  const outerSql = hashes.length === 1
    ? sql<{ entity_id: unknown }>`select distinct combined.resolved_entity_id as entity_id from (${unionSql}) as combined`
    : sql<{ entity_id: unknown }>`select combined.resolved_entity_id as entity_id from (${unionSql}) as combined group by combined.resolved_entity_id having count(distinct combined.token_hash) >= ${hashes.length}`

  const result = await outerSql.execute(db)
  const ids = result.rows
    .map((row) => (typeof row.entity_id === 'string' ? row.entity_id : null))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

  return { matched: true, ids }
}

/**
 * Legacy-shaped adapter for call sites that predate
 * {@link SearchTokenLookupResult}: `null` for a blank query, `[]` for every
 * other non-answer, otherwise the matched ids.
 *
 * Prefer {@link findEntityIdsBySearchTokens} in new code — the discriminated
 * result distinguishes "the index says nothing matched" from "the index was
 * never consulted", and that distinction is exactly what a `null`/`[]` pair
 * loses.
 */
export async function findEntityIdsBySearchTokensCompat(
  input: FindEntityIdsBySearchTokensInput,
): Promise<string[] | null> {
  const result = await findEntityIdsBySearchTokens(input)
  if (result.matched) return result.ids
  return result.reason === 'empty-query' ? null : []
}
