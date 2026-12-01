import { createScopedApiHelpers } from '@open-mercato/shared/lib/api/scoped'
import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { QueryCustomFieldSource, QueryJoinEdge, QueryEngine } from '@open-mercato/shared/lib/query/types'
import {
  findEntityIdsBySearchTokens,
  type SearchTokenDatabase,
  type SearchTokenLookupResult,
} from '@open-mercato/shared/lib/search/tokenLookup'
import { createSearchTokenAvailability, type SearchTokenProbeDb } from '@open-mercato/shared/lib/search/availability'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { compileTreeToWhere, type AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { SortDir } from '@open-mercato/shared/lib/query/types'

const { withScopedPayload, parseScopedCommandInput } = createScopedApiHelpers({
  messages: {
    tenantRequired: { key: 'customers.errors.tenant_required', fallback: 'Tenant context is required' },
    organizationRequired: { key: 'customers.errors.organization_required', fallback: 'Organization context is required' },
  },
})

const NO_MATCH_ID = '00000000-0000-0000-0000-000000000000'
const CUSTOM_FIELD_SELECTOR = /(^|\.)cf[_:]/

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

  if (ctx.selectedOrganizationId) {
    defsQuery = defsQuery.where((eb: any) => eb.or([
      eb('organization_id', '=', ctx.selectedOrganizationId),
      eb('organization_id', 'is', null),
    ]))
  } else if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length > 0) {
    defsQuery = defsQuery.where((eb: any) => eb.or([
      eb('organization_id', 'in', ctx.organizationIds),
      eb('organization_id', 'is', null),
    ]))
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
        'search_text',
        ...source.fields,
        ...(customFieldKeys ? Array.from(customFieldKeys) : []),
      ])),
    }
  })
}

async function findSearchTokenEntityIds({
  ctx,
  entityType,
  fields,
  query,
}: SearchTokenMatchInput): Promise<SearchTokenLookupResult> {
  const em = ctx.container.resolve('em') as EntityManager
  return findEntityIdsBySearchTokens({
    db: em.getKysely<SearchTokenDatabase>(),
    entityType,
    query,
    fields,
    scope: {
      tenantId: ctx.auth?.tenantId !== undefined ? ctx.auth?.tenantId ?? null : undefined,
      organizationId: ctx.selectedOrganizationId ?? undefined,
      organizationIds: ctx.organizationIds,
    },
  })
}

async function mapScopedEntityIds({
  ctx,
  ids,
  config,
}: {
  ctx: CrudCtx
  ids: string[]
  config: NonNullable<SearchTokenSource['mapToEntityIds']>
}): Promise<string[]> {
  if (!ids.length) return []

  const em = ctx.container.resolve('em') as EntityManager
  const db = em.getKysely<any>() as any
  const sourceColumn = config.sourceColumn ?? 'id'
  const tenantColumn = config.tenantColumn ?? 'tenant_id'
  const organizationColumn = config.organizationColumn ?? 'organization_id'

  let mapQuery = db
    .selectFrom(config.table)
    .select(config.targetColumn)
    .where(sourceColumn, 'in', ids)

  if (ctx.auth?.tenantId !== undefined) {
    mapQuery = mapQuery.where(sql<boolean>`${sql.ref(tenantColumn)} is not distinct from ${ctx.auth?.tenantId ?? null}`)
  }
  if (ctx.selectedOrganizationId) {
    mapQuery = mapQuery.where(organizationColumn, '=', ctx.selectedOrganizationId)
  } else if (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length > 0) {
    mapQuery = mapQuery.where(organizationColumn, 'in', ctx.organizationIds)
  }

  const rows = await mapQuery.execute() as Array<Record<string, unknown>>
  return rows
    .map((row) => {
      const value = row[config.targetColumn]
      return typeof value === 'string' ? value : null
    })
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
}

async function lookupSearchTokensAcrossSources({
  ctx,
  sources,
  query,
}: SearchTokenSourcesInput): Promise<SearchTokenLookupResult> {
  const trimmed = query.trim()
  if (!trimmed) return { matched: false, reason: 'empty-query' }

  const enrichedSources = await enrichSearchSourcesWithCustomFieldTokens(ctx, sources)
  const perSource = await Promise.all(
    enrichedSources.map(async (source): Promise<SearchTokenLookupResult> => {
      const lookup = await findSearchTokenEntityIds({
        ctx,
        entityType: source.entityType,
        fields: source.fields,
        query: trimmed,
      })
      if (!lookup.matched || !source.mapToEntityIds) return lookup
      return { matched: true, ids: await mapScopedEntityIds({ ctx, ids: lookup.ids, config: source.mapToEntityIds }) }
    }),
  )

  const matchedIds = new Set<string>()
  for (const lookup of perSource) {
    if (!lookup.matched) return lookup
    lookup.ids.forEach((id) => matchedIds.add(id))
  }

  return { matched: true, ids: Array.from(matchedIds) }
}

export async function findMatchingEntityIdsBySearchTokensAcrossSources(
  input: SearchTokenSourcesInput,
): Promise<string[] | null> {
  const lookup = await lookupSearchTokensAcrossSources(input)
  if (lookup.matched) return lookup.ids
  return lookup.reason === 'empty-query' ? null : []
}

function listCoversMoreThanSelectedOrganization({ selectedOrganizationId, organizationIds }: CrudCtx): boolean {
  if (!selectedOrganizationId || !organizationIds) return false
  return organizationIds.some((organizationId) => organizationId !== selectedOrganizationId)
}

async function hasSearchTokensInListScope(ctx: CrudCtx, entityType: string): Promise<boolean> {
  const organizationIds = ctx.organizationIds
    ?? (ctx.selectedOrganizationId ? [ctx.selectedOrganizationId] : null)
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

function referencesCustomFields(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(referencesCustomFields)
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(
    ([key, nested]) => CUSTOM_FIELD_SELECTOR.test(key) || referencesCustomFields(nested),
  )
}

function listRequestUsesCustomFields(
  listQuery: Record<string, unknown>,
  advancedFilterTree: AdvancedFilterTree | null,
): boolean {
  const sortField = listQuery.sortField ?? listQuery.sort
  if (typeof sortField === 'string' && CUSTOM_FIELD_SELECTOR.test(sortField.trim())) return true
  if (referencesCustomFields(listQuery)) return true
  return advancedFilterTree !== null && referencesCustomFields(compileTreeToWhere(advancedFilterTree))
}

/**
 * Entity ids a list search can be restricted to. `null` means the caller must
 * run its text filter. An empty array means that filter could not find anything
 * either: it would resolve through the same tokens, across the organizations the
 * list covers. Requests that involve custom fields never get that answer, because
 * the query engine may then hand them to an engine that runs the filter as ILIKE.
 */
export async function resolveListSearchEntityIds({
  ctx,
  listEntityType,
  listQuery,
  advancedFilterTree,
  sources,
  query,
}: SearchTokenSourcesInput & {
  listEntityType: string
  listQuery: Record<string, unknown>
  advancedFilterTree: AdvancedFilterTree | null
}): Promise<string[] | null> {
  const selected = await lookupSearchTokensAcrossSources({ ctx, sources, query })
  if (!selected.matched) return null
  if (selected.ids.length > 0) return selected.ids
  if (resolveSearchConfig().useIlikeForNonEncryptedFields) return null
  if (listRequestUsesCustomFields(listQuery, advancedFilterTree)) return null
  if (listCoversMoreThanSelectedOrganization(ctx)) {
    const listWide = await lookupSearchTokensAcrossSources({
      ctx: { ...ctx, selectedOrganizationId: null },
      sources: sources.map(({ entityType, fields }) => ({ entityType, fields })),
      query,
    })
    if (!listWide.matched || listWide.ids.length > 0) return null
  }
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

export async function findMatchingEntityIdsWithQueryEngine({
  ctx,
  entityId,
  filters,
  customFieldSources,
  joins,
}: {
  ctx: CrudCtx
  entityId: EntityId
  filters: Record<string, unknown>
  customFieldSources?: QueryCustomFieldSource[]
  joins?: QueryJoinEdge[]
}): Promise<string[]> {
  const qe = ctx.container.resolve('queryEngine') as QueryEngine
  const ids = new Set<string>()
  const pageSize = 100
  const maxPages = 1000
  let page = 1

  // Short-page termination: `total` is a display value, not a loop bound. The previous
  // `while (ids.size < total)` could spin forever — `ids` is a Set, so duplicate ids across
  // pages keep its size permanently below an inflated `total`. Fail closed at the page
  // ceiling: a partial id set fed into advanced filtering would silently drop matches.
  for (;;) {
    const result = await qe.query(entityId, {
      fields: ['id'],
      filters,
      page: { page, pageSize },
      sort: [{ field: 'id', dir: SortDir.Asc }],
      tenantId: ctx.auth?.tenantId ?? undefined,
      organizationId: ctx.selectedOrganizationId ?? undefined,
      organizationIds: ctx.organizationIds ?? undefined,
      customFieldSources,
      joins,
    })

    const items = result.items ?? []
    for (const item of items) {
      const id = item && typeof item === 'object' ? (item as Record<string, unknown>).id : null
      if (typeof id === 'string' && id.length > 0) {
        ids.add(id)
      }
    }
    if (items.length < pageSize) break
    if (page >= maxPages) {
      throw new Error(`[internal] advanced-filter id resolution exceeded ${maxPages} pages; refusing to return a partial id set`)
    }
    page += 1
  }

  return Array.from(ids)
}

export { withScopedPayload, parseScopedCommandInput }
