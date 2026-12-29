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

const mockRecordIndexerLog = jest.fn().mockResolvedValue(undefined)
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: (...args: unknown[]) => mockRecordIndexerLog(...args),
}))

const mockGetReindexLockStatus = jest.fn().mockResolvedValue(null)
const mockAcquireReindexLock = jest.fn().mockResolvedValue({ acquired: true })
const mockClearReindexLock = jest.fn().mockResolvedValue(undefined)
jest.mock('../../lib/reindex-lock', () => ({
  getReindexLockStatus: (...args: unknown[]) => mockGetReindexLockStatus(...args),
  acquireReindexLock: (...args: unknown[]) => mockAcquireReindexLock(...args),
  clearReindexLock: (...args: unknown[]) => mockClearReindexLock(...args),
}))

const mockEnsureReindexProgressJob = jest.fn().mockResolvedValue('progress-1')
const mockCompleteReindexProgress = jest.fn().mockResolvedValue(undefined)
const mockFailReindexProgress = jest.fn().mockResolvedValue(undefined)
const mockCancelReindexProgress = jest.fn().mockResolvedValue(undefined)
jest.mock('../../lib/reindex-progress', () => ({
  ensureReindexProgressJob: (...args: unknown[]) => mockEnsureReindexProgressJob(...args),
  completeReindexProgress: (...args: unknown[]) => mockCompleteReindexProgress(...args),
  failReindexProgress: (...args: unknown[]) => mockFailReindexProgress(...args),
  cancelReindexProgress: (...args: unknown[]) => mockCancelReindexProgress(...args),
}))

const mockResolveReindexOrganizationScope = jest.fn()
jest.mock('../../lib/reindex-scope', () => ({
  ...jest.requireActual('../../lib/reindex-scope'),
  resolveReindexOrganizationScope: (...args: unknown[]) => mockResolveReindexOrganizationScope(...args),
}))

import { UnsafeOllamaBaseUrlError } from '../../../../vector/lib/ollama-url-safety'
import { resolveEmbeddingRuntimeConfig } from '../../lib/embedding-config'
import { POST as vectorReindexPost } from '../embeddings/reindex/route'
import { POST as vectorReindexCancelPost } from '../embeddings/reindex/cancel/route'

describe('POST /api/search/embeddings/reindex', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockAcquireReindexLock.mockResolvedValue({ acquired: true })
    mockResolveReindexOrganizationScope.mockImplementation(
      async (_container: unknown, _em: unknown, _req: unknown, auth: { orgId?: string | null }) => ({
        ok: true,
        organizationIds: null,
        organizationId: auth.orgId ?? null,
        canRecreateTenantIndex: true,
      }),
    )
  })

  test('finishes progress and clears the lock when no vector jobs are queued', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      tenantId: 'tenant-123',
      orgId: 'org-456',
      sub: 'user-789',
    })

    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockProgressService = { progress: true }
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
    expect(mockEnsureReindexProgressJob).toHaveBeenCalledWith(
      expect.objectContaining({
        totalCount: 0,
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
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456')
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

  test('cancel removes only current tenant and organization vector queue jobs', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      tenantId: 'tenant-123',
      orgId: 'org-456',
      sub: 'user-789',
    })

    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockProgressService = { progress: true }
    const mockQueue = {
      getJobCounts: jest.fn().mockResolvedValue({ waiting: 3, active: 1, completed: 0, failed: 0 }),
      clear: jest.fn().mockResolvedValue({ removed: 4 }),
      removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 2 }),
    }
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return mockEm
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
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456')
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

  function makeScopedContainer(services: Record<string, unknown>) {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    return {
      mockDb,
      container: {
        resolve: jest.fn((name: string) => {
          if (name === 'em') return mockEm
          if (name in services) return services[name]
          throw new Error(`Unknown service: ${name}`)
        }),
        dispose: jest.fn().mockResolvedValue(undefined),
      },
    }
  }

  const orgLessApiKeyAuth = { tenantId: 'tenant-123', orgId: null, sub: 'api_key:key-1', isApiKey: true }
  const emptyReindexResult = { success: true, entitiesProcessed: 1, recordsIndexed: 0, recordsDropped: 0, jobsEnqueued: 0, errors: [] }

  test('reindex scopes an org-less key to the single organization its role allows', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveReindexOrganizationScope.mockResolvedValueOnce({
      ok: true, organizationIds: ['org-b'], organizationId: 'org-b', canRecreateTenantIndex: false,
    })
    const reindexAllToVector = jest.fn().mockResolvedValue(emptyReindexResult)
    const { container, mockDb } = makeScopedContainer({ searchIndexer: { reindexAllToVector } })
    mockCreateRequestContainer.mockResolvedValue(container)

    const req = new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' })
    const res = await vectorReindexPost(req)

    expect(res.status).toBe(200)
    expect(mockResolveReindexOrganizationScope).toHaveBeenCalledWith(
      container, expect.anything(), req, expect.objectContaining({ sub: 'api_key:key-1' }), 'tenant-123', ['search.embeddings.manage'],
    )
    expect(mockAcquireReindexLock).toHaveBeenCalledWith(mockDb, expect.objectContaining({ tenantId: 'tenant-123', organizationId: 'org-b' }))
    expect(reindexAllToVector).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-123', organizationId: 'org-b' }))
    expect(mockEnsureReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ userId: null }))
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-b')
  })

  test('reindex refuses a tenant-wide run for an org-less key whose role is limited to several organizations', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveReindexOrganizationScope.mockResolvedValueOnce({
      ok: true, organizationIds: ['org-b', 'org-b-child'], organizationId: null, canRecreateTenantIndex: false,
    })
    const reindexAllToVector = jest.fn()
    const { container } = makeScopedContainer({ searchIndexer: { reindexAllToVector } })
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))

    expect(res.status).toBe(403)
    expect(mockGetReindexLockStatus).not.toHaveBeenCalled()
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(reindexAllToVector).not.toHaveBeenCalled()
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

  test('reindex answers 503 without taking a lock when the organization scope cannot be resolved', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveReindexOrganizationScope.mockResolvedValueOnce({ ok: false, status: 503 })
    const { container } = makeScopedContainer({})
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))

    expect(res.status).toBe(503)
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
  })

  test('reindex hides another organization\'s in-progress lock details from a restricted caller', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveReindexOrganizationScope.mockResolvedValueOnce({
      ok: true, organizationIds: ['org-b'], organizationId: 'org-b', canRecreateTenantIndex: false,
    })
    mockGetReindexLockStatus.mockResolvedValueOnce({
      type: 'vector', action: 'reindex:all', startedAt: new Date().toISOString(), processedCount: 5, totalCount: 10, organizationId: 'org-c',
    })
    const { container } = makeScopedContainer({})
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))
    const body = await res.json()

    expect(res.status).toBe(409)
    expect(body).not.toHaveProperty('lock')
    expect(container.dispose).toHaveBeenCalled()
  })

  test('reindex shows the in-progress lock details of the caller\'s own organization', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveReindexOrganizationScope.mockResolvedValueOnce({
      ok: true, organizationIds: ['org-b'], organizationId: 'org-b', canRecreateTenantIndex: false,
    })
    mockGetReindexLockStatus.mockResolvedValueOnce({
      type: 'vector', action: 'reindex:all', startedAt: new Date().toISOString(), processedCount: 5, totalCount: 10, organizationId: 'org-b',
    })
    const { container } = makeScopedContainer({})
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))
    const body = await res.json()

    expect(res.status).toBe(409)
    expect(body.lock).toEqual(expect.objectContaining({ processedCount: 5, totalCount: 10 }))
  })

  test('reindex and cancel dispose the container when scope resolution throws', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveReindexOrganizationScope.mockRejectedValue(new Error('connection reset'))
    const { container } = makeScopedContainer({})
    mockCreateRequestContainer.mockResolvedValue(container)

    await expect(vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))).rejects.toThrow('connection reset')
    await expect(vectorReindexCancelPost(new Request('http://localhost/api/search/embeddings/reindex/cancel', { method: 'POST' }))).rejects.toThrow('connection reset')
    expect(container.dispose).toHaveBeenCalledTimes(2)
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    mockResolveReindexOrganizationScope.mockReset()
    mockResolveReindexOrganizationScope.mockImplementation(
      async (_container: unknown, _em: unknown, _req: unknown, auth: { orgId?: string | null }) => ({
        ok: true, organizationIds: null, organizationId: auth.orgId ?? null, canRecreateTenantIndex: true,
      }),
    )
  })

  test('cancel refuses a tenant-wide cancel for an org-less key whose role is limited to several organizations', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveReindexOrganizationScope.mockResolvedValueOnce({
      ok: true, organizationIds: ['org-b', 'org-b-child'], organizationId: null, canRecreateTenantIndex: false,
    })
    const mockQueue = { removeQueuedJobsByScope: jest.fn() }
    const { container } = makeScopedContainer({ vectorIndexQueue: mockQueue })
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexCancelPost(new Request('http://localhost/api/search/embeddings/reindex/cancel', { method: 'POST' }))

    expect(res.status).toBe(403)
    expect(mockQueue.removeQueuedJobsByScope).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalled()
  })

  test('preserves the verified user of an acting API key in progress attribution', async () => {
    const userId = 'c5d5888b-c64f-48cc-8c68-4f89c6d693af'
    mockGetAuthFromRequest.mockResolvedValue({ ...orgLessApiKeyAuth, userId })
    mockResolveReindexOrganizationScope.mockResolvedValue({
      ok: true, organizationIds: ['org-b'], organizationId: 'org-b', canRecreateTenantIndex: false,
    })
    const { container } = makeScopedContainer({
      searchIndexer: { reindexAllToVector: jest.fn().mockResolvedValue(emptyReindexResult) },
      vectorIndexQueue: { removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 0 }) },
    })
    mockCreateRequestContainer.mockResolvedValue(container)

    const started = await vectorReindexPost(new Request('http://localhost/api/search/embeddings/reindex', { method: 'POST', body: '{}' }))
    const cancelled = await vectorReindexCancelPost(new Request('http://localhost/api/search/embeddings/reindex/cancel', { method: 'POST' }))

    expect(started.status).toBe(200)
    expect(cancelled.status).toBe(200)
    expect(mockEnsureReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ userId }))
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ userId }))
  })

  test('cancel scopes queue removal for an org-less key to the single organization its role allows', async () => {
    mockGetAuthFromRequest.mockResolvedValue(orgLessApiKeyAuth)
    mockResolveReindexOrganizationScope.mockResolvedValueOnce({
      ok: true, organizationIds: ['org-b'], organizationId: 'org-b', canRecreateTenantIndex: false,
    })
    const mockQueue = { removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 1 }) }
    const { container, mockDb } = makeScopedContainer({ vectorIndexQueue: mockQueue })
    mockCreateRequestContainer.mockResolvedValue(container)

    const res = await vectorReindexCancelPost(new Request('http://localhost/api/search/embeddings/reindex/cancel', { method: 'POST' }))

    expect(res.status).toBe(200)
    expect(mockQueue.removeQueuedJobsByScope).toHaveBeenCalledWith({ tenantId: 'tenant-123', organizationId: 'org-b', jobTypes: ['batch-index'] })
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ userId: null }))
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-b')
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
    mockAcquireReindexLock.mockResolvedValue({ acquired: true })
  })

  function makeContainer(services: Record<string, unknown>) {
    return {
      resolve: jest.fn((name: string) => {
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
    expect(mockEnsureReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockCompleteReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456')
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
    expect(mockEnsureReindexProgressJob).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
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
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456')
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockContainer.dispose).toHaveBeenCalled()
  })
})
