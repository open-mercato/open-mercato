import { withReadReplica } from '@open-mercato/shared/lib/db/read-routing'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { SearchService } from '@open-mercato/search'
import type { SearchStrategyId } from '@open-mercato/shared/modules/search'
import type { EmbeddingService } from '../../../../vector'
import { resolveEmbeddingRuntimeConfig } from '../../lib/embedding-config'
import { UnsafeOllamaBaseUrlError } from '../../../../vector/lib/ollama-url-safety'
import {
  filterSearchResultsByEntityAccess,
  resolveReadableEntityTypes,
  type SearchEntityConfigLookup,
} from '../../lib/entity-access'
import { searchDebug, searchError } from '../../../../lib/debug'
import { searchOpenApi } from '../openapi'

/**
 * `search.view` — the search-administration feature behind the Vector Search
 * playground. It authorizes using this diagnostic surface, not reading every
 * indexed record, so the per-entity `aclFeatures` gate below still applies.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['search.view'] },
}

type RbacLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>
}

function parseLimit(value: string | null): number {
  if (!value) return 50
  const parsed = Number.parseInt(value, 10)
  if (Number.isNaN(parsed) || parsed <= 0) return 50
  return Math.min(parsed, 100)
}

function parseStrategies(value: string | null): SearchStrategyId[] | undefined {
  if (!value) return undefined
  const strategies = value.split(',').map((s) => s.trim()).filter(Boolean) as SearchStrategyId[]
  return strategies.length > 0 ? strategies : undefined
}

function parseEntityTypes(value: string | null): string[] | undefined {
  if (!value) return undefined
  const entityTypes = value.split(',').map((s) => s.trim()).filter(Boolean)
  return entityTypes.length > 0 ? entityTypes : undefined
}

export async function GET(req: Request) {
  const { t } = await resolveTranslations()
  const url = new URL(req.url)
  const query = (url.searchParams.get('q') || '').trim()
  const limit = parseLimit(url.searchParams.get('limit'))
  const strategies = parseStrategies(url.searchParams.get('strategies'))
  const entityTypes = parseEntityTypes(url.searchParams.get('entityTypes'))

  if (!query) {
    return NextResponse.json(
      { error: t('search.api.errors.missingQuery', 'Missing query') },
      { status: 400 }
    )
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json(
      { error: t('api.errors.unauthorized', 'Unauthorized') },
      { status: 401 }
    )
  }

  const container = await createRequestContainer()
  try {
    const searchService = container.resolve('searchService') as SearchService | undefined
    if (!searchService) {
      return NextResponse.json(
        { error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') },
        { status: 503 }
      )
    }

    // Fail closed: without the RBAC service or the entity registry there is no way
    // to tell which entity types this caller may read, so refuse rather than search.
    if (!container.hasRegistration('rbacService') || !container.hasRegistration('searchIndexer')) {
      searchError('search.api.search', 'entity-acl-unavailable', {
        rbacService: container.hasRegistration('rbacService'),
        searchIndexer: container.hasRegistration('searchIndexer'),
      })
      return NextResponse.json(
        { error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') },
        { status: 503 }
      )
    }
    const rbac = container.resolve('rbacService') as RbacLike
    const searchIndexer = container.resolve('searchIndexer') as SearchEntityConfigLookup

    // Load embedding config for vector strategy (same as Vector Search playground)
    let effectiveStrategies = strategies
    try {
      const { config: embeddingConfig, source } = await resolveEmbeddingRuntimeConfig(container, { defaultValue: null, scope: { tenantId: auth.tenantId } })
      if (embeddingConfig) {
        const embeddingService = container.resolve<EmbeddingService>('vectorEmbeddingService')
        embeddingService.updateConfig(embeddingConfig, { enforceTenantDestinationPolicy: source === 'tenant' })
      }
    } catch (err) {
      if (err instanceof UnsafeOllamaBaseUrlError) {
        searchDebug('search.api.search', 'refused disallowed persisted tenant Ollama destination', {
          tenantId: auth.tenantId,
          reason: err.reason,
        })
        effectiveStrategies = (strategies ?? ['fulltext', 'tokens']).filter((strategy) => strategy !== 'vector')
        if (effectiveStrategies.length === 0) {
          return NextResponse.json({
            results: [],
            strategiesUsed: [],
            timing: 0,
            query,
            limit,
          })
        }
      }
      // Embedding config not available, vector strategy may not work
    }

    const startTime = Date.now()

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    if (Array.isArray(scope.filterIds) && scope.filterIds.length === 0) {
      return NextResponse.json({
        results: [],
        strategiesUsed: [],
        timing: 0,
        query,
        limit,
      })
    }

    const scopeFilter = resolveOrganizationScopeFilter(scope, auth)
    const organizationId =
      typeof scope.selectedId === 'string' && scope.selectedId.trim().length > 0 ? scope.selectedId.trim() : undefined

    // `search.view` authorizes the playground, not reading every indexed record.
    // Narrow the query to the entity types this caller may read so the result
    // budget is not spent on records that would only be filtered out.
    const acl = await rbac.loadAcl(auth.sub, {
      tenantId: scope.tenantId ?? auth.tenantId ?? null,
      organizationId: organizationId ?? null,
    })
    const subject = { grantedFeatures: acl.features, isSuperAdmin: acl.isSuperAdmin }
    const readableEntityTypes = resolveReadableEntityTypes(searchIndexer, subject, entityTypes)
    if (readableEntityTypes && readableEntityTypes.length === 0) {
      return NextResponse.json({
        results: [],
        strategiesUsed: [],
        timing: Date.now() - startTime,
        query,
        limit,
      })
    }

    const searchOptions = {
      tenantId: auth.tenantId,
      organizationId,
      organizationIds: scopeFilter.organizationIds,
      limit,
      strategies: effectiveStrategies,
      entityTypes: readableEntityTypes,
      viewer: { auth, container },
    }

    const rawResults = await withReadReplica(() => searchService.search(query, searchOptions), { source: 'api', module: 'search' })

    // Defense in depth: a strategy that ignores `entityTypes` must still not leak
    // a presenter title, subtitle or deep link past the per-entity gate.
    const results = filterSearchResultsByEntityAccess(rawResults, searchIndexer, subject, {
      onDeny: (deniedEntityId, reason) => {
        searchDebug('search.api.search', 'entity-filtered', { entityId: deniedEntityId, reason })
      },
    })

    const timing = Date.now() - startTime

    // Collect unique strategies that returned results
    const strategiesUsed = [...new Set(results.map((r) => r.source))]

    return NextResponse.json({
      results,
      strategiesUsed,
      timing,
      query,
      limit,
    })
  } catch (error: unknown) {
    if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
    // Log full error details server-side only
    searchError('search.api.search', 'failed', {
      error: error instanceof Error ? error.message : error,
      stack: error instanceof Error ? error.stack : undefined,
    })
    // Return generic message to client - don't expose internal error details
    return NextResponse.json(
      { error: t('search.api.errors.searchFailed', 'Search failed. Please try again.') },
      { status: 500 }
    )
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export const openApi = searchOpenApi
