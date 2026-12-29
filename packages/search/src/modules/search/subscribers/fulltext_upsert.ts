import { loadEntityRecordScope } from '@open-mercato/shared/lib/db/recordScope'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { Queue } from '@open-mercato/queue'
import type { FulltextIndexJobPayload } from '../../../queue/fulltext-indexing'
import type { SearchIndexer } from '../../../indexer/search-indexer'
import type { SearchService } from '../../../service'
import type { SearchModuleConfig } from '../../../types'
import { isEntityIndexStrategyAllowed } from '../../../lib/entity-strategy-policy'
import { searchDebug, searchDebugWarn, searchError } from '../../../lib/debug'

export const metadata = { event: 'search.index_record', persistent: false }

type Payload = {
  entityId?: string
  recordId?: string
  organizationId?: string | null
  tenantId?: string | null
}

type HandlerContext = { resolve: <T = unknown>(name: string) => T }

function resolveOptional<T>(ctx: HandlerContext, name: string): T | null {
  const registry = ctx as HandlerContext & { hasRegistration?: (registrationName: string) => boolean }
  if (typeof registry.hasRegistration === 'function') {
    return registry.hasRegistration(name) ? (ctx.resolve<T>(name) ?? null) : null
  }
  try {
    return ctx.resolve<T>(name) ?? null
  } catch (error) {
    searchDebug('search.fulltext', `Optional DI service "${name}" unavailable`, {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

function hasFulltextStrategy(ctx: HandlerContext): boolean {
  const strategies = resolveOptional<Array<{ id?: string }>>(ctx, 'searchStrategies')
  if (Array.isArray(strategies)) {
    return strategies.some((strategy) => strategy?.id === 'fulltext')
  }

  const searchService = resolveOptional<Pick<SearchService, 'getStrategy' | 'getStrategies'>>(ctx, 'searchService')
  if (searchService) {
    if (typeof searchService.getStrategy === 'function') {
      return Boolean(searchService.getStrategy('fulltext'))
    }
    if (typeof searchService.getStrategies === 'function') {
      return searchService.getStrategies().some((strategy) => strategy?.id === 'fulltext')
    }
  }

  return false
}

function isEntityFulltextEnabled(ctx: HandlerContext, entityType: string): boolean {
  const searchIndexer = resolveOptional<
    Pick<SearchIndexer, 'getEntityConfig'> & {
      isEntityStrategyAllowed?: (entityId: EntityId, strategyId: 'fulltext') => boolean
    }
  >(ctx, 'searchIndexer')

  if (searchIndexer && typeof searchIndexer.getEntityConfig === 'function') {
    const config = searchIndexer.getEntityConfig(entityType as EntityId)
    if (!config || config.enabled === false) {
      return false
    }
    if (Array.isArray(config.strategies) && !config.strategies.includes('fulltext')) {
      return false
    }
    if (typeof searchIndexer.isEntityStrategyAllowed === 'function') {
      return searchIndexer.isEntityStrategyAllowed(entityType as EntityId, 'fulltext')
    }
  }

  const moduleConfigs = resolveOptional<SearchModuleConfig[]>(ctx, 'searchModuleConfigs')
  if (Array.isArray(moduleConfigs)) {
    return isEntityIndexStrategyAllowed(entityType, 'fulltext', moduleConfigs)
  }

  return isEntityIndexStrategyAllowed(entityType, 'fulltext')
}

export default async function handle(payload: Payload, ctx: HandlerContext) {
  const entityType = String(payload?.entityId ?? '')
  const recordId = String(payload?.recordId ?? '')

  if (!entityType || !recordId) {
    return
  }

  if (!hasFulltextStrategy(ctx)) {
    return
  }

  if (!isEntityFulltextEnabled(ctx, entityType)) {
    return
  }

  let organizationId = payload?.organizationId ?? null
  let tenantId = payload?.tenantId ?? null

  type ScopeEm = Parameters<typeof loadEntityRecordScope>[0] & {
    fork?: () => Parameters<typeof loadEntityRecordScope>[0]
  }
  const em = resolveOptional<ScopeEm>(ctx, 'em')

  // Resolve missing scope from DB if needed (same pattern as vector_upsert.ts)
  if ((organizationId == null || tenantId == null) && em) {
    try {
      const lookupEm = typeof em.fork === 'function' ? em.fork() : em
      const scope = await loadEntityRecordScope(lookupEm, entityType, recordId)
      if (organizationId == null) organizationId = scope?.organizationId ?? organizationId
      if (tenantId == null) tenantId = scope?.tenantId ?? tenantId
    } catch (error) {
      searchDebug('search.fulltext', 'Failed to resolve missing record scope from DB', {
        entityType,
        recordId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (!tenantId) {
    return
  }

  // The auto-indexing switch (OM_DISABLE_VECTOR_SEARCH_AUTOINDEXING and its tenant setting)
  // is vector-only, so it must not stop full-text records from being queued.
  const queue = resolveOptional<Queue<FulltextIndexJobPayload>>(ctx, 'fulltextIndexQueue')
  if (!queue) {
    searchDebugWarn('search.fulltext', 'fulltextIndexQueue not available, skipping fulltext indexing')
    return
  }

  try {
    await queue.enqueue({
      jobType: 'index',
      entityType,
      recordId,
      tenantId: String(tenantId),
      organizationId: organizationId ? String(organizationId) : null,
    })
  } catch (error) {
    searchError('search.fulltext', 'Failed to enqueue fulltext index job', {
      entityType,
      recordId,
      error: error instanceof Error ? error.message : error,
    })
    throw error
  }
}
