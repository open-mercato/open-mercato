import type {
  ExpressionBuilder,
  Kysely,
  OperationNodeSource,
  RawBuilder,
  SelectQueryBuilder,
} from 'kysely'
import {
  resolveSearchConfig,
  resolveSearchMaxCrossTenantScopes,
  resolveSearchMaxQueryTerms,
  type SearchConfig,
} from './config'
import { isLongTextSearchField, resolveEntitySearchFieldPolicy } from './fieldPolicy'
import type { SearchTokenKeyDeps } from './tokenKey'
import {
  getActiveSearchTokenProvider,
  type BuildSearchTokensSubqueryResult,
  type LogicalCrossSourceSpec,
  type SearchTokenDbExecutor,
  type SearchTokenDynamicExpressionBuilder,
  type SearchTokenLookupResult,
  type SearchTokenLookupSkipReason,
  type SearchTokenOrganizationScope,
  type SearchTokenOrganizationScopeQueryBuilder,
  type SearchTokenReadContext,
  type SearchTokenScope,
  type SearchTokenSubqueryExpression,
} from './tokenProvider'
import { tokenizeQueryForField } from './tokenize'
import type { ScopedIdRead } from '../query/scoped-id-read-batch'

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

export type {
  BuildSearchTokensSubqueryResult,
  SearchTokenLookupResult,
  SearchTokenLookupSkipReason,
  SearchTokenScope,
}

export type FindEntityIdsBySearchTokensInput<DB = SearchTokenDatabase> = {
  db: Kysely<DB>
  entityType: string
  query: string
  fields?: readonly string[] | null
  scope?: SearchTokenScope
  config?: SearchConfig
  keyDeps?: SearchTokenKeyDeps
}

export type SearchTokenCrossSourceSpec = LogicalCrossSourceSpec

export type FindEntityIdsBySearchTokensAcrossSourcesInput<DB = SearchTokenDatabase> = {
  db: Kysely<DB>
  sources: readonly SearchTokenCrossSourceSpec[]
  query: string
  scope?: SearchTokenScope
  config?: SearchConfig
  keyDeps?: SearchTokenKeyDeps
  readScopedIds?: ScopedIdRead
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
 * Resolve the record ids whose indexed `search_tokens` cover every token in `query`.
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

  return getActiveSearchTokenProvider().findEntityIds(db as unknown as SearchTokenDbExecutor, {
    entityType,
    tokens,
    legacyHashes: hashes,
    fields: scopedFields,
    scope,
    maxCrossTenantScopes: resolveSearchMaxCrossTenantScopes(searchConfig),
    keyDeps,
  })
}

/**
 * Resolve entity ids matching ALL query words across one or more token sources
 * in a single SQL `UNION ALL` query, joining mapped child/profile tables before
 * `GROUP BY resolved_entity_id HAVING ...`.
 */
export async function findEntityIdsBySearchTokensAcrossSources<DB = SearchTokenDatabase>({
  db,
  sources,
  query,
  scope,
  config,
  keyDeps,
  readScopedIds,
}: FindEntityIdsBySearchTokensAcrossSourcesInput<DB>): Promise<SearchTokenLookupResult> {
  const trimmed = query.trim()
  if (!trimmed) return { matched: false, reason: 'empty-query' }

  const searchConfig = config ?? resolveSearchConfig()
  if (!searchConfig.enabled) return { matched: false, reason: 'search-disabled' }

  if (!sources.length) return { matched: true, ids: [] }

  if (isExplicitEmptyOrganizationScope(scope)) {
    return { matched: true, ids: [] }
  }

  const normalizedSources = sources.map((source) => ({
    entityType: source.entityType,
    fields: (source.fields ?? []).filter((field) => typeof field === 'string' && field.length > 0),
    mapToEntityIds: source.mapToEntityIds,
  }))

  const isLongText = normalizedSources.some((source) =>
    includesLongTextField(source.entityType, source.fields, searchConfig),
  )
  const { tokens, hashes } = tokenizeQueryForField(trimmed, searchConfig, {
    isLongText,
    maxTerms: resolveSearchMaxQueryTerms(searchConfig),
  })
  if (!tokens.length) return { matched: false, reason: 'no-tokens' }

  return getActiveSearchTokenProvider().findEntityIdsAcrossSources(db as unknown as SearchTokenDbExecutor, {
    sources: normalizedSources,
    tokens,
    legacyHashes: hashes,
    scope,
    maxCrossTenantScopes: resolveSearchMaxCrossTenantScopes(searchConfig),
    keyDeps,
    ...(readScopedIds ? { readScopedIds } : {}),
  })
}

/**
 * Pre-resolved compact `search_tokens` read context passed into synchronous Kysely
 * subquery builders (`BasicQueryEngine`, `HybridQueryEngine`, `not-ilike`).
 */
export type CompactSearchTokenReadContext = SearchTokenReadContext

export async function prepareCompactSearchTokenReadContext<DB = SearchTokenDatabase>(params: {
  db: Kysely<DB>
  tenantId: string | null
  entityTypes: Iterable<string>
  fields: Iterable<string>
  keyDeps?: SearchTokenKeyDeps
}): Promise<CompactSearchTokenReadContext> {
  return getActiveSearchTokenProvider().prepareReadContext(params.db as unknown as SearchTokenDbExecutor, {
    tenantId: params.tenantId,
    entityTypes: params.entityTypes,
    fields: params.fields,
    keyDeps: params.keyDeps,
  })
}

export type SearchTokensOrganizationScope = SearchTokenOrganizationScope

export type SearchTokensSubqueryExpression = OperationNodeSource & SearchTokenSubqueryExpression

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
  return getActiveSearchTokenProvider().buildPositiveSubquery(params.eb as ExpressionBuilder<any, any>, {
    alias: params.alias,
    entity: params.entity,
    field: params.field,
    tokens: params.tokens,
    legacyHashes: params.legacyHashes,
    recordIdIsUuid: params.recordIdIsUuid,
    tenantId: params.tenantId,
    organizationScope: params.organizationScope,
    applyOrganizationScope: params.applyOrganizationScope as (
      query: any,
      column: string,
      scope: SearchTokensOrganizationScope,
    ) => any,
    readContext: params.compactContext,
  })
}

export function supportsMultiFieldSearchTokenSubquery(): boolean {
  return typeof getActiveSearchTokenProvider().buildMultiFieldPositiveSubquery === 'function'
}

export function buildMultiFieldSearchTokensSubquery<
  DB = Record<string, Record<string, unknown>>,
  TB extends keyof DB = keyof DB,
  Q = SearchTokenOrganizationScopeQueryBuilder,
>(params: {
  eb: ExpressionBuilder<DB, TB>
  alias: string
  entity: string
  fields: readonly string[]
  tokens?: readonly string[]
  legacyHashes: readonly string[]
  recordIdIsUuid?: boolean
  tenantId?: string | null
  organizationScope?: SearchTokensOrganizationScope | null
  applyOrganizationScope: SearchTokensOrganizationScopeApplier<Q>
  compactContext?: CompactSearchTokenReadContext | null
}): BuildSearchTokensSubqueryResult | null {
  const provider = getActiveSearchTokenProvider()
  if (typeof provider.buildMultiFieldPositiveSubquery !== 'function') {
    return null
  }
  return provider.buildMultiFieldPositiveSubquery(
    params.eb as unknown as SearchTokenDynamicExpressionBuilder,
    {
      alias: params.alias,
      entity: params.entity,
      fields: params.fields,
      tokens: params.tokens,
      legacyHashes: params.legacyHashes,
      recordIdIsUuid: params.recordIdIsUuid,
      tenantId: params.tenantId,
      organizationScope: params.organizationScope,
      applyOrganizationScope: params.applyOrganizationScope as unknown as (
        query: SearchTokenOrganizationScopeQueryBuilder,
        column: string,
        scope: SearchTokensOrganizationScope,
      ) => SearchTokenOrganizationScopeQueryBuilder,
      readContext: params.compactContext,
    },
  )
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
  return getActiveSearchTokenProvider().buildPositivePredicate(params.eb as ExpressionBuilder<any, any>, {
    alias: params.alias,
    entity: params.entity,
    field: params.field,
    tokens: params.tokens,
    legacyHashes: params.legacyHashes,
    recordIdColumn: params.recordIdColumn,
    recordIdIsUuid: params.recordIdIsUuid,
    tenantId: params.tenantId,
    organizationScope: params.organizationScope,
    applyOrganizationScope: params.applyOrganizationScope as (
      query: any,
      column: string,
      scope: SearchTokensOrganizationScope,
    ) => any,
    readContext: params.compactContext,
  })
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
