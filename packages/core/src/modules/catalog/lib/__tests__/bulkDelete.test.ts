const mockInvalidateCrudCache = jest.fn().mockResolvedValue(undefined)

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: mockInvalidateCrudCache,
}))

jest.mock('@open-mercato/queue', () => ({
  createQueue: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrl: jest.fn(),
}))

import type { AwilixContainer } from 'awilix'
import { getCurrentCacheTenant } from '@open-mercato/cache'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { deleteCatalogProductsWithProgress } from '../bulkDelete'
import { PRODUCT_DELETE_NOT_FOUND } from '../productDeleteNotFound'

const progressScope = { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' }

function buildContainer(execute: jest.Mock) {
  const progressService = {
    startJob: jest.fn().mockResolvedValue({ status: 'running', processedCount: 0 }),
    isCancellationRequested: jest.fn().mockResolvedValue(false),
    markCancelled: jest.fn().mockResolvedValue(undefined),
    updateProgress: jest.fn().mockResolvedValue({ status: 'running' }),
    completeJob: jest.fn().mockResolvedValue(undefined),
    failJob: jest.fn().mockResolvedValue(undefined),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'commandBus') return { execute }
      if (name === 'progressService') return progressService
      return undefined
    }),
  } as unknown as AwilixContainer
  return { container, progressService }
}

describe('deleteCatalogProductsWithProgress', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('preserves API-key auth metadata so bulk-deleted products remain undoable by the API key (#7010)', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-1' } })
    const { container } = buildContainer(execute)
    const keyUuid = '11111111-1111-4111-8111-111111111111'

    await deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-api-key',
      ids: ['prod-1'],
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: `api_key:${keyUuid}`,
      },
    })

    expect(execute).toHaveBeenCalledWith('catalog.products.delete', {
      input: { body: { id: 'prod-1' } },
      ctx: expect.objectContaining({
        auth: expect.objectContaining({
          sub: `api_key:${keyUuid}`,
          isApiKey: true,
          keyId: keyUuid,
        }),
      }),
    })
    expect(execute.mock.calls[0][1].skipCacheInvalidation).toBeUndefined()
  })

  it('invalidates prices from completed deletions when a later deletion fails', async () => {
    const failure = new Error('[internal] Product deletion failed')
    const execute = jest.fn()
      .mockResolvedValueOnce({ result: { productId: 'prod-1' } })
      .mockRejectedValueOnce(failure)
    const { container, progressService } = buildContainer(execute)

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-partial',
      ids: ['prod-1', 'prod-2'],
      scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' },
    })).rejects.toBe(failure)

    expect(mockInvalidateCrudCache).toHaveBeenCalledTimes(1)
    expect(mockInvalidateCrudCache).toHaveBeenCalledWith(
      container,
      'catalog.product',
      { organizationId: 'org-1', tenantId: 'tenant-1' },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('invalidates the product and price caches after the bulk delete finishes', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-1' } })
    const { container, progressService } = buildContainer(execute)

    await deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-1',
      ids: ['prod-1', 'prod-2'],
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
      },
    })

    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenNthCalledWith(1, 'catalog.products.delete', {
      input: { body: { id: 'prod-1' } },
      ctx: expect.objectContaining({
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }),
    })
    expect(execute).toHaveBeenNthCalledWith(2, 'catalog.products.delete', {
      input: { body: { id: 'prod-2' } },
      ctx: expect.objectContaining({
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }),
    })
    expect(mockInvalidateCrudCache).toHaveBeenCalledTimes(1)
    expect(mockInvalidateCrudCache).toHaveBeenNthCalledWith(
      1,
      container,
      'catalog.product',
      {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )
    expect(progressService.completeJob).toHaveBeenCalledWith(
      'job-1',
      { resultSummary: { affectedCount: 2 } },
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
      },
    )
  })

  it('invokes command execution and cache invalidation inside the correct cache tenant scope so tag deletes match stored entries', async () => {
    const observedCommandTenants: Array<string | null> = []
    const execute = jest.fn(async () => {
      observedCommandTenants.push(getCurrentCacheTenant())
      return { result: { productId: 'prod-1' } }
    })
    const { container } = buildContainer(execute)

    const observedTenants: Array<string | null> = []
    mockInvalidateCrudCache.mockImplementationOnce(async () => {
      observedTenants.push(getCurrentCacheTenant())
    })

    await deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-2',
      ids: ['prod-1'],
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
      },
    })

    expect(observedCommandTenants).toEqual(['tenant-1'])
    expect(mockInvalidateCrudCache).toHaveBeenCalledTimes(1)
    expect(observedTenants).toEqual(['tenant-1'])
  })

  it('resumes after the third deletion fails and completes the original selection', async () => {
    const ids = ['prod-1', 'prod-2', 'prod-3']
    const remainingIds = new Set(ids)
    const transientError = new Error('Temporary delete failure')
    let failThirdDelete = true
    const execute = jest.fn(async (_command: string, { input }: { input: { body: { id: string } } }) => {
      const { id } = input.body
      if (id === 'prod-3' && failThirdDelete) {
        failThirdDelete = false
        throw transientError
      }
      if (!remainingIds.delete(id)) throw new Error('A checkpointed product was replayed')
      return { result: { productId: id } }
    })
    const { container, progressService } = buildContainer(execute)
    const params = { container, progressJobId: 'job-retry', ids, scope: progressScope }

    await expect(deleteCatalogProductsWithProgress(params)).rejects.toBe(transientError)
    expect(Array.from(remainingIds)).toEqual(['prod-3'])
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledWith(
      'job-retry', { errorMessage: transientError.message, resultSummary: { affectedCount: 2 } }, progressScope,
    )

    expect(mockInvalidateCrudCache).toHaveBeenCalledWith(
      container,
      'catalog.product',
      { organizationId: 'org-1', tenantId: 'tenant-1' },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )

    execute.mockClear()
    progressService.updateProgress.mockClear()
    mockInvalidateCrudCache.mockClear()
    const [, failedAttempt] = progressService.failJob.mock.calls[0]
    progressService.startJob.mockResolvedValueOnce({
      status: 'running',
      processedCount: 1,
      resultSummary: failedAttempt.resultSummary,
    })

    await expect(deleteCatalogProductsWithProgress(params)).resolves.toEqual({ affectedCount: 3 })
    expect(execute.mock.calls.map(([, { input }]) => input.body.id)).toEqual(['prod-3'])
    expect(Array.from(remainingIds)).toEqual([])
    expect(progressService.updateProgress.mock.calls.map(([, update]) => update.processedCount)).toEqual([2, 3])
    expect(mockInvalidateCrudCache.mock.calls.map(([, , identifiers]) => identifiers.id)).toEqual(ids.slice(0, 2))
    expect(progressService.completeJob).toHaveBeenCalledWith(
      'job-retry', { resultSummary: { affectedCount: 3 } }, progressScope,
    )
  })

  it('counts an uncheckpointed deletion and still processes live products when the displayed count is ahead', async () => {
    const alreadyDeleted = new CrudHttpError(404, 'Catalog product not found', { cause: PRODUCT_DELETE_NOT_FOUND })
    const execute = jest.fn().mockRejectedValueOnce(alreadyDeleted).mockResolvedValueOnce({
      result: { productId: 'prod-2' },
    })
    const { container, progressService } = buildContainer(execute)
    progressService.startJob.mockResolvedValueOnce({ status: 'running', processedCount: 2 })

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-redelivery',
      ids: ['prod-1', 'prod-2'],
      scope: progressScope,
    })).resolves.toEqual({ affectedCount: 2 })

    expect(execute.mock.calls.map(([, { input }]) => input.body.id)).toEqual(['prod-1', 'prod-2'])
    expect(progressService.updateProgress.mock.calls.map(([, update]) => update.processedCount)).toEqual([0, 1, 2])
    expect(progressService.failJob).not.toHaveBeenCalled()
  })

  it('fails and retains the checkpoint when the command returns an unrelated 404', async () => {
    const missingDependency = new CrudHttpError(404, 'Related resource not found')
    const execute = jest.fn().mockRejectedValueOnce(missingDependency)
    const { container, progressService } = buildContainer(execute)

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-missing-dependency',
      ids: ['prod-1'],
      scope: progressScope,
    })).rejects.toBe(missingDependency)

    expect(progressService.failJob).toHaveBeenCalledWith(
      'job-missing-dependency', { errorMessage: missingDependency.message, resultSummary: { affectedCount: 0 } }, progressScope,
    )
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('leaves completion to a retry when progress has already been marked failed', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-1' } })
    const { container, progressService } = buildContainer(execute)
    progressService.updateProgress.mockResolvedValueOnce({ status: 'running' }).mockResolvedValueOnce({ status: 'failed' })

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-failed',
      ids: ['prod-1', 'prod-2'],
      scope: progressScope,
    })).rejects.toThrow('Catalog bulk delete lost its running progress job')

    expect(execute).toHaveBeenCalledTimes(1)
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it.each([
    ['completed', 3],
    ['cancelled', 1],
    ['failed', 0],
  ])('does no work when a %s job is delivered again', async (status, processedCount) => {
    const execute = jest.fn()
    const { container, progressService } = buildContainer(execute)
    progressService.startJob.mockResolvedValueOnce({ status, processedCount })

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-terminal',
      ids: ['prod-1', 'prod-2', 'prod-3'],
      scope: progressScope,
    })).resolves.toEqual({ affectedCount: processedCount })

    expect(execute).not.toHaveBeenCalled()
    expect(progressService.updateProgress).not.toHaveBeenCalled()
    expect(mockInvalidateCrudCache).not.toHaveBeenCalled()
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.markCancelled).not.toHaveBeenCalled()
  })

  it('stops between rows when cancellation is requested and invalidates the processed prefix', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-1' } })
    const { container, progressService } = buildContainer(execute)
    progressService.isCancellationRequested.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-cancel',
      ids: ['prod-1', 'prod-2'],
      scope: progressScope,
    })).resolves.toEqual({ affectedCount: 1 })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(progressService.isCancellationRequested).toHaveBeenCalledWith('job-cancel', 'tenant-1', 'org-1')
    expect(mockInvalidateCrudCache).toHaveBeenCalledWith(
      container,
      'catalog.product',
      { organizationId: 'org-1', tenantId: 'tenant-1' },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.markCancelled).toHaveBeenCalledWith('job-cancel', progressScope)
  })

  it('runs the delete command with an actor bound to the job tenant so tenant scope is enforced', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-1' } })
    const { container } = buildContainer(execute)

    await deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-3',
      ids: ['prod-1'],
      scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' },
    })

    const ctx = execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.auth).toEqual(
      expect.objectContaining({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
        isSuperAdmin: false,
      }),
    )
    expect(ctx.organizationScope).toEqual(
      expect.objectContaining({ allowedIds: ['org-1'], tenantId: 'tenant-1' }),
    )
  })

  it('builds a command context that rejects products from another tenant even when the organization id matches', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-1' } })
    const { container } = buildContainer(execute)

    await deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-4',
      ids: ['prod-1'],
      scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' },
    })

    const ctx = execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(() => ensureTenantScope(ctx, 'tenant-1')).not.toThrow()
    expect(() => ensureOrganizationScope(ctx, 'org-1')).not.toThrow()
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(
      expect.objectContaining({ status: 404 }),
    )
  })

  it('deletes parent and child organization products within the resolved scope and invalidates each deleted product org (#7927)', async () => {
    const execute = jest.fn()
      .mockResolvedValueOnce({ result: { productId: 'prod-parent' }, logEntry: { organizationId: 'org-parent' } })
      .mockResolvedValueOnce({ result: { productId: 'prod-child' }, logEntry: { organizationId: 'org-child' } })
    const { container, progressService } = buildContainer(execute)
    const scope = {
      organizationId: 'org-parent',
      organizationIds: ['  org-parent  ', 'org-child', 'org-parent', '  '],
      tenantId: 'tenant-1',
      userId: 'user-1',
    }

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-hierarchy',
      ids: ['prod-parent', 'prod-child'],
      scope,
    })).resolves.toEqual({ affectedCount: 2 })

    const ctx = execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.auth).toEqual(expect.objectContaining({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-parent',
      isSuperAdmin: false,
    }))
    expect(ctx.organizationScope).toEqual({
      selectedId: 'org-parent',
      filterIds: ['org-parent', 'org-child'],
      allowedIds: ['org-parent', 'org-child'],
      tenantId: 'tenant-1',
    })
    expect(() => ensureOrganizationScope(ctx, 'org-parent')).not.toThrow()
    expect(() => ensureOrganizationScope(ctx, 'org-child')).not.toThrow()
    expect(() => ensureOrganizationScope(ctx, 'org-other')).toThrow(expect.objectContaining({ status: 403 }))
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(expect.objectContaining({ status: 404 }))
    expect(progressService.isCancellationRequested).toHaveBeenCalledWith(
      'job-hierarchy',
      'tenant-1',
      'org-parent',
      ['org-parent', 'org-child'],
    )
    expect(mockInvalidateCrudCache).toHaveBeenNthCalledWith(
      1,
      container,
      'catalog.product',
      { organizationId: 'org-parent', tenantId: 'tenant-1' },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )
    expect(mockInvalidateCrudCache).toHaveBeenNthCalledWith(
      2,
      container,
      'catalog.product',
      { organizationId: 'org-child', tenantId: 'tenant-1' },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )
  })

  it('supports tenant-wide All organizations scope without enabling isSuperAdmin and still fails progress on error (#7927)', async () => {
    const failure = new Error('boom')
    const execute = jest.fn()
      .mockResolvedValueOnce({ result: { productId: 'prod-a' }, logEntry: { organizationId: 'org-a' } })
      .mockRejectedValueOnce(failure)
    const { container, progressService } = buildContainer(execute)
    const scope = {
      organizationId: null,
      organizationIds: null,
      tenantId: 'tenant-1',
      userId: 'superadmin-1',
    }

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-all-orgs',
      ids: ['prod-a', 'prod-b'],
      scope,
    })).rejects.toBe(failure)

    const ctx = execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.auth).toEqual(expect.objectContaining({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: null,
      isSuperAdmin: false,
    }))
    expect(ctx.organizationScope).toEqual({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-1',
    })
    expect(() => ensureOrganizationScope(ctx, 'org-a')).not.toThrow()
    expect(() => ensureOrganizationScope(ctx, 'org-b')).not.toThrow()
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(expect.objectContaining({ status: 404 }))
    expect(mockInvalidateCrudCache).toHaveBeenCalledWith(
      container,
      'catalog.product',
      { organizationId: 'org-a', tenantId: 'tenant-1' },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )
    expect(progressService.failJob).toHaveBeenCalledWith(
      'job-all-orgs',
      { errorMessage: 'boom', resultSummary: { affectedCount: 1 } },
      scope,
    )
  })

  it('flushes collection tags for all scoped orgs when logEntry.organizationId is absent (#7927)', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-child' } })
    const { container } = buildContainer(execute)

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-missing-log-org',
      ids: ['prod-child'],
      scope: {
        organizationId: 'org-parent',
        organizationIds: ['org-parent', 'org-child'],
        tenantId: 'tenant-1',
        userId: 'user-1',
      },
    })).resolves.toEqual({ affectedCount: 1 })

    expect(mockInvalidateCrudCache).toHaveBeenNthCalledWith(
      1,
      container,
      'catalog.product',
      { organizationId: 'org-parent', tenantId: 'tenant-1' },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )
    expect(mockInvalidateCrudCache).toHaveBeenNthCalledWith(
      2,
      container,
      'catalog.product',
      { organizationId: 'org-child', tenantId: 'tenant-1' },
      'tenant-1',
      'bulk-delete:catalog.products',
      ['catalog.products', 'catalog.price'],
    )
  })

  it('refuses before starting when organizationIds normalizes to empty (#7927)', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-1' } })
    const { container, progressService } = buildContainer(execute)

    await expect(deleteCatalogProductsWithProgress({
      container,
      progressJobId: 'job-blank-orgs',
      ids: ['prod-1'],
      scope: {
        organizationId: 'org-outside',
        organizationIds: ['  '],
        tenantId: 'tenant-1',
        userId: 'user-1',
      },
    })).rejects.toThrow('[internal] Catalog bulk delete requires tenant, organization and user scope')

    expect(execute).not.toHaveBeenCalled()
    expect(progressService.startJob).not.toHaveBeenCalled()
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.failJob).not.toHaveBeenCalled()
  })

  it.each([
    ['tenant', { organizationId: 'org-1', tenantId: '', userId: 'user-1' }],
    ['organization', { organizationId: '', tenantId: 'tenant-1', userId: 'user-1' }],
    ['whitespace organization', { organizationId: '   ', tenantId: 'tenant-1', userId: 'user-1' }],
    ['user', { organizationId: 'org-1', tenantId: 'tenant-1', userId: null }],
  ])('refuses to delete anything when the job payload has no %s scope', async (_label, scope) => {
    const execute = jest.fn().mockResolvedValue({ result: { productId: 'prod-1' } })
    const { container, progressService } = buildContainer(execute)

    await expect(
      deleteCatalogProductsWithProgress({
        container,
        progressJobId: 'job-5',
        ids: ['prod-1'],
        scope,
      }),
    ).rejects.toThrow('[internal] Catalog bulk delete requires tenant, organization and user scope')
    expect(execute).not.toHaveBeenCalled()
    expect(progressService.startJob).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledTimes(scope.tenantId.trim() && scope.organizationId.trim() ? 1 : 0)
  })
})
