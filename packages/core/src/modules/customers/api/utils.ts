import { createScopedApiHelpers } from '@open-mercato/shared/lib/api/scoped'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveSearchTokenKeyDepsFromContainer } from '@open-mercato/shared/lib/search/tokenKey'
import {
  findEntityIdsBySearchTokensAcrossSources,
  type SearchTokenDatabase,
  type SearchTokenLookupResult,
} from '@open-mercato/shared/lib/search/tokenLookup'
import { createSearchTokenAvailability, type SearchTokenProbeDb } from '@open-mercato/shared/lib/search/availability'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import type { AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ScopedIdRead } from '@open-mercato/shared/lib/query/scoped-id-read-batch'

const { withScopedPayload, parseScopedCommandInput } = createScopedApiHelpers({
  messages: {
    tenantRequired: { key: 'customers.errors.tenant_required', fallback: 'Tenant context is required' },
    organizationRequired: { key: 'customers.errors.organization_required', fallback: 'Organization context is required' },
  },
})

const NO_MATCH_ID = '00000000-0000-0000-0000-000000000000'

const logger = createLogger('customers')

type SearchTokenMatchInput = {
  ctx: CrudCtx
  entityType: string
  fields: string[]
  query: string
}

type SearchTokenSource = {
  entityType: string
  fields: string[]
  mapToEntityIds?: {
    table: string
    sourceColumn?: string
    targetColumn: string
    tenantColumn?: string
    organizationColumn?: string
  }
}

type SearchTokenSourcesInput = {
  ctx: CrudCtx
  sources: SearchTokenSource[]
  query: string
  readScopedIds?: ScopedIdRead
}

function resolveSearchOrganizationIds(ctx: CrudCtx): string[] | null {
  if (Array.isArray(ctx.organizationIds)) {
    return Array.from(new Set(ctx.organizationIds.filter((id) => typeof id === 'string' && id.length > 0)))
  }
  return ctx.selectedOrganizationId ? [ctx.selectedOrganizationId] : null
}

async function enrichSearchSourcesWithCustomFieldTokens(
  ctx: CrudCtx,
  sources: SearchTokenSource[],
): Promise<SearchTokenSource[]> {
  const entityTypes = Array.from(
    new Set(
      sources
        .map((source) => source.entityType)
        .filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  )
  if (!entityTypes.length) return sources

  const em = ctx.container.resolve('em') as EntityManager
  const db = em.getKysely<any>() as any
  let defsQuery = db
    .selectFrom('custom_field_defs')
    .select(['entity_id', 'key', 'kind'])
    .where('entity_id', 'in', entityTypes)
    .where('is_active', '=', true)

  const tenantScope = ctx.auth?.tenantId ?? null
  defsQuery = defsQuery.where((eb: any) => eb.or([
    eb('tenant_id', '=', tenantScope),
    eb('tenant_id', 'is', null),
  ]))

  const organizationIds = resolveSearchOrganizationIds(ctx)
  if (organizationIds && organizationIds.length > 0) {
    defsQuery = defsQuery.where((eb: any) => eb.or([
      eb('organization_id', 'in', organizationIds),
      eb('organization_id', 'is', null),
    ]))
  } else if (organizationIds) {
    defsQuery = defsQuery.where('organization_id', 'is', null)
  }

  const customFieldKeysByEntity = new Map<string, Set<string>>()
  const rows = await defsQuery.execute()
  for (const row of rows as Array<{ entity_id?: unknown; key?: unknown; kind?: unknown }>) {
    if (row.kind === 'attachment') continue
    const entityType = typeof row.entity_id === 'string' ? row.entity_id : null
    const key = typeof row.key === 'string' ? row.key.trim() : ''
    if (!entityType || !key) continue
    const bucket = customFieldKeysByEntity.get(entityType) ?? new Set<string>()
    bucket.add(`cf:${key}`)
    customFieldKeysByEntity.set(entityType, bucket)
  }

  return sources.map((source) => {
    const customFieldKeys = customFieldKeysByEntity.get(source.entityType)
    return {
      ...source,
      fields: Array.from(new Set([
        ...source.fields,
        ...(customFieldKeys ? Array.from(customFieldKeys) : []),
      ])),
    }
  })
}

async function lookupSearchTokensAcrossSources({
  ctx,
  sources,
  query,
  readScopedIds,
}: SearchTokenSourcesInput, sourceCache?: Map<string, Promise<SearchTokenSource[]>>): Promise<SearchTokenLookupResult> {
  const trimmed = query.trim()
  if (!trimmed) return { matched: false, reason: 'empty-query' }

  const organizationIds = resolveSearchOrganizationIds(ctx)
  if (organizationIds && organizationIds.length === 0) return { matched: true, ids: [] }

  const sourceKey = sourceCache ? JSON.stringify([ctx.auth?.tenantId, organizationIds, sources]) : undefined
  let enriched = sourceKey ? sourceCache?.get(sourceKey) : undefined
  if (!enriched) {
    enriched = enrichSearchSourcesWithCustomFieldTokens(ctx, sources)
    if (sourceKey) sourceCache?.set(sourceKey, enriched)
  }
  const enrichedSources = await enriched
  const em = ctx.container.resolve('em') as EntityManager
  return findEntityIdsBySearchTokensAcrossSources({
    db: em.getKysely<SearchTokenDatabase>(),
    sources: enrichedSources,
    query: trimmed,
    scope: {
      tenantId: ctx.auth?.tenantId !== undefined ? ctx.auth?.tenantId ?? null : undefined,
      organizationIds: organizationIds ?? undefined,
    },
    keyDeps: resolveSearchTokenKeyDepsFromContainer(ctx.container),
    ...(readScopedIds ? { readScopedIds } : {}),
  })
}

async function findMatchingSearchTokenIds(
  input: SearchTokenSourcesInput,
  sourceCache?: Map<string, Promise<SearchTokenSource[]>>,
): Promise<string[] | null> {
  const lookup = await lookupSearchTokensAcrossSources(input, sourceCache)
  if (lookup.matched) return lookup.ids
  return lookup.reason === 'empty-query' ? null : []
}

export function findMatchingEntityIdsBySearchTokensAcrossSources(input: SearchTokenSourcesInput): Promise<string[] | null> {
  return findMatchingSearchTokenIds(input)
}

export function createRequestSearchTokenLookup(): typeof findMatchingEntityIdsBySearchTokensAcrossSources {
  const sourceCache = new Map<string, Promise<SearchTokenSource[]>>()
  return (input) => findMatchingSearchTokenIds(input, sourceCache)
}

async function hasSearchTokensInListScope(ctx: CrudCtx, entityType: string): Promise<boolean> {
  const organizationIds = resolveSearchOrganizationIds(ctx)
  if (organizationIds && organizationIds.length === 0) return false
  const em = ctx.container.resolve('em') as EntityManager
  const availability = createSearchTokenAvailability({
    getDb: () => em.getKysely<SearchTokenDatabase>() as unknown as SearchTokenProbeDb,
    getConfig: resolveSearchConfig,
    applyOrganizationScope: (probe, column, scope) => probe.where(column, 'in', scope.ids),
    logDebug: (event, payload) => {
      if (event !== 'search:has-tokens-error') return
      logger.warn('Search token probe failed; keeping the list text filter', {
        entityType: payload.entity,
        reason: payload.error,
      })
      getTelemetryRuntime()?.reportError(new Error('[internal] Search token probe failed'), {
        module: 'customers',
        code: 'customers.search_token_probe_failed',
        attributes: { entityType: payload.entity },
      })
    },
  })
  return availability.hasTokens(
    entityType,
    ctx.auth?.tenantId ?? null,
    organizationIds ? { ids: organizationIds, includeNull: false } : null,
  )
}

/**
 * Entity ids a list search can be restricted to. `null` means the caller must
 * run its text filter (blank/unindexable query, search disabled, or no indexed
 * tokens in the list scope). An empty array means the token lookup answered
 * with zero matches across the organizations the list covers, so falling back
 * to per-column `$ilike` is skipped (token-only list search semantics).
 */
export async function resolveListSearchEntityIds({
  ctx,
  listEntityType,
  sources,
  query,
}: SearchTokenSourcesInput & {
  listEntityType: string
  listQuery?: Record<string, unknown>
  advancedFilterTree?: AdvancedFilterTree | null
}): Promise<string[] | null> {
  const selected = await lookupSearchTokensAcrossSources({ ctx, sources, query })
  if (!selected.matched) return null
  if (selected.ids.length > 0) return selected.ids
  return (await hasSearchTokensInListScope(ctx, listEntityType)) ? [] : null
}

export async function findMatchingEntityIdsBySearchTokens({
  ctx,
  entityType,
  fields,
  query,
}: SearchTokenMatchInput): Promise<string[] | null> {
  return findMatchingEntityIdsBySearchTokensAcrossSources({
    ctx,
    query,
    sources: [{ entityType, fields }],
  })
}

export function applyEntityIdRestriction(
  filters: Record<string, unknown>,
  ids: string[] | null,
): void {
  if (ids === null) return
  const currentIdFilter =
    filters.id && typeof filters.id === 'object' && !Array.isArray(filters.id)
      ? (filters.id as { $eq?: unknown; $in?: unknown })
      : null
  const currentEq = typeof currentIdFilter?.$eq === 'string' ? currentIdFilter.$eq : null

  if (currentEq) {
    filters.id = ids.includes(currentEq) ? { $eq: currentEq } : { $eq: NO_MATCH_ID }
    return
  }

  filters.id = ids.length > 0 ? { $in: ids } : { $eq: NO_MATCH_ID }
}

export function applyEntityIdExclusion(
  filters: Record<string, unknown>,
  ids: string[],
): void {
  const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)))
  if (!uniqueIds.length) return

  const currentIdFilter =
    filters.id && typeof filters.id === 'object' && !Array.isArray(filters.id)
      ? (filters.id as { $eq?: unknown; $in?: unknown; $nin?: unknown })
      : null
  const currentEq = typeof currentIdFilter?.$eq === 'string' ? currentIdFilter.$eq : null
  const currentIn = Array.isArray(currentIdFilter?.$in)
    ? currentIdFilter.$in.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : null
  const currentNotIn = Array.isArray(currentIdFilter?.$nin)
    ? currentIdFilter.$nin.filter((value): value is string => typeof value === 'string' && value.length > 0)
    : []

  if (currentEq) {
    filters.id = uniqueIds.includes(currentEq) ? { $eq: NO_MATCH_ID } : { $eq: currentEq }
    return
  }

  if (currentIn) {
    const nextIds = currentIn.filter((id) => !uniqueIds.includes(id))
    filters.id = nextIds.length > 0 ? { $in: nextIds } : { $eq: NO_MATCH_ID }
    return
  }

  filters.id = {
    ...(currentIdFilter ?? {}),
    $nin: Array.from(new Set([...currentNotIn, ...uniqueIds])),
  }
}

export { withScopedPayload, parseScopedCommandInput }
