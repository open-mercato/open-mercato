import { filterResultsByVisibility, resolveConfiguredResultFilter } from '../../../../lib/result-visibility'
import type { SearchResult } from '../../../../types'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { SearchIndexer } from '../../../../indexer/search-indexer'
import type { SearchService } from '../../../../service'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'
import { writeCoverageCounts } from '@open-mercato/core/modules/query_index/lib/coverage'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { VectorSearchStrategy } from '../../../../strategies/vector.strategy'
import type { VectorStoreResolver } from '../../../../vector/provider'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { searchDebugWarn, searchError } from '../../../../lib/debug'
import { indexOpenApi } from '../openapi'
import { resolveReadableEntityTypes, type SearchEntityConfigLookup } from '../../lib/entity-access'
import { tryResolve } from '../../lib/tryResolve'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['search.view'] },
  DELETE: { requireAuth: true, requireFeatures: ['search.embeddings.manage'] },
}

function parseLimit(value: string | null): number {
  if (!value) return 50
  const parsed = Number.parseInt(value, 10)
  if (Number.isNaN(parsed) || parsed <= 0) return 50
  return Math.min(parsed, 200)
}

function parseOffset(value: string | null): number {
  if (!value) return 0
  const parsed = Number.parseInt(value, 10)
  if (Number.isNaN(parsed) || parsed < 0) return 0
  return parsed
}

export async function GET(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const url = new URL(req.url)
  const entityIdParam = url.searchParams.get('entityId') || undefined
  const limit = parseLimit(url.searchParams.get('limit'))
  const offset = parseOffset(url.searchParams.get('offset'))

  const container = await createRequestContainer()
  try {
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const emptyPage = { entries: [], limit, offset }
    if (scope.filterIds?.length === 0) return NextResponse.json(emptyPage)

    if (!container.hasRegistration('rbacService') || !container.hasRegistration('searchIndexer')) {
      return NextResponse.json(
        { error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') },
        { status: 503 },
      )
    }
    const rbac = container.resolve<Pick<RbacService, 'loadAcl' | 'loadOrganizationAcls'>>('rbacService')
    const searchIndexer = container.resolve<SearchEntityConfigLookup>('searchIndexer')
    const tenantId = scope.tenantId ?? auth.tenantId
    const selectedOrganizationId = scope.selectedId?.trim() || null
    const organizationIds = selectedOrganizationId ? [selectedOrganizationId] : scope.filterIds
    const requestedEntityTypes = entityIdParam ? [entityIdParam] : undefined
    const scopedAcls = organizationIds?.length === 1
      ? new Map([[organizationIds[0], await rbac.loadAcl(auth.sub, { tenantId, organizationId: organizationIds[0] })]])
      : await rbac.loadOrganizationAcls(auth.sub, tenantId, organizationIds)
    const entityAccess = Array.from(scopedAcls, ([organizationId, acl]) => ({
      organizationId,
      entityIds: resolveReadableEntityTypes(
        searchIndexer,
        { grantedFeatures: acl.features, isSuperAdmin: acl.isSuperAdmin },
        requestedEntityTypes,
      ) ?? null,
    }))
    const readableScopes = entityAccess.filter(({ entityIds }) => entityIds === null || entityIds.length > 0)
    if (readableScopes.length === 0) return NextResponse.json(emptyPage)

    // Check active vector store capability & availability via resolver when present
    const vectorStoreResolver = tryResolve<VectorStoreResolver>(container, 'vectorStoreResolver')
    if (vectorStoreResolver) {
      if (!vectorStoreResolver.hasCapability('list')) {
        return NextResponse.json(
          { error: t('search.api.errors.vectorListUnsupported', 'The active vector store does not support listing index entries.') },
          { status: 409 },
        )
      }
      const storeStatus = await vectorStoreResolver.getActiveStoreDescriptor()
      if (storeStatus.status === 'unavailable') {
        return NextResponse.json(
          { error: t('search.api.errors.vectorStoreUnavailable', 'The active vector store is currently unavailable.') },
          { status: 503 },
        )
      }
    }

    // Get the vector strategy from search service
    let searchService: SearchService
    try {
      searchService = container.resolve('searchService') as SearchService
    } catch {
      return NextResponse.json(
        { error: t('search.api.errors.serviceUnavailable', 'Search service unavailable') },
        { status: 503 }
      )
    }

    // Access vector strategy for listing entries
    const strategies = searchService.getStrategies()
    const vectorStrategy = strategies.find((s) => s.id === 'vector') as VectorSearchStrategy | undefined

    if (!vectorStrategy) {
      return NextResponse.json(
        { error: t('search.api.errors.vectorUnavailable', 'Vector strategy not configured') },
        { status: 503 }
      )
    }

    const isAvailable = await vectorStrategy.isAvailable()
    if (!isAvailable) {
      return NextResponse.json(
        { error: t('search.api.errors.vectorUnavailable', 'Vector strategy not available') },
        { status: 503 }
      )
    }

    const listedEntries = await vectorStrategy.listEntries({
      tenantId,
      organizationId: selectedOrganizationId ?? undefined,
      organizationIds: organizationIds ?? undefined,
      entityId: entityIdParam,
      entityAccess: readableScopes,
      limit,
      offset,
    })
    const scopedEntries = listedEntries.filter((entry) =>
      entry.tenantId === tenantId && readableScopes.some(({ organizationId, entityIds }) =>
        (organizationId === null || organizationId === entry.organizationId)
        && (entityIds === null || entityIds.includes(entry.entityId)),
      ),
    )

    const candidates = scopedEntries.map((entry) => ({
      entry,
      result: { entityId: entry.entityId, recordId: entry.recordId, organizationId: entry.organizationId, score: 1, source: 'vector' } satisfies SearchResult,
    }))
    const visible = new Set(await filterResultsByVisibility(
      candidates.map((candidate) => candidate.result),
      { tenantId, organizationId: selectedOrganizationId, organizationIds, viewer: { auth, container } },
      (entityId) => resolveConfiguredResultFilter(searchIndexer.getEntityConfig(entityId)),
    ))
    const entries = candidates.filter((candidate) => visible.has(candidate.result)).map((candidate) => candidate.entry)
    return NextResponse.json({ entries, limit, offset })
  } catch (error: unknown) {
    const err = error as { status?: number; statusCode?: number }
    const status = typeof err?.status === 'number'
      ? err.status
      : (typeof err?.statusCode === 'number' ? err.statusCode : 500)
    searchError('search.index.list', 'failed', {
      error: error instanceof Error ? error.message : error,
      stack: error instanceof Error ? error.stack : undefined,
    })
    return NextResponse.json(
      { error: t('search.api.errors.indexFetchFailed', 'Failed to fetch vector index. Please try again.') },
      { status: status >= 400 ? status : 500 }
    )
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export async function DELETE(req: Request) {
  const { t } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const url = new URL(req.url)
  const entityIdParam = url.searchParams.get('entityId')
  const confirmAll = url.searchParams.get('confirmAll') === 'true'

  // Require explicit confirmation when purging ALL entities (dangerous operation)
  if (!entityIdParam && !confirmAll) {
    return NextResponse.json(
      { error: t('search.api.errors.confirmAllRequired', 'Purging all entities requires confirmAll=true parameter.') },
      { status: 400 }
    )
  }

  const container = await createRequestContainer()
  let logOrganizationId: string | null = null
  try {
    const vectorStoreResolver = tryResolve<VectorStoreResolver>(container, 'vectorStoreResolver')
    if (vectorStoreResolver) {
      if (!vectorStoreResolver.hasCapability('purge')) {
        return NextResponse.json(
          { error: t('search.api.errors.vectorPurgeUnsupported', 'The active vector store does not support purging index entries.') },
          { status: 409 },
        )
      }
      const storeStatus = await vectorStoreResolver.getActiveStoreDescriptor()
      if (storeStatus.status === 'unavailable') {
        return NextResponse.json(
          { error: t('search.api.errors.vectorStoreUnavailable', 'The active vector store is currently unavailable.') },
          { status: 503 },
        )
      }
    }

    let searchIndexer: SearchIndexer
    try {
      searchIndexer = container.resolve('searchIndexer') as SearchIndexer
    } catch {
      return NextResponse.json(
        { error: t('search.api.errors.indexUnavailable', 'Search indexer unavailable') },
        { status: 503 }
      )
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let em: any = null
    try {
      em = container.resolve('em')
    } catch {
      // em not available
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let eventBus: { emitEvent(event: string, payload: any, options?: any): Promise<void> } | null = null
    try {
      eventBus = container.resolve('eventBus')
    } catch {
      eventBus = null
    }

    const entityIds = entityIdParam
      ? [entityIdParam]
      : searchIndexer.listEnabledEntities()

    // Constrain the purge to the caller's authorized organization scope so a
    // holder of search.embeddings.manage in one organization cannot destroy
    // another organization's index entries within the same tenant (issue #2935).
    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
      return NextResponse.json({ ok: true })
    }
    if (scope.selectionRejected) {
      return NextResponse.json(
        {
          error: t(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422 },
      )
    }
    if (Array.isArray(scope.filterIds) && scope.filterIds.length === 0) {
      return NextResponse.json({ ok: true })
    }
    const selectedOrganizationId =
      typeof scope.selectedId === 'string' && scope.selectedId.trim().length > 0 ? scope.selectedId.trim() : null
    // The single selected org, else the explicit authorized set, else
    // (unrestricted/super-admin) a single tenant-wide purge.
    const purgeOrganizationIds: Array<string | undefined> = selectedOrganizationId
      ? [selectedOrganizationId]
      : Array.isArray(scope.filterIds)
        ? scope.filterIds
        : [undefined]

    logOrganizationId = selectedOrganizationId
      ?? (Array.isArray(scope.filterIds) && scope.filterIds.length === 1 ? scope.filterIds[0] : null)
    const scopes = new Set<string>()
    const registerScope = (org: string | undefined) => {
      const key = org ?? '__null__'
      if (!scopes.has(key)) scopes.add(key)
    }
    for (const organizationId of purgeOrganizationIds) {
      if (organizationId === undefined) {
        registerScope(undefined)
      } else {
        registerScope(organizationId)
      }
    }

    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'vector',
        handler: 'api:search.index.purge',
        message: entityIdParam
          ? `Vector purge requested for ${entityIdParam}`
          : 'Vector purge requested for all entities',
        entityType: entityIdParam ?? null,
        tenantId: auth.tenantId ?? null,
        organizationId: logOrganizationId,
        details: { entityIds },
      },
    ).catch(() => undefined)

    // Purge each entity using SearchIndexer, scoped to the authorized
    // organization(s). An undefined organizationId performs a tenant-wide purge
    // and is only reachable for unrestricted (e.g. super-admin) callers.
    for (const entityId of entityIds) {
      for (const organizationId of purgeOrganizationIds) {
        await searchIndexer.purgeEntity({
          entityId: entityId as EntityId,
          tenantId: auth.tenantId,
          organizationId,
        })
      }
    }

    // Update coverage counts
    if (em) {
      try {
        for (const entityId of entityIds) {
          for (const scope of scopes) {
            const orgValue = scope === '__null__' ? null : scope
            await writeCoverageCounts(
              em,
              {
                entityType: entityId,
                tenantId: auth.tenantId,
                organizationId: orgValue,
                withDeleted: false,
              },
              { vectorCount: 0 },
            )
          }
        }
      } catch (coverageError) {
        searchDebugWarn('search.index.purge', 'Failed to reset coverage after purge', {
          error: coverageError instanceof Error ? coverageError.message : coverageError,
        })
      }
    }

    // Emit coverage refresh events
    if (eventBus) {
      await Promise.all(
        entityIds.flatMap((entityId) =>
          Array.from(scopes).map((scope) => {
            const orgValue = scope === '__null__' ? null : scope
            return eventBus!
              .emitEvent(
                'query_index.coverage.refresh',
                {
                  entityType: entityId,
                  tenantId: auth.tenantId,
                  organizationId: orgValue,
                  delayMs: 0,
                },
              )
              .catch(() => undefined)
          }),
        ),
      )
    }

    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'vector',
        handler: 'api:search.index.purge',
        message: entityIdParam
          ? `Vector purge completed for ${entityIdParam}`
          : 'Vector purge completed for all entities',
        entityType: entityIdParam ?? null,
        tenantId: auth.tenantId ?? null,
        organizationId: logOrganizationId,
        details: { entityIds },
      },
    ).catch(() => undefined)

    return NextResponse.json({ ok: true })
  } catch (error: unknown) {
    const err = error as { status?: number; statusCode?: number }
    const status = typeof err?.status === 'number'
      ? err.status
      : (typeof err?.statusCode === 'number' ? err.statusCode : 500)
    const errorMessage = error instanceof Error ? error.message : String(error)
    searchError('search.index.purge', 'failed', {
      error: errorMessage,
      stack: error instanceof Error ? error.stack : undefined,
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let em: any = null
    try {
      em = container.resolve('em')
    } catch {
      // em not available
    }

    await recordIndexerLog(
      { em: em ?? undefined },
      {
        source: 'vector',
        handler: 'api:search.index.purge',
        level: 'warn',
        message: entityIdParam
          ? `Vector purge failed for ${entityIdParam}`
          : 'Vector purge failed for all entities',
        entityType: entityIdParam ?? null,
        tenantId: auth.tenantId ?? null,
        organizationId: logOrganizationId,
        details: { error: errorMessage },
      },
    ).catch(() => undefined)

    return NextResponse.json(
      { error: t('search.api.errors.purgeFailed', 'Vector index purge failed. Please try again.') },
      { status: status >= 400 ? status : 500 }
    )
  } finally {
    const disposable = container as unknown as { dispose?: () => Promise<void> }
    if (typeof disposable.dispose === 'function') {
      await disposable.dispose()
    }
  }
}

export const openApi = indexOpenApi
