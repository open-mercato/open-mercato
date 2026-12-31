import type { AwilixContainer } from 'awilix'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { ProgressServiceContext } from '../../progress/lib/progressService'
import { requireCatalogProgressService } from './bulkProgress'
import { PRODUCT_DELETE_NOT_FOUND } from './productDeleteNotFound'

export const CATALOG_PRODUCT_BULK_DELETE_QUEUE = 'catalog-product-bulk-delete'

export { getCatalogQueue } from './catalogQueue'

export type CatalogProductBulkDeleteScope = {
  organizationId: string | null
  organizationIds?: string[] | null
  tenantId: string
  userId?: string | null
}

export type CatalogProductBulkDeleteJobPayload = {
  progressJobId: string
  ids: string[]
  scope: CatalogProductBulkDeleteScope
}

export type CatalogProductBulkDeleteSummary = {
  affectedCount: number
}

const BULK_DELETE_CACHE_ALIASES = ['catalog.products', 'catalog.price']

function normalizeOrganizationIds(ids: readonly string[]): string[] {
  return Array.from(
    new Set(
      ids
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  )
}

type NormalizedBulkDeleteScope = {
  tenantId: string
  userId: string
  organizationId: string | null
  organizationIds?: string[] | null
}

function normalizeScope(scope: CatalogProductBulkDeleteScope): NormalizedBulkDeleteScope {
  const tenantId = typeof scope.tenantId === 'string' ? scope.tenantId.trim() : ''
  const userId = typeof scope.userId === 'string' ? scope.userId.trim() : ''
  const organizationId = typeof scope.organizationId === 'string' && scope.organizationId.trim().length > 0
    ? scope.organizationId.trim()
    : null
  const organizationIds = scope.organizationIds === undefined
    ? undefined
    : scope.organizationIds === null
      ? null
      : normalizeOrganizationIds(scope.organizationIds)
  return {
    tenantId,
    userId,
    organizationId,
    ...(organizationIds !== undefined ? { organizationIds } : {}),
  }
}

function buildCommandContext(
  scope: NormalizedBulkDeleteScope,
  container: AwilixContainer,
): CommandRuntimeContext {
  const hasConcreteOrg = scope.organizationId !== null
  const hasExplicitOrgList = Array.isArray(scope.organizationIds)
  const hasUnrestrictedTenantScope = scope.organizationIds === null
  if (
    !scope.tenantId
    || !scope.userId
    || (!hasConcreteOrg && !hasExplicitOrgList && !hasUnrestrictedTenantScope)
    || (hasExplicitOrgList && scope.organizationIds!.length === 0)
  ) {
    throw new Error('[internal] Catalog bulk delete requires tenant, organization and user scope')
  }
  const effectiveOrgId = scope.organizationId
  const effectiveAllowedIds = scope.organizationIds === undefined
    ? (effectiveOrgId ? [effectiveOrgId] : [])
    : scope.organizationIds
  const effectiveSelectedId =
    effectiveOrgId && (effectiveAllowedIds === null || effectiveAllowedIds.includes(effectiveOrgId))
      ? effectiveOrgId
      : null
  const isApiKey = scope.userId.startsWith('api_key:')
  const keyId = isApiKey ? scope.userId.slice('api_key:'.length) : undefined
  return {
    container,
    auth: {
      sub: scope.userId,
      tenantId: scope.tenantId,
      orgId: effectiveSelectedId,
      isSuperAdmin: false,
      ...(isApiKey && keyId ? { isApiKey: true, keyId } : {}),
    },
    organizationScope: {
      selectedId: effectiveSelectedId,
      filterIds: effectiveAllowedIds,
      allowedIds: effectiveAllowedIds,
      tenantId: scope.tenantId,
    },
    selectedOrganizationId: effectiveSelectedId,
    organizationIds: effectiveAllowedIds,
  }
}

export async function deleteCatalogProductsWithProgress(params: {
  container: AwilixContainer
  progressJobId: string
  ids: string[]
  scope: CatalogProductBulkDeleteScope
}): Promise<CatalogProductBulkDeleteSummary> {
  const { container, progressJobId, ids } = params
  const scope = normalizeScope(params.scope)
  const commandBus = container.resolve('commandBus') as CommandBus
  const progressService = requireCatalogProgressService(container, 'product bulk delete')
  const progressContext: ProgressServiceContext = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    ...(scope.organizationIds !== undefined ? { organizationIds: scope.organizationIds } : {}),
    userId: scope.userId,
  }

  let processedCount: number | undefined

  try {
    const commandContext = buildCommandContext(scope, container)
    const job = await progressService.startJob(progressJobId, progressContext)
    if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') {
      return { affectedCount: job.processedCount }
    }

    const checkpoint = job.resultSummary?.affectedCount
    processedCount = typeof checkpoint === 'number' && Number.isSafeInteger(checkpoint)
      && checkpoint >= 0 && checkpoint <= ids.length ? checkpoint : 0
    let progress = await progressService.updateProgress(
      progressJobId,
      { totalCount: ids.length, processedCount },
      progressContext,
    )

    let cancelled = false
    const deletedOrgById = new Map<string, string>()
    const executedIds = new Set<string>()
    // record_locks decision: bulk product delete is EXEMPT from the optimistic-lock
    // / record-lock guard (Phase 4). It is an explicit destructive operation over a
    // multi-selection, not a collaborative field edit, and the queued job has no
    // per-row expected `updated_at` to compare against — mirroring the customers
    // bulk pattern from Phase 2. Single-product delete on the detail screen still
    // rides the CRUD mutation-guard decorator with the version header.
    try {
      for (
        let index = processedCount;
        index < ids.length && (progress.status === 'running' || progress.status === 'pending');
        index += 1
      ) {
        cancelled = scope.organizationIds !== undefined
          ? await progressService.isCancellationRequested(progressJobId, scope.tenantId, scope.organizationId, scope.organizationIds)
          : await progressService.isCancellationRequested(progressJobId, scope.tenantId, scope.organizationId)
        if (cancelled) break

        try {
          // Do not pass `skipCacheInvalidation: true` here (#15156): CommandBus
          // invalidates CRUD cache tags (including `org:null` for "All organizations")
          // before flushing `catalog.product.deleted` side effects. Deferring cache
          // invalidation to `finally` lets `clientBroadcast` events reach the browser
          // while the list cache is still warm, causing stale cache hits on reload.
          const execution = await runWithCacheTenant(scope.tenantId, () => (
            commandBus.execute<{ body?: Record<string, unknown> }, { productId: string }>('catalog.products.delete', {
              input: { body: { id: ids[index] } },
              ctx: commandContext,
            })
          ))
          executedIds.add(ids[index])
          const deletedOrgId = execution?.logEntry?.organizationId
          if (typeof deletedOrgId === 'string' && deletedOrgId.length > 0) {
            deletedOrgById.set(ids[index], deletedOrgId)
          }
        } catch (error) {
          if (!isCrudHttpError(error) || error.status !== 404 || error.cause !== PRODUCT_DELETE_NOT_FOUND) throw error
        }

        processedCount = index + 1
        progress = await progressService.updateProgress(progressJobId, { processedCount }, progressContext)
      }
    } finally {
      const processedIds = Array.from(new Set(ids.slice(0, processedCount)))
      if (processedIds.length > 0) {
        await runWithCacheTenant(scope.tenantId, async () => {
          let sawMissingDeletedOrg = false
          const collectionOrgsToFlush = new Set<string | null>()
          const flushedCollectionOrgs = new Set<string | null>()

          for (const id of processedIds) {
            const deletedOrgId = deletedOrgById.get(id)
            if (!deletedOrgId) sawMissingDeletedOrg = true
            const targetOrgId = deletedOrgId ?? scope.organizationId
            if (!executedIds.has(id)) {
              // Cover resumed checkpoint prefixes and redelivered 404 rows that
              // did not execute `catalog.products.delete` in this attempt.
              await invalidateCrudCache(
                container,
                'catalog.product',
                {
                  id,
                  organizationId: targetOrgId,
                  tenantId: scope.tenantId,
                },
                scope.tenantId,
                'bulk-delete:catalog.products',
                BULK_DELETE_CACHE_ALIASES,
              )
              flushedCollectionOrgs.add(targetOrgId)
            } else {
              collectionOrgsToFlush.add(targetOrgId)
            }
          }

          // When `logEntry.organizationId` is unavailable (e.g. action logging disabled
          // or a resumed prefix), flush each organization's collection tags once so
          // descendant/sibling caches do not stay stale.
          if (sawMissingDeletedOrg && Array.isArray(scope.organizationIds)) {
            for (const orgId of scope.organizationIds) {
              collectionOrgsToFlush.add(orgId)
            }
          }

          for (const orgId of collectionOrgsToFlush) {
            if (flushedCollectionOrgs.has(orgId)) continue
            await invalidateCrudCache(
              container,
              'catalog.product',
              {
                organizationId: orgId,
                tenantId: scope.tenantId,
              },
              scope.tenantId,
              'bulk-delete:catalog.products',
              BULK_DELETE_CACHE_ALIASES,
            )
            flushedCollectionOrgs.add(orgId)
          }
        })
      }
    }

    if (progress.status === 'completed') return { affectedCount: progress.processedCount }
    if (progress.status === 'failed') {
      throw new Error('[internal] Catalog bulk delete lost its running progress job')
    }

    const summary: CatalogProductBulkDeleteSummary = { affectedCount: processedCount }
    if (cancelled || progress.status === 'cancelled') {
      await progressService.markCancelled(progressJobId, progressContext)
    } else {
      await progressService.completeJob(progressJobId, { resultSummary: summary }, progressContext)
    }
    return summary
  } catch (error) {
    const hasProgressScope = scope.organizationIds === null
      || (Array.isArray(scope.organizationIds) && scope.organizationIds.length > 0)
      || (scope.organizationIds === undefined && scope.organizationId !== null)
    if (scope.tenantId && hasProgressScope) {
      await progressService.failJob(
        progressJobId,
        {
          errorMessage: error instanceof Error ? error.message : 'Bulk product deletion failed',
          ...(processedCount === undefined ? {} : { resultSummary: { affectedCount: processedCount } }),
        },
        progressContext,
      )
    }
    throw error
  }
}
