const mockCreateProducts = jest.fn()
const mockCreateCategories = jest.fn()
const mockDeleteProducts = jest.fn()
const mockCategorize = jest.fn()
const mockFailJob = jest.fn()
const mockWarn = jest.fn()
let progressEnabled = true

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'progressService' && progressEnabled) return { failJob: mockFailJob }
      throw new Error(`AwilixResolutionError: Could not resolve ${name}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = {
    warn: (...args: unknown[]) => mockWarn(...args),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    child: () => logger,
  }
  return { createLogger: jest.fn(() => logger) }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../../lib/bulkCreateProducts', () => ({
  ...jest.requireActual('../../lib/bulkCreateProducts'),
  createCatalogProductsWithProgress: (...args: unknown[]) => mockCreateProducts(...args),
}))
jest.mock('../../lib/bulkCreateCategories', () => ({
  ...jest.requireActual('../../lib/bulkCreateCategories'),
  createCatalogCategoriesWithProgress: (...args: unknown[]) => mockCreateCategories(...args),
}))
jest.mock('../../lib/bulkDelete', () => ({
  ...jest.requireActual('../../lib/bulkDelete'),
  deleteCatalogProductsWithProgress: (...args: unknown[]) => mockDeleteProducts(...args),
}))
jest.mock('../../lib/aiCategorization/bulkCategorize', () => ({
  ...jest.requireActual('../../lib/aiCategorization/bulkCategorize'),
  categorizeProductsWithProgress: (...args: unknown[]) => mockCategorize(...args),
}))

import handleProductBulkCreate from '../catalog-product-bulk-create'
import handleCategoryBulkCreate from '../catalog-category-bulk-create'
import handleProductBulkDelete from '../catalog-product-bulk-delete'
import handleProductAiCategorize from '../catalog-product-ai-categorize'

const scope = { tenantId: 't', organizationId: 'o', userId: 'u' }

const workers = [
  {
    name: 'catalog:product-bulk-create',
    handle: handleProductBulkCreate as (job: never, ctx: never) => Promise<void>,
    processor: mockCreateProducts,
    payload: { progressJobId: 'job-1', items: [], scope },
  },
  {
    name: 'catalog:category-bulk-create',
    handle: handleCategoryBulkCreate as (job: never, ctx: never) => Promise<void>,
    processor: mockCreateCategories,
    payload: { progressJobId: 'job-1', items: [], scope },
  },
  {
    name: 'catalog:product-bulk-delete',
    handle: handleProductBulkDelete as (job: never, ctx: never) => Promise<void>,
    processor: mockDeleteProducts,
    payload: { progressJobId: 'job-1', ids: ['p1'], scope },
  },
  {
    name: 'catalog:product-ai-categorize',
    handle: handleProductAiCategorize as (job: never, ctx: never) => Promise<void>,
    processor: mockCategorize,
    payload: { progressJobId: 'job-1', ids: ['p1'], scope },
  },
]

describe.each(workers)('$name worker with an optional progress module (#9610)', ({ name, handle, processor, payload }) => {
  const job = { id: 'q1', payload, createdAt: new Date().toISOString() } as never

  beforeEach(() => {
    jest.clearAllMocks()
    progressEnabled = true
    processor.mockResolvedValue({})
    mockFailJob.mockResolvedValue(undefined)
  })

  it('runs the processor when progress is enabled', async () => {
    await handle(job, {} as never)
    expect(processor).toHaveBeenCalledWith(expect.objectContaining({ progressJobId: 'job-1' }))
    expect(mockWarn).not.toHaveBeenCalled()
  })

  it('acknowledges the job with one warning and does not run or retry when progress is disabled', async () => {
    progressEnabled = false
    await expect(handle(job, {} as never)).resolves.toBeUndefined()
    expect(processor).not.toHaveBeenCalled()
    expect(mockFailJob).not.toHaveBeenCalled()
    expect(mockWarn).toHaveBeenCalledTimes(1)
    expect(mockWarn).toHaveBeenCalledWith(
      expect.stringContaining('progress module is not enabled'),
      { worker: name, progressJobId: 'job-1' },
    )
  })
})
