import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ProgressService, ProgressServiceContext } from '@open-mercato/core/modules/progress/lib/progressService'
import { CatalogProduct } from '@open-mercato/core/modules/catalog/data/entities'
import { SyncCursor } from '@open-mercato/core/modules/data_sync/data/entities'
import type { SyncRunService } from '@open-mercato/core/modules/data_sync/lib/sync-run-service'
import { SyncExternalIdMapping } from '@open-mercato/core/modules/integrations/data/entities'

export const AKENEO_DELETE_IMPORTED_PRODUCTS_QUEUE = 'sync-akeneo-delete-products'

const PRODUCT_MAPPING_ENTITY_TYPES = [
  'catalog_product',
  'catalog_product_variant',
  'catalog_offer',
  'catalog_product_price',
  'attachment',
] as const

export type DeleteImportedProductsScope = {
  organizationId: string
  tenantId: string
  userId?: string | null
}

export type DeleteImportedProductsJobPayload = {
  progressJobId: string
  scope: DeleteImportedProductsScope
}

export type DeleteImportedProductsSummary = {
  message: string
  requestedProductCount: number
  deletedProductCount: number
  skippedProductCount: number
}

function buildCommandContext(
  scope: DeleteImportedProductsScope,
  container: AwilixContainer,
): CommandRuntimeContext {
  return {
    container,
    auth: null,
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

function buildSummary(requestedProductCount: number, deletedProductCount: number): DeleteImportedProductsSummary {
  const skippedProductCount = Math.max(0, requestedProductCount - deletedProductCount)
  const baseMessage = deletedProductCount === 1
    ? 'Deleted 1 Akeneo-imported product.'
    : `Deleted ${deletedProductCount} Akeneo-imported products.`

  if (skippedProductCount <= 0) {
    return {
      message: baseMessage,
      requestedProductCount,
      deletedProductCount,
      skippedProductCount,
    }
  }

  return {
    message: `${baseMessage} Skipped ${skippedProductCount}.`,
    requestedProductCount,
    deletedProductCount,
    skippedProductCount,
  }
}

export async function findAkeneoImportedProductIds(
  em: EntityManager,
  scope: Pick<DeleteImportedProductsScope, 'organizationId' | 'tenantId'>,
): Promise<string[]> {
  const productMappings = await findWithDecryption(
    em,
    SyncExternalIdMapping,
    {
      integrationId: 'sync_akeneo',
      internalEntityType: 'catalog_product',
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    {
      fields: ['internalEntityId', 'createdAt'],
      orderBy: { createdAt: 'asc' },
    },
    scope,
  )

  const mappedIds = productMappings.map((mapping) => mapping.internalEntityId)
  const liveProducts = await findWithDecryption(
    em,
    CatalogProduct,
    {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
      $or: [{ metadata: { source: 'akeneo' } }, { id: { $in: mappedIds } }],
    },
    {
      fields: ['id'],
      orderBy: { createdAt: 'asc' },
    },
    scope,
  )

  return liveProducts.map((product) => product.id)
}

export async function hasPendingAkeneoProductCleanup(
  em: EntityManager,
  scope: Pick<DeleteImportedProductsScope, 'organizationId' | 'tenantId'>,
): Promise<boolean> {
  return Boolean(await findOneWithDecryption(em, SyncExternalIdMapping, {
    integrationId: 'sync_akeneo',
    internalEntityType: { $in: [...PRODUCT_MAPPING_ENTITY_TYPES] },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  }, { fields: ['id'] }, scope))
}

export async function deleteImportedProductsWithProgress(params: {
  container: AwilixContainer
  progressJobId: string
  scope: DeleteImportedProductsScope
}): Promise<DeleteImportedProductsSummary> {
  const { container, progressJobId, scope } = params
  const em = container.resolve('em') as EntityManager
  const commandBus = container.resolve('commandBus') as CommandBus
  const progressService = container.resolve('progressService') as ProgressService
  const syncRunService = container.resolve('dataSyncRunService') as SyncRunService
  const progressContext: ProgressServiceContext = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: scope.userId,
  }

  await progressService.startJob(progressJobId, progressContext)

  const productIds = await findAkeneoImportedProductIds(em, scope)
  if (productIds.length > 0) {
    await progressService.updateProgress(
      progressJobId,
      { totalCount: productIds.length, processedCount: 0 },
      progressContext,
    )
  }

  if (productIds.length === 0 && !await hasPendingAkeneoProductCleanup(em, scope)) {
    const summary = buildSummary(0, 0)
    await progressService.completeJob(progressJobId, { resultSummary: summary }, progressContext)
    return summary
  }

  const commandContext = buildCommandContext(scope, container)
  const failedProductIds: string[] = []
  let deletedProductCount = 0

  for (const [index, productId] of productIds.entries()) {
    try {
      await commandBus.execute<{ body?: Record<string, unknown> }, { productId: string }>('catalog.products.delete', {
        input: { body: { id: productId } },
        ctx: commandContext,
      })
      deletedProductCount += 1
    } catch {
      reportTelemetryError(new Error('[internal] Akeneo imported product deletion failed.'), {
        module: 'sync_akeneo',
        code: 'sync_akeneo.product_deletion_failed',
      })
      failedProductIds.push(productId)
    }

    await progressService.updateProgress(
      progressJobId,
      {
        totalCount: productIds.length,
        processedCount: index + 1,
      },
      progressContext,
    )
  }

  const summary = buildSummary(productIds.length, deletedProductCount)
  if (failedProductIds.length > 0) {
    const { t } = await resolveTranslations()
    await progressService.failJob(progressJobId, {
      errorMessage: t('sync_akeneo.deleteImportedProducts.failed'),
      resultSummary: { ...summary, failedProductIds },
    }, progressContext)
    return summary
  }

  await em.nativeDelete(SyncCursor, {
    integrationId: 'sync_akeneo',
    entityType: 'products',
    direction: 'import',
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })

  // Deleting the shared row only resets entity types that write one. Clear the
  // run-scoped position too, so this stays a full reset if the products adapter
  // ever opts out of the shared cursor.
  await syncRunService.resetResumePosition('sync_akeneo', 'products', 'import', {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })

  await em.nativeDelete(SyncExternalIdMapping, {
    integrationId: 'sync_akeneo',
    internalEntityType: { $in: [...PRODUCT_MAPPING_ENTITY_TYPES] },
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })

  await progressService.completeJob(progressJobId, { resultSummary: summary }, progressContext)

  return summary
}
