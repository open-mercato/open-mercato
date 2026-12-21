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
  organizationId: string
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

function buildCommandContext(
  scope: CatalogProductBulkDeleteScope,
  container: AwilixContainer,
): CommandRuntimeContext {
  if (!scope.tenantId || !scope.organizationId || !scope.userId) {
    throw new Error('[internal] Catalog bulk delete requires tenant, organization and user scope')
  }
  const isApiKey = scope.userId.startsWith('api_key:')
  const keyId = isApiKey ? scope.userId.slice('api_key:'.length) : undefined
  return {
    container,
    auth: {
      sub: scope.userId,
      tenantId: scope.tenantId,
      orgId: scope.organizationId,
      isSuperAdmin: false,
      ...(isApiKey && keyId ? { isApiKey: true, keyId } : {}),
    },
    organizationScope: {
      selectedId: scope.organizationId,
      filterIds: [scope.organizationId],
      allowedIds: [scope.organizationId],
      tenantId: scope.tenantId,
    },
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
  }
}

export async function deleteCatalogProductsWithProgress(params: {
  container: AwilixContainer
  progressJobId: string
  ids: string[]
  scope: CatalogProductBulkDeleteScope
}): Promise<CatalogProductBulkDeleteSummary> {
  const { container, progressJobId, ids, scope } = params
  const commandBus = container.resolve('commandBus') as CommandBus
  const progressService = requireCatalogProgressService(container, 'product bulk delete')
  const progressContext: ProgressServiceContext = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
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
        cancelled = await progressService.isCancellationRequested(progressJobId, scope.tenantId, scope.organizationId)
        if (cancelled) break

        try {
          await commandBus.execute<{ body?: Record<string, unknown> }, { productId: string }>('catalog.products.delete', {
            input: { body: { id: ids[index] } },
            ctx: commandContext,
            skipCacheInvalidation: true,
          })
        } catch (error) {
          if (!isCrudHttpError(error) || error.status !== 404 || error.cause !== PRODUCT_DELETE_NOT_FOUND) throw error
        }

        processedCount = index + 1
        progress = await progressService.updateProgress(progressJobId, { processedCount }, progressContext)
      }
    } finally {
      await runWithCacheTenant(scope.tenantId, async () => {
        for (const id of new Set(ids.slice(0, processedCount))) {
          await invalidateCrudCache(
            container,
            'catalog.product',
            {
              id,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
            },
            scope.tenantId,
            'bulk-delete:catalog.products',
            BULK_DELETE_CACHE_ALIASES,
          )
        }
      })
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
    if (scope.tenantId && scope.organizationId) {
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
