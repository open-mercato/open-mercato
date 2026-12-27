import { withReadReplica } from '@open-mercato/shared/lib/db/read-routing'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { planScopedSearch, resolveSearchReadScope } from '@open-mercato/core/modules/directory/utils/searchReadScope'
import type { SearchService } from '@open-mercato/search'
import type { EmbeddingService } from '../../../../../vector'
import { resolveEmbeddingRuntimeConfig } from '../../../lib/embedding-config'
import { UnsafeOllamaBaseUrlError } from '../../../../../vector/lib/ollama-url-safety'
import { resolveGlobalSearchStrategies } from '../../../lib/global-search-config'
import type { SearchEntityConfigLookup } from '../../../lib/entity-access'
import { searchDebug, searchError } from '../../../../../lib/debug'
import { globalSearchOpenApi } from '../../openapi'

/**
 * `search.global` — the same feature the topbar gates the Cmd+K palette on
 * (`BackendHeaderChrome`). It used to be `search.view`, which is the
 * search-administration feature guarding the settings endpoints; the two gates
 * could disagree in either direction, so a role holding only one of them either
 * saw a search box that 403'd on every keystroke or could query the endpoint with
 * no UI. `search.view` stays on `api/settings/**`, where it belongs.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['search.global'] },
}

function parseLimit(value: string | null): number {
  if (!value) return 50
  const parsed = Number.parseInt(value, 10)
  if (Number.isNaN(parsed) || parsed <= 0) return 50
  return Math.min(parsed, 100)
}

function parseEntityTypes(value: string | null): string[] | undefined {
  if (!value) return undefined
  const entityTypes = value.split(',').map((s) => s.trim()).filter(Boolean)
  return entityTypes.length > 0 ? entityTypes : undefined
}

/**
 * Global search endpoint for Cmd+K.
 * Always uses saved global search settings - does NOT accept strategies from URL.
 */
export async function GET(req: Request) {
  const { t } = await resolveTranslations()
  const url = new URL(req.url)
  const query = (url.searchParams.get('q') || '').trim()
  const limit = parseLimit(url.searchParams.get('limit'))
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
      searchError('search.api.global', 'entity-acl-unavailable', {
        rbacService: container.hasRegistration('rbacService'),
        searchIndexer: container.hasRegistration('searchIndexer'),
      })
      return NextResponse.json(
        { error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') },
        { status: 503 }
      )
    }
    const searchIndexer = container.resolve('searchIndexer') as SearchEntityConfigLookup

    // Fetch saved global search strategies (per-tenant; falls back to the instance default)
    let strategies = await resolveGlobalSearchStrategies(container, { scope: { tenantId: auth.tenantId } })

    // Load embedding config for vector strategy (only if vector is enabled)
    if (strategies.includes('vector')) {
      try {
        const { config: embeddingConfig, source } = await resolveEmbeddingRuntimeConfig(container, { defaultValue: null, scope: { tenantId: auth.tenantId } })
        if (embeddingConfig) {
          const embeddingService = container.resolve<EmbeddingService>('vectorEmbeddingService')
          embeddingService.updateConfig(embeddingConfig, { enforceTenantDestinationPolicy: source === 'tenant' })
        }
      } catch (err) {
        if (err instanceof UnsafeOllamaBaseUrlError) {
          searchDebug('search.api.search.global', 'refused disallowed persisted tenant Ollama destination', {
            tenantId: auth.tenantId,
            reason: err.reason,
          })
          strategies = strategies.filter((strategy) => strategy !== 'vector')
          if (strategies.length === 0) {
            return NextResponse.json({
              results: [],
              strategiesUsed: [],
              strategiesEnabled: strategies,
              timing: 0,
              query,
              limit,
            })
          }
        }
        // Embedding config not available, vector strategy may not work
      }
    }

    const startTime = Date.now()

    const tenantId = auth.tenantId
    const viewer = { auth, container }
    const scope = await resolveSearchReadScope(viewer, { request: req })
    const plan = planScopedSearch(scope, searchIndexer, entityTypes)
    if (!plan) {
      return NextResponse.json({
        results: [],
        strategiesUsed: [],
        strategiesEnabled: strategies,
        timing: Date.now() - startTime,
        query,
        limit,
      })
    }

    const rawResults = await withReadReplica(() => searchService.search(query, {
      tenantId,
      organizationIds: plan.organizationIds,
      limit,
      strategies,
      entityTypes: plan.entityTypes,
      viewer,
    }), { source: 'api', module: 'search' })
    const results = plan.filterResults(rawResults)

    const timing = Date.now() - startTime

    // Collect unique strategies that returned results
    const strategiesUsed = [...new Set(results.map((r) => r.source))]

    return NextResponse.json({
      results,
      strategiesUsed,
      strategiesEnabled: strategies,
      timing,
      query,
      limit,
    })
  } catch (error: unknown) {
    if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
    searchError('search.api.global', 'failed', {
      error: error instanceof Error ? error.message : error,
      stack: error instanceof Error ? error.stack : undefined,
    })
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

export const openApi = globalSearchOpenApi
