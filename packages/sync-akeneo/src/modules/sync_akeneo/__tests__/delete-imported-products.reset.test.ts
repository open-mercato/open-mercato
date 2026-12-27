/** @jest-environment node */

import type { AwilixContainer } from 'awilix'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SyncCursor } from '@open-mercato/core/modules/data_sync/data/entities'
import { SyncExternalIdMapping } from '@open-mercato/core/modules/integrations/data/entities'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

import { deleteImportedProductsWithProgress } from '../lib/delete-imported-products'

const SCOPE = { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' }

function buildHarness(productIds: string[]) {
  const liveIds = new Set(productIds)
  ;(findOneWithDecryption as jest.Mock).mockResolvedValue(productIds.length ? { id: 'mapping-id' } : null)
  ;(findWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown) =>
    entity === SyncExternalIdMapping
      ? productIds.map((id) => ({ internalEntityId: id }))
      : [...liveIds].map((id) => ({ id })))

  const em = {
    nativeDelete: jest.fn(async () => 1),
  }
  const resetResumePosition = jest.fn(async () => 1)
  const execute = jest.fn(async (_command: string, { input }: { input: { body: { id: string } } }) => {
    liveIds.delete(input.body.id)
    return { productId: input.body.id }
  })
  const failJob = jest.fn()
  const services: Record<string, unknown> = {
    em,
    commandBus: { execute },
    progressService: {
      failJob,
      startJob: jest.fn(async () => undefined),
      updateProgress: jest.fn(async () => undefined),
      completeJob: jest.fn(async () => undefined),
    },
    dataSyncRunService: { resetResumePosition },
  }
  const container = { resolve: (key: string) => services[key] } as unknown as AwilixContainer

  return { container, em, resetResumePosition, execute, failJob, liveIds }
}

describe('deleteImportedProductsWithProgress resets both cursor surfaces', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('clears the run-scoped resume position alongside the shared cursor row', async () => {
    const { container, em, resetResumePosition } = buildHarness(['product-1'])

    await deleteImportedProductsWithProgress({ container, progressJobId: 'job-1', scope: SCOPE })

    expect(em.nativeDelete).toHaveBeenCalledWith(SyncCursor, expect.objectContaining({
      integrationId: 'sync_akeneo',
      entityType: 'products',
      direction: 'import',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    }))
    // Deleting the shared row only resets entity types that write one; without
    // this the reset would leave an interrupted run's cursor as the next start
    // position if the products adapter ever opts out.
    expect(resetResumePosition).toHaveBeenCalledWith('sync_akeneo', 'products', 'import', {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    })
  })

  it('keeps mappings and cursors until the failed product is successfully retried', async () => {
    const { container, em, resetResumePosition, execute, failJob } = buildHarness(['survivor', 'deleted'])
    execute.mockRejectedValueOnce(new Error('delete failed'))
    const summary = await deleteImportedProductsWithProgress({ container, progressJobId: 'job-1', scope: SCOPE })
    expect(summary).toMatchObject({ deletedProductCount: 1, skippedProductCount: 1 })
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '[internal] Akeneo imported product deletion failed.' }),
      { module: 'sync_akeneo', code: 'sync_akeneo.product_deletion_failed' },
    )
    expect(failJob).toHaveBeenCalledWith('job-1', expect.objectContaining({
      resultSummary: expect.objectContaining({ failedProductIds: ['survivor'] }),
    }), SCOPE)
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(resetResumePosition).not.toHaveBeenCalled()

    execute.mockClear()
    await deleteImportedProductsWithProgress({ container, progressJobId: 'job-2', scope: SCOPE })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith('catalog.products.delete', expect.objectContaining({
      input: { body: { id: 'survivor' } },
    }))
    expect(findWithDecryption).toHaveBeenLastCalledWith(em, expect.anything(), expect.objectContaining({
      organizationId: SCOPE.organizationId,
      tenantId: SCOPE.tenantId,
      deletedAt: null,
      $or: [{ metadata: { source: 'akeneo' } }, { id: { $in: ['survivor', 'deleted'] } }],
    }), expect.anything(), SCOPE)
    expect(resetResumePosition).toHaveBeenCalledTimes(1)
  })

  it('finishes cleanup after a lost final acknowledgement and an interrupted cursor reset', async () => {
    const { container, em, resetResumePosition, execute, liveIds } = buildHarness(['last'])
    execute.mockImplementationOnce(async () => {
      liveIds.clear()
      throw new Error('lost acknowledgement')
    })
    const run = () => deleteImportedProductsWithProgress({ container, progressJobId: 'job-1', scope: SCOPE })
    await expect(run()).resolves.toMatchObject({ skippedProductCount: 1 })
    expect(em.nativeDelete).not.toHaveBeenCalled()
    resetResumePosition.mockRejectedValueOnce(new Error('interrupted reset'))
    await expect(run()).rejects.toThrow('interrupted reset')
    expect(em.nativeDelete).not.toHaveBeenCalledWith(SyncExternalIdMapping, expect.anything())
    await expect(run()).resolves.toMatchObject({ requestedProductCount: 0 })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(resetResumePosition).toHaveBeenCalledTimes(2)
    expect(em.nativeDelete).toHaveBeenLastCalledWith(SyncExternalIdMapping, expect.objectContaining({
      organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId, integrationId: 'sync_akeneo',
    }))
  })

  it('does not reset anything when there was nothing imported to delete', async () => {
    const { container, em, resetResumePosition } = buildHarness([])

    await deleteImportedProductsWithProgress({ container, progressJobId: 'job-1', scope: SCOPE })

    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(resetResumePosition).not.toHaveBeenCalled()
  })
})
