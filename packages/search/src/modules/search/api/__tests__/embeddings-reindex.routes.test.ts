const mockGetAuthFromRequest = jest.fn()
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

const mockCreateRequestContainer = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../lib/embedding-config', () => ({
  resolveEmbeddingRuntimeConfig: jest.fn().mockResolvedValue({ config: null, source: 'env' }),
}))

const mockResolveOrganizationScope = jest.fn(async ({ tenantId }) => ({
  tenantId, selectedId: null, filterIds: null, allowedIds: null,
}))
const mockResolveFeatureScope = jest.fn().mockResolvedValue(null)
const mockAuthorizedOrganization = jest.fn(async ({ auth }) => auth.orgId)
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (options: unknown) => mockAuthorizedOrganization(options),
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScope(...args),
  resolveFeatureScopedOrganizationIds: (...args: unknown[]) => mockResolveFeatureScope(...args),
}))

const mockRecordIndexerLog = jest.fn().mockResolvedValue(undefined)
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: (...args: unknown[]) => mockRecordIndexerLog(...args),
}))

let activeGeneration = 'reindexing:active'
let mockTransactionDepth = 0
const mockSetReindexLockTotal = jest.fn(async (_db, _tenantId, _type, totalCount) => ({ totalCount, processedCount: 0 }))
const mockGetReindexLockStatus = jest.fn().mockResolvedValue(null)
const mockAcquireReindexLock = jest.fn().mockResolvedValue({ acquired: true })
const mockClearReindexLock = jest.fn().mockResolvedValue(undefined)
jest.mock('../../lib/reindex-lock', () => ({
  ...jest.requireActual('../../lib/reindex-lock'),
  withReindexTransaction: async (em, _tenantId, _type, callback) => {
    mockTransactionDepth += 1
    try { return await callback(em) } finally { mockTransactionDepth -= 1 }
  },
  getActiveReindexLock: async () => activeGeneration,
  setReindexLockTotal: (...args: unknown[]) => mockSetReindexLockTotal(...args),
  updateReindexProgress: async () => ({ processedCount: 0, totalCount: null }),
  getReindexLockStatus: (...args: unknown[]) => mockGetReindexLockStatus(...args),
  acquireReindexLock: (...args: unknown[]) => mockAcquireReindexLock(...args),
  clearReindexLock: (...args: unknown[]) => mockClearReindexLock(...args),
}))

const mockStartReindexProgressJob = jest.fn().mockResolvedValue('progress-1')
const mockCompleteReindexProgress = jest.fn().mockResolvedValue(undefined)
const mockFailReindexProgress = jest.fn().mockResolvedValue(undefined)
const mockCancelReindexProgress = jest.fn().mockResolvedValue(undefined)
jest.mock('../../lib/reindex-progress', () => ({
  findActiveReindexProgressJob: async () => ({ id: 'progress-1' }),
  startReindexProgressJob: (...args: unknown[]) => mockStartReindexProgressJob(...args),
  completeReindexProgress: (...args: unknown[]) => mockCompleteReindexProgress(...args),
  failReindexProgress: (...args: unknown[]) => mockFailReindexProgress(...args),
  cancelReindexProgress: (...args: unknown[]) => mockCancelReindexProgress(...args),
}))

import { UnsafeOllamaBaseUrlError } from '../../../../vector/lib/ollama-url-safety'
import { resolveEmbeddingRuntimeConfig } from '../../lib/embedding-config'
import { POST as vectorReindexPost } from '../embeddings/reindex/route'
import { POST as vectorReindexCancelPost } from '../embeddings/reindex/cancel/route'

describe('POST /api/search/embeddings/reindex', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockAcquireReindexLock.mockImplementation(async (_db, { generation }) => { activeGeneration = generation; return { acquired: true } })
  })

  test.each([vectorReindexPost, vectorReindexCancelPost])('rejects inaccessible and ambiguous organization selections before touching locks', async (post) => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant', sub: 'user', orgId: null })
    const removeQueuedJobsByScope = jest.fn()
    const services: Record<string, unknown> = {
      em: { getKysely: () => ({}) }, rbacService: {}, vectorIndexQueue: { removeQueuedJobsByScope },
    }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name] })
    mockResolveOrganizationScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: 'outside', filterIds: ['outside'] })
    mockResolveFeatureScope.mockResolvedValueOnce([])
    mockResolveOrganizationScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: null, filterIds: ['first', 'second'] })
    const request = new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST' })
    expect((await post(request.clone())).status).toBe(403)
    expect((await post(request)).status).toBe(403)
    expect(mockResolveFeatureScope).toHaveBeenCalledWith(expect.objectContaining({ requiredFeatures: ['search.embeddings.manage'] }))
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(removeQueuedJobsByScope).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
  })

  test('honors a superadmin selected organization instead of rejecting its JWT home mismatch', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant', orgId: 'home', sub: 'user', isSuperAdmin: true })
    mockResolveOrganizationScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: 'selected', filterIds: null, allowedIds: null })
    mockGetReindexLockStatus.mockResolvedValueOnce({ type: 'vector', organizationId: 'selected', startedAt: new Date().toISOString() })
    const services: Record<string, unknown> = { em: { getKysely: () => ({}) }, rbacService: {} }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name], dispose: jest.fn() })
    const response = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST' }))
    expect(response.status).toBe(409)
    expect(mockGetReindexLockStatus).toHaveBeenCalled()
  })

  test('does not disclose another organization’s progress in lock conflicts', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant', orgId: 'home', sub: 'user' })
    mockResolveOrganizationScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: 'selected', filterIds: ['selected'] })
    mockAuthorizedOrganization.mockResolvedValueOnce('selected')
    mockGetReindexLockStatus.mockResolvedValueOnce({
      type: 'vector', organizationId: 'other', startedAt: new Date().toISOString(), processedCount: 7, totalCount: 13,
    })
    const services: Record<string, unknown> = { em: { getKysely: () => ({}) }, rbacService: {} }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name] })
    const response = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST' }))
    expect(response.status).toBe(409)
    expect(await response.json()).not.toHaveProperty('lock')
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
  })

  test.each([1, 2])('reconciles an early worker with %i total batches and waits only for remaining work', async (totalCount) => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant', orgId: 'org', sub: 'user' })
    const updateProgress = jest.fn()
    const reindexAllToVector = jest.fn(async ({ run }) => {
      expect(mockStartReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ generation: run.generation }))
      await run.enqueue(async (batchIndex: number) => {
        expect(batchIndex).toBe(0)
        mockSetReindexLockTotal.mockResolvedValueOnce({ processedCount: 1, totalCount })
      })
      expect(mockClearReindexLock).not.toHaveBeenCalled()
      return { success: true, entitiesProcessed: 1, recordsIndexed: totalCount, jobsEnqueued: totalCount, errors: [] }
    })
    const dependencies: Record<string, unknown> = {
      rbacService: {}, progressService: { updateProgress }, em: { getKysely: () => ({}) }, searchIndexer: { reindexAllToVector },
    }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => dependencies[name] })
    const response = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST' }))
    expect(response.status).toBe(200)
    expect(updateProgress).toHaveBeenCalledWith('progress-1', { processedCount: 1, totalCount }, expect.anything())
    expect(mockCompleteReindexProgress).toHaveBeenCalledTimes(totalCount === 1 ? 1 : 0)
    expect(mockClearReindexLock).toHaveBeenCalledTimes(totalCount === 1 ? 1 : 0)
  })

  test('serializes the failed-progress write with concurrent cancellation', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant', orgId: 'org', sub: 'user' })
    const indexer = { reindexEntityToVector: jest.fn().mockRejectedValue(new Error('index unavailable')) }
    const services: Record<string, unknown> = {
      em: { getKysely: () => ({}) }, rbacService: {}, searchIndexer: indexer,
      progressService: { updateProgress: jest.fn() },
    }
    mockResolveOrganizationScope.mockResolvedValueOnce({ tenantId: 'tenant', selectedId: 'org', filterIds: ['org'] })
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name], dispose: jest.fn() })
    mockFailReindexProgress.mockImplementationOnce(async () => { expect(mockTransactionDepth).toBe(1) })
    const response = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', {
      method: 'POST', body: JSON.stringify({ entityId: 'catalog:catalog_product_variant' }),
    }))
    expect(response.status).toBe(500)
    expect(mockFailReindexProgress).toHaveBeenCalledTimes(1)
    expect(mockTransactionDepth).toBe(0)
  })

  test('uses the selected organization for indexing, progress, and lock cleanup when no jobs are queued', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      tenantId: 'tenant-123',
      orgId: 'home',
      sub: 'user-789',
    })
    mockResolveOrganizationScope.mockResolvedValueOnce({ tenantId: 'tenant-123', selectedId: 'org-456', filterIds: ['org-456'] })
    mockAuthorizedOrganization.mockResolvedValueOnce('org-456')

    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockProgressService = { updateProgress: jest.fn() }
    const mockSearchIndexer = {
      reindexEntityToVector: jest.fn().mockResolvedValue({
        success: true,
        entitiesProcessed: 1,
        recordsIndexed: 0,
        recordsDropped: 0,
        jobsEnqueued: 0,
        errors: [],
      }),
    }
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return mockEm
        if (name === 'rbacService') return {}
        if (name === 'progressService') return mockProgressService
        if (name === 'searchIndexer') return mockSearchIndexer
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const req = new Request('http://localhost/api/search/embeddings/reindex', {
      method: 'POST',
      body: JSON.stringify({ entityId: 'catalog:catalog_product_variant' }),
    })

    const res = await vectorReindexPost(req)
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(mockAcquireReindexLock).toHaveBeenCalledWith(mockDb, expect.objectContaining({ organizationId: 'org-456' }))
    expect(body).toEqual(expect.objectContaining({
      ok: true,
      recordsIndexed: 0,
      jobsEnqueued: 0,
      entitiesProcessed: 1,
    }))
    expect(resolveEmbeddingRuntimeConfig).toHaveBeenCalledWith(mockContainer, { defaultValue: null, scope: { tenantId: 'tenant-123' } })
    expect(mockSearchIndexer.reindexEntityToVector).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: 'catalog:catalog_product_variant',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
        useQueue: true,
      }),
    )
    expect(mockStartReindexProgressJob).toHaveBeenCalledWith(
      expect.objectContaining({
        generation: activeGeneration,
        tenantId: 'tenant-123',
        organizationId: 'org-456',
      }),
    )
    expect(mockCompleteReindexProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-123',
        organizationId: 'org-456',
        resultSummary: expect.objectContaining({
          entitiesProcessed: 1,
          recordsIndexed: 0,
          jobsEnqueued: 0,
          errors: 0,
        }),
      }),
    )
    expect(mockFailReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456', activeGeneration)
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test('does not acquire a lock when a saved destination is blocked and allows the corrected request', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant-123', orgId: 'org-456', sub: 'user-789' })
    const reindexAllToVector = jest.fn().mockResolvedValue({
      success: true, entitiesProcessed: 1, recordsIndexed: 1, jobsEnqueued: 1, errors: [],
    })
    const dispose = jest.fn()
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return { getKysely: () => ({}) }
        if (name === 'rbacService') return {}
        if (name === 'searchIndexer') return { reindexAllToVector }
        throw new Error(`[internal] Unknown service ${name}`)
      },
      dispose,
    })
    jest.mocked(resolveEmbeddingRuntimeConfig).mockRejectedValueOnce(new UnsafeOllamaBaseUrlError('operator_not_allowed'))

    const createRequest = () => new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST' })
    const blocked = await vectorReindexPost(createRequest())
    expect(blocked.status).toBe(400)
    expect(await blocked.json()).toMatchObject({ reason: 'operator_not_allowed' })
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(reindexAllToVector).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledTimes(1)

    const corrected = await vectorReindexPost(createRequest())
    expect(corrected.status).toBe(200)
    expect(mockAcquireReindexLock).toHaveBeenCalledTimes(1)
    expect(reindexAllToVector).toHaveBeenCalledTimes(1)
  })

  test('cancel removes only current tenant and selected organization vector queue jobs', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      tenantId: 'tenant-123',
      orgId: 'home',
      sub: 'user-789',
    })
    mockResolveOrganizationScope.mockResolvedValueOnce({ tenantId: 'tenant-123', selectedId: 'org-456', filterIds: ['org-456'] })
    mockAuthorizedOrganization.mockResolvedValueOnce('org-456')

    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockProgressService = { updateProgress: jest.fn() }
    const mockQueue = {
      getJobCounts: jest.fn().mockResolvedValue({ waiting: 3, active: 1, completed: 0, failed: 0 }),
      clear: jest.fn().mockResolvedValue({ removed: 4 }),
      removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 2 }),
    }
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return mockEm
        if (name === 'rbacService') return {}
        if (name === 'progressService') return mockProgressService
        if (name === 'vectorIndexQueue') return mockQueue
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await vectorReindexCancelPost(new Request(
      'http://localhost/api/search/embeddings/reindex/cancel',
      { method: 'POST' },
    ))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, jobsRemoved: 2 })
    expect(mockQueue.removeQueuedJobsByScope).toHaveBeenCalledWith({
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      jobTypes: ['batch-index'],
    })
    expect(mockQueue.clear).not.toHaveBeenCalled()
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456', activeGeneration)
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
      em: mockEm,
      progressService: mockProgressService,
      type: 'vector',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      userId: 'user-789',
    }))
    expect(mockRecordIndexerLog).toHaveBeenCalledWith(
      { em: mockEm },
      expect.objectContaining({
        source: 'vector',
        details: { jobsRemoved: 2 },
        tenantId: 'tenant-123',
        organizationId: 'org-456',
      }),
    )
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test('cancels the queued run and starts the next generation with a fresh zero count', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant', orgId: 'org', sub: 'user' })
    const updateProgress = jest.fn()
    const services: Record<string, unknown> = {
      rbacService: {},
      progressService: { updateProgress },
      em: { getKysely: () => ({}) },
      vectorIndexQueue: { removeQueuedJobsByScope: async () => ({ removed: 1 }) },
      searchIndexer: { reindexAllToVector: async () => ({
        success: true, entitiesProcessed: 1, recordsIndexed: 4, jobsEnqueued: 2, errors: [],
      }) },
    }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name] })
    mockStartReindexProgressJob.mockResolvedValueOnce('progress-1').mockResolvedValueOnce('progress-2')
    mockSetReindexLockTotal.mockResolvedValueOnce({ processedCount: 2, totalCount: 4 })
    const start = () => vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST' }))
    expect((await start()).status).toBe(200)
    const cancelledGeneration = activeGeneration
    const cancelled = await vectorReindexCancelPost(new Request('http://localhost/api/search/embeddings/reindex/cancel', { method: 'POST' }))
    expect(cancelled.status).toBe(200)
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ progressJobId: 'progress-1' }))
    expect((await start()).status).toBe(200)
    expect(activeGeneration).not.toBe(cancelledGeneration)
    expect(updateProgress).toHaveBeenLastCalledWith('progress-2', { processedCount: 0, totalCount: 4 }, expect.anything())
  })

  test('cancel fails closed when scoped vector queue removal fails', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      tenantId: 'tenant-123',
      orgId: 'org-456',
      sub: 'user-789',
    })

    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockQueue = {
      clear: jest.fn().mockResolvedValue({ removed: 4 }),
      removeQueuedJobsByScope: jest.fn().mockRejectedValue(new Error('redis unavailable')),
    }
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return mockEm
        if (name === 'rbacService') return {}
        if (name === 'progressService') return { progress: true }
        if (name === 'vectorIndexQueue') return mockQueue
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await vectorReindexCancelPost(new Request(
      'http://localhost/api/search/embeddings/reindex/cancel',
      { method: 'POST' },
    ))
    const body = await res.json()

    expect(res.status).toBe(503)
    expect(body.error).toBe('Failed to cancel queued reindex jobs.')
    expect(mockQueue.removeQueuedJobsByScope).toHaveBeenCalledWith({
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      jobTypes: ['batch-index'],
    })
    expect(mockQueue.clear).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
    expect(mockContainer.dispose).toHaveBeenCalled()
  })
})

describe('vector reindex routes for organization-less API keys', () => {
  const orgLessApiKeyAuth = { tenantId: 'tenant-123', orgId: null, sub: 'api_key:key-1', isApiKey: true }
  const emptyReindexResult = { success: true, entitiesProcessed: 1, recordsIndexed: 0, recordsDropped: 0, jobsEnqueued: 0, errors: [] }

  function makeScopedContainer(services: Record<string, unknown>) {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    return {
      mockDb,
      container: {
        resolve: jest.fn((name: string) => {
          if (name === 'em') return mockEm
          if (name === 'rbacService') return {}
          if (name in services) return services[name]
          throw new Error(`[internal] Unknown service: ${name}`)
        }),
        dispose: jest.fn().mockResolvedValue(undefined),
      },
    }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockAcquireReindexLock.mockImplementation(async (_db, { generation }) => { activeGeneration = generation; return { acquired: true } })
  })

  test('reindex scopes an org-less key to the single organization its role allows', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveFeatureScope.mockResolvedValueOnce(['org-b'])
    const reindexAllToVector = jest.fn().mockResolvedValue(emptyReindexResult)
    const { container, mockDb } = makeScopedContainer({ searchIndexer: { reindexAllToVector } })
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))

    expect(res.status).toBe(200)
    expect(mockResolveFeatureScope).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'api_key:key-1', tenantId: 'tenant-123', requiredFeatures: ['search.embeddings.manage'],
    }))
    expect(mockAcquireReindexLock).toHaveBeenCalledWith(mockDb, expect.objectContaining({ tenantId: 'tenant-123', organizationId: 'org-b' }))
    expect(reindexAllToVector).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-123', organizationId: 'org-b' }))
    expect(mockStartReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-b', userId: null }))
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-b', activeGeneration)
  })

  test.each([vectorReindexPost, vectorReindexCancelPost])('refuses a tenant-wide run for an org-less key whose role is limited to several organizations', async (post) => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveFeatureScope.mockResolvedValueOnce(['org-b', 'org-b-child'])
    const reindexAllToVector = jest.fn()
    const removeQueuedJobsByScope = jest.fn()
    const { container } = makeScopedContainer({ searchIndexer: { reindexAllToVector }, vectorIndexQueue: { removeQueuedJobsByScope } })
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await post(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))

    expect(res.status).toBe(403)
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(reindexAllToVector).not.toHaveBeenCalled()
    expect(removeQueuedJobsByScope).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalled()
  })

  test('reindex requires an organization selection for an org-less key whose role covers all organizations', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    const reindexAllToVector = jest.fn().mockResolvedValue(emptyReindexResult)
    const { container } = makeScopedContainer({ searchIndexer: { reindexAllToVector } })
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(reindexAllToVector).not.toHaveBeenCalled()
  })

  test('cancel scopes queue removal for an org-less key to the single organization its role allows', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveFeatureScope.mockResolvedValueOnce(['org-b'])
    const mockQueue = { removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 1 }) }
    const { container, mockDb } = makeScopedContainer({ vectorIndexQueue: mockQueue, progressService: { updateProgress: jest.fn() } })
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexCancelPost(new Request('http://localhost/api/search/embeddings/reindex/cancel', { method: 'POST' }))

    expect(res.status).toBe(200)
    expect(mockQueue.removeQueuedJobsByScope).toHaveBeenCalledWith({ tenantId: 'tenant-123', organizationId: 'org-b', jobTypes: ['batch-index'] })
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-b', userId: null }))
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-b', activeGeneration)
  })

  test('preserves the verified user of an acting API key in progress attribution', async () => {
    const userId = 'c5d5888b-c64f-48cc-8c68-4f89c6d693af'
    mockGetAuthFromRequest.mockResolvedValue({ ...orgLessApiKeyAuth, userId })
    mockResolveFeatureScope.mockResolvedValue(['org-b'])
    const { container } = makeScopedContainer({
      searchIndexer: { reindexAllToVector: jest.fn().mockResolvedValue(emptyReindexResult) },
      vectorIndexQueue: { removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 0 }) },
      progressService: { updateProgress: jest.fn() },
    })
    mockCreateRequestContainer.mockResolvedValue(container)

    const started = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))
    const cancelled = await vectorReindexCancelPost(new Request('http://localhost/api/search/embeddings/reindex/cancel', { method: 'POST' }))
    mockResolveFeatureScope.mockReset()
    mockResolveFeatureScope.mockResolvedValue(null)

    expect(started.status).toBe(200)
    expect(cancelled.status).toBe(200)
    expect(mockStartReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ userId }))
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ userId }))
  })
})

describe('vector reindex routes when the progress module is disabled', () => {
  const progressDisabledError = new Error("[internal] AwilixResolutionError: Could not resolve 'progressService'")

  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      tenantId: 'tenant-123',
      orgId: 'org-456',
      sub: 'user-789',
    })
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockAcquireReindexLock.mockImplementation(async (_db, { generation }) => { activeGeneration = generation; return { acquired: true } })
  })

  function makeContainer(services: Record<string, unknown>) {
    return {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'progressService') throw progressDisabledError
        if (name in services) return services[name]
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
  }

  test('reindex runs, completes without a progress service and clears the lock', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockSearchIndexer = {
      reindexEntityToVector: jest.fn().mockResolvedValue({
        success: true,
        entitiesProcessed: 1,
        recordsIndexed: 0,
        recordsDropped: 0,
        jobsEnqueued: 0,
        errors: [],
      }),
    }
    const mockContainer = makeContainer({ em: mockEm, searchIndexer: mockSearchIndexer })
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', {
      method: 'POST',
      body: JSON.stringify({ entityId: 'catalog:catalog_product_variant' }),
    }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual(expect.objectContaining({ ok: true, entitiesProcessed: 1 }))
    expect(mockAcquireReindexLock).toHaveBeenCalled()
    expect(mockSearchIndexer.reindexEntityToVector).toHaveBeenCalled()
    expect(mockStartReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockCompleteReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456', activeGeneration)
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test('queued reindex keeps the lock for the workers without a progress service', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockSearchIndexer = {
      reindexEntityToVector: jest.fn().mockResolvedValue({
        success: true,
        entitiesProcessed: 1,
        recordsIndexed: 30,
        recordsDropped: 0,
        jobsEnqueued: 3,
        errors: [],
      }),
    }
    const mockContainer = makeContainer({ em: mockEm, searchIndexer: mockSearchIndexer })
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', {
      method: 'POST',
      body: JSON.stringify({ entityId: 'catalog:catalog_product_variant' }),
    }))

    expect(res.status).toBe(200)
    expect(mockAcquireReindexLock).toHaveBeenCalled()
    expect(mockSearchIndexer.reindexEntityToVector).toHaveBeenCalled()
    expect(mockStartReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockCompleteReindexProgress).not.toHaveBeenCalled()
    expect(mockFailReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test('cancel drains the scoped queue and clears the lock without a progress service', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockQueue = {
      clear: jest.fn(),
      removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 2 }),
    }
    const mockContainer = makeContainer({ em: mockEm, vectorIndexQueue: mockQueue })
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await vectorReindexCancelPost(new Request(
      'http://localhost/api/search/embeddings/reindex/cancel',
      { method: 'POST' },
    ))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, jobsRemoved: 2 })
    expect(mockQueue.removeQueuedJobsByScope).toHaveBeenCalledWith({
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      jobTypes: ['batch-index'],
    })
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456', activeGeneration)
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockContainer.dispose).toHaveBeenCalled()
  })
})
