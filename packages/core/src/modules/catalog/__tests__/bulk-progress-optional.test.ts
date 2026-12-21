const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const progressJobId = '44444444-4444-4444-8444-444444444444'
const productId = '55555555-5555-4555-8555-555555555555'

const createJobMock = jest.fn()
const enqueueMock = jest.fn()
const runGuardsMock = jest.fn()
let progressEnabled = true

const progressService = {
  createJob: (...args: unknown[]) => createJobMock(...args),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'progressService') {
      if (!progressEnabled) throw new Error('AwilixResolutionError: Could not resolve progressService')
      return progressService
    }
    if (name === 'commandBus' || name === 'em') return {}
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ tenantId, sub: userId, orgId: organizationId })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: organizationId, selectionRejected: false })),
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => organizationId),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => `${key}|${fallback ?? ''}`,
  })),
}))
jest.mock('../lib/bulkCreateMutationGuards', () => ({
  runBulkCreateMutationGuards: (...args: unknown[]) => runGuardsMock(...args),
}))
jest.mock('../lib/catalogQueue', () => ({
  getCatalogQueue: jest.fn(() => ({ enqueue: (...args: unknown[]) => enqueueMock(...args) })),
}))

import { POST as postProductsBulkCreate } from '../api/products/bulk-create/route'
import { POST as postCategoriesBulkCreate } from '../api/categories/bulk-create/route'
import { POST as postBulkDelete } from '../api/bulk-delete/route'
import { CATALOG_PRODUCT_BULK_CREATE_JOB_TYPE, createCatalogProductsWithProgress } from '../lib/bulkCreateProducts'
import { createCatalogCategoriesWithProgress } from '../lib/bulkCreateCategories'
import { deleteCatalogProductsWithProgress } from '../lib/bulkDelete'
import { categorizeProductsWithProgress } from '../lib/aiCategorization/bulkCategorize'
import {
  requireCatalogProgressService,
  resolveCatalogProgressService,
} from '../lib/bulkProgress'
import { CATALOG_BULK_ENQUEUE_TIMEOUT_MS } from '../lib/enqueueBulkJob'

const makeRequest = (path: string, body: unknown) =>
  new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

const routes = [
  {
    name: 'products bulk-create',
    call: () => postProductsBulkCreate(makeRequest('/api/catalog/products/bulk-create', { items: [{ title: 'Shirt' }] })),
    jobType: CATALOG_PRODUCT_BULK_CREATE_JOB_TYPE,
  },
  {
    name: 'categories bulk-create',
    call: () => postCategoriesBulkCreate(makeRequest('/api/catalog/categories/bulk-create', { items: [{ name: 'Shirts' }] })),
  },
  {
    name: 'bulk-delete',
    call: () => postBulkDelete(makeRequest('/api/catalog/bulk-delete', { confirm: true, ids: [productId], scope: 'selected' })),
  },
]

const scope = { tenantId, organizationId, userId }

describe('catalog bulk operations when the progress module is optional (#9610)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    progressEnabled = true
    runGuardsMock.mockResolvedValue({ ok: true })
    createJobMock.mockResolvedValue({ id: progressJobId })
    enqueueMock.mockResolvedValue('queued')
  })

  describe('progress service resolution helpers', () => {
    it('returns the service when progress is enabled', () => {
      expect(resolveCatalogProgressService(container)).toBe(progressService)
      expect(requireCatalogProgressService(container, 'product bulk create')).toBe(progressService)
    })

    it('returns undefined or throws a descriptive internal error when progress is disabled', () => {
      progressEnabled = false
      expect(resolveCatalogProgressService(container)).toBeUndefined()
      expect(() => requireCatalogProgressService(container, 'product bulk create')).toThrow(
        '[internal] Catalog product bulk create requires the progress module, which is not enabled',
      )
    })
  })

  describe.each(routes)('POST $name', ({ call, jobType }) => {
    it('queues the job with a progress job id when progress is enabled', async () => {
      const response = await call()
      expect(response.status).toBe(202)
      await expect(response.json()).resolves.toMatchObject({ ok: true, progressJobId })
      expect(createJobMock).toHaveBeenCalledTimes(1)
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({ progressJobId }),
        { timeoutMs: CATALOG_BULK_ENQUEUE_TIMEOUT_MS, ...(jobType ? { jobType } : {}) },
      )
    })

    it('returns a translated 503 with the existing response shape when progress is disabled', async () => {
      progressEnabled = false
      const response = await call()
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toEqual({
        ok: false,
        progressJobId: null,
        message: expect.stringContaining('catalog.bulk.errors.progressUnavailable'),
      })
      expect(enqueueMock).not.toHaveBeenCalled()
      expect(runGuardsMock).not.toHaveBeenCalled()
    })
  })

  describe('bulk job libraries keep their signatures and fail descriptively without progress', () => {
    beforeEach(() => {
      progressEnabled = false
    })

    it('createCatalogProductsWithProgress', async () => {
      await expect(
        createCatalogProductsWithProgress({ container: container as never, progressJobId, items: [], scope }),
      ).rejects.toThrow('[internal] Catalog product bulk create requires the progress module')
    })

    it('createCatalogCategoriesWithProgress', async () => {
      await expect(
        createCatalogCategoriesWithProgress({ container: container as never, progressJobId, items: [], scope }),
      ).rejects.toThrow('[internal] Catalog category bulk create requires the progress module')
    })

    it('deleteCatalogProductsWithProgress', async () => {
      await expect(
        deleteCatalogProductsWithProgress({ container: container as never, progressJobId, ids: [productId], scope }),
      ).rejects.toThrow('[internal] Catalog product bulk delete requires the progress module')
    })

    it('categorizeProductsWithProgress', async () => {
      await expect(
        categorizeProductsWithProgress({ container: container as never, progressJobId, ids: [productId], scope }),
      ).rejects.toThrow('[internal] Catalog product AI categorization requires the progress module')
    })
  })
})
