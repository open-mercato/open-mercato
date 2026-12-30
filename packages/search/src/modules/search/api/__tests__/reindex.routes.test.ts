const mockGetAuthFromRequest = jest.fn()
const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
    child: function child() { return this },
  }),
}))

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

const mockResolveFeatureScopedOrganizationIds = jest.fn()
const mockResolveOrganizationScope = jest.fn()
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureScopedOrganizationIds: (...args: unknown[]) => mockResolveFeatureScopedOrganizationIds(...args),
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScope(...args),
}))

const mockRecordIndexerLog = jest.fn().mockResolvedValue(undefined)
const mockRecordIndexerError = jest.fn().mockResolvedValue(undefined)
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: (...args: unknown[]) => mockRecordIndexerLog(...args),
}))
jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: (...args: unknown[]) => mockRecordIndexerError(...args),
}))

const mockGetReindexLockStatus = jest.fn().mockResolvedValue(null)
const mockAcquireReindexLock = jest.fn().mockResolvedValue({ acquired: true })
const mockClearReindexLock = jest.fn().mockResolvedValue(undefined)
const mockSetReindexLockTotal = jest.fn()
const mockUpdateReindexProgress = jest.fn().mockResolvedValue({ processedCount: 0, totalCount: null })
const mockGetActiveFulltextReindexLock = jest.fn().mockResolvedValue('generation-1')
const mockWithFulltextReindexTransaction = jest.fn()
jest.mock('../../lib/reindex-lock', () => ({
  ...jest.requireActual('../../lib/reindex-lock'),
  getActiveFulltextReindexLock: (...args: unknown[]) => mockGetActiveFulltextReindexLock(...args),
  getReindexLockStatus: (...args: unknown[]) => mockGetReindexLockStatus(...args),
  acquireReindexLock: (...args: unknown[]) => mockAcquireReindexLock(...args),
  clearReindexLock: (...args: unknown[]) => mockClearReindexLock(...args),
  setReindexLockTotal: (...args: unknown[]) => mockSetReindexLockTotal(...args),
  updateReindexProgress: (...args: unknown[]) => mockUpdateReindexProgress(...args),
  withFulltextReindexTransaction: (...args: unknown[]) => mockWithFulltextReindexTransaction(...args),
}))

const mockStartReindexProgressJob = jest.fn().mockResolvedValue('progress-1')
const mockCompleteReindexProgress = jest.fn().mockResolvedValue(undefined)
const mockFailReindexProgress = jest.fn().mockResolvedValue(undefined)
const mockCancelReindexProgress = jest.fn().mockResolvedValue(undefined)
const mockFindActiveReindexProgressJob = jest.fn().mockResolvedValue({ id: 'progress-1' })
jest.mock('../../lib/reindex-progress', () => ({
  findActiveReindexProgressJob: (...args: unknown[]) => mockFindActiveReindexProgressJob(...args),
  startReindexProgressJob: (...args: unknown[]) => mockStartReindexProgressJob(...args),
  completeReindexProgress: (...args: unknown[]) => mockCompleteReindexProgress(...args),
  failReindexProgress: (...args: unknown[]) => mockFailReindexProgress(...args),
  cancelReindexProgress: (...args: unknown[]) => mockCancelReindexProgress(...args),
}))

import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { POST as fulltextReindexPost } from '../reindex/route'
import { POST as fulltextReindexCancelPost } from '../reindex/cancel/route'
import { GET as searchSettingsGet } from '../settings/route'
import { SearchIndexer, type SearchIndexerOptions } from '../../../../indexer/search-indexer'
import { SearchService } from '../../../../service'
import { FullTextSearchStrategy } from '../../../../strategies/fulltext.strategy'
import type { FullTextSearchDriver } from '../../../../fulltext/types'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { FulltextBatchIndexPayload } from '../../../../queue/fulltext-indexing'

const mockProgressService = { updateProgress: jest.fn().mockResolvedValue(undefined) }

function mockAuth() {
  mockGetAuthFromRequest.mockResolvedValue({
    tenantId: 'tenant-123',
    orgId: 'org-456',
    sub: 'user-789',
  })
}

function makeRequest(body: Record<string, unknown> = {}) {
  return new Request('http://localhost/api/search/reindex', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

function makeCancelEntityManager(db: unknown) {
  return {
    getKysely: () => db,
    transactional: (callback: (em: { getKysely: () => unknown }) => Promise<unknown>) => callback({ getKysely: () => db }),
  }
}

const managedGeneration = expect.stringMatching(/^reindexing:/)

function mockManagedAcquisition() {
  mockGetActiveFulltextReindexLock.mockResolvedValue('generation-1')
  mockAcquireReindexLock.mockImplementation(async (_db: unknown, { fulltextGeneration }: { fulltextGeneration: string }) => {
    mockGetActiveFulltextReindexLock.mockResolvedValue(fulltextGeneration)
    return { acquired: true }
  })
  mockWithFulltextReindexTransaction.mockImplementation((em, _tenantId, write) => write(em))
}

describe('POST /api/search/reindex', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth()
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(null)
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: 'tenant-123', selectedId: null, filterIds: null, allowedIds: null,
    })
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockManagedAcquisition()
    mockClearReindexLock.mockResolvedValue(undefined)
    mockSetReindexLockTotal.mockImplementation(async (_db: unknown, _tenantId: string, _type: string, totalCount: number) => ({
      processedCount: 0,
      totalCount,
    }))
  })

  test.each([
    [{ action: 'clear' }, undefined],
    [{ action: 'clear', entityId: 'catalog:catalog_product' }, 'catalog:catalog_product'],
  ])('clears only authorized organizations for %j', async (body, entityId) => {
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(['org-456', 'org-457'])
    const strategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      clearIndex: jest.fn(),
      purge: jest.fn(),
      clearOrganization: jest.fn().mockResolvedValue(undefined),
      getIndexStats: jest.fn(),
    }
    const services: Record<string, unknown> = {
      em: { getKysely: () => ({}) }, rbacService: {}, searchStrategies: [strategy],
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => services[name], dispose: jest.fn(),
    })

    const response = await fulltextReindexPost(makeRequest(body))

    expect(response.status).toBe(200)
    expect(strategy.clearOrganization.mock.calls).toEqual([
      ['tenant-123', 'org-456', entityId],
      ['tenant-123', 'org-457', entityId],
    ])
    expect(mockAcquireReindexLock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: null }))
    expect(strategy.clearIndex).not.toHaveBeenCalled()
    expect(strategy.purge).not.toHaveBeenCalled()
    expect(strategy.getIndexStats).not.toHaveBeenCalled()
  })

  test('honors an explicit organization selection even with unrestricted feature access', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: 'tenant-123', selectedId: 'org-457', filterIds: ['org-457'],
    })
    const strategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      clearIndex: jest.fn(),
      clearOrganization: jest.fn().mockResolvedValue(undefined),
    }
    const services: Record<string, unknown> = {
      em: { getKysely: () => ({}) }, rbacService: {}, searchStrategies: [strategy],
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => services[name], dispose: jest.fn(),
    })

    const response = await fulltextReindexPost(makeRequest({ action: 'clear' }))

    expect(response.status).toBe(200)
    expect(strategy.clearOrganization).toHaveBeenCalledWith('tenant-123', 'org-457', undefined)
    expect(strategy.clearIndex).not.toHaveBeenCalled()
  })

  test.each([
    { organizations: ['org-456'], jobOrganization: 'org-457', visible: false },
    { organizations: ['org-456'], jobOrganization: null, visible: false },
    { organizations: ['org-456'], jobOrganization: 'org-456', visible: true },
    { organizations: null, jobOrganization: null, visible: true },
  ])('returns 409 with progress visibility $visible for scope $organizations and job $jobOrganization', async ({
    organizations, jobOrganization, visible,
  }) => {
    const startedAt = new Date().toISOString()
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(organizations)
    mockGetReindexLockStatus.mockResolvedValue({
      type: 'fulltext', action: 'reindex', tenantId: 'tenant-123',
      organizationId: jobOrganization, startedAt, processedCount: 2, totalCount: 5,
    })
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => {
      if (name === 'em') return { getKysely: () => ({}) }
      if (name === 'rbacService') return {}
      throw new Error(`[internal] Unexpected service ${name}`)
    }, dispose: jest.fn() })

    const response = await fulltextReindexPost(makeRequest({ action: 'clear' }))

    expect(response.status).toBe(409)
    const body = await response.json()
    if (visible) {
      expect(body).toEqual({ error: expect.any(String), lock: {
        type: 'fulltext', action: 'reindex', startedAt, elapsedMinutes: expect.any(Number),
        processedCount: 2, totalCount: 5,
      } })
    } else {
      expect(body).toEqual({ error: expect.any(String) })
    }
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockSetReindexLockTotal).not.toHaveBeenCalled()
  })

  test.each([
    { filterIds: ['org-456'], allowedIds: ['org-456'], jobOrganization: 'org-457', progressVisible: false, statsVisible: false },
    { filterIds: ['org-456'], allowedIds: ['org-456'], jobOrganization: 'org-456', progressVisible: true, statsVisible: false },
    { filterIds: null, allowedIds: null, jobOrganization: null, progressVisible: true, statsVisible: true },
  ])('filters settings progress and tenant totals using the caller scope (%j)', async ({
    filterIds, allowedIds, jobOrganization, progressVisible, statsVisible,
  }) => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: 'tenant-123', selectedId: null, filterIds, allowedIds,
    })
    const getIndexStats = jest.fn().mockResolvedValue({ numberOfDocuments: 12 })
    const services: Record<string, unknown> = {
      em: { getKysely: () => ({}) }, rbacService: {}, searchService: {},
      searchStrategies: [{ id: 'fulltext', getIndexStats }],
    }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name], dispose: jest.fn() })
    mockGetReindexLockStatus.mockImplementation(async (_db, tenantId, { type }) => ({
      type, tenantId, organizationId: jobOrganization, startedAt: new Date().toISOString(), action: 'reindex',
    }))

    const response = await searchSettingsGet(new Request('http://localhost/api/search/settings'))

    expect(response.status).toBe(200)
    const { settings } = await response.json()
    expect(settings.fulltextStats).toEqual(statsVisible ? { numberOfDocuments: 12 } : null)
    expect(getIndexStats).toHaveBeenCalledTimes(statsVisible ? 1 : 0)
    expect(settings.fulltextReindexLock).toEqual(progressVisible ? expect.objectContaining({ type: 'fulltext' }) : null)
    expect(settings.vectorReindexLock).toEqual(progressVisible ? expect.objectContaining({ type: 'vector' }) : null)
  })

  test('denies whole-index recreation before acquiring a lock for an organization-scoped actor', async () => {
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(['org-456'])
    const dispose = jest.fn()
    mockCreateRequestContainer.mockResolvedValue({ resolve: () => ({}), dispose })

    const response = await fulltextReindexPost(makeRequest({ action: 'recreate' }))

    expect(response.status).toBe(403)
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalled()
  })

  test('returns without acquiring a lock when no fulltext strategy is configured', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return []
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexPost(makeRequest({ action: 'reindex' }))
    const body = await res.json()

    expect(res.status).toBe(503)
    expect(body.error).toBe('No indexable search strategy is configured')
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test('rejects unsupported fulltext maintenance before acquiring its lock', async () => {
    const recreateIndex = jest.fn()
    const services: Record<string, unknown> = {
      em: { getKysely: () => ({}) }, rbacService: {}, searchStrategies: [{
        id: 'fulltext',
        isAvailable: async () => true,
        recreateIndex,
        capabilities: { supportsRecreateIndex: false, supportsClearIndex: true },
      }],
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => services[name], dispose: jest.fn(),
    })

    const response = await fulltextReindexPost(makeRequest({ action: 'recreate' }))

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ reason: 'unsupported_operation' })
    expect(mockAcquireReindexLock).not.toHaveBeenCalled()
    expect(recreateIndex).not.toHaveBeenCalled()
  })

  test('finishes progress and clears the fulltext lock when queued reindex enqueues no jobs', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockStrategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      recreateIndex: jest.fn().mockResolvedValue(undefined),
    }
    const mockSearchIndexer = {
      listEnabledEntities: jest.fn(() => ['catalog:catalog_product']),
      reindexEntityToFulltext: jest.fn().mockResolvedValue({
        success: true,
        recordsIndexed: 0,
        jobsEnqueued: 0,
        errors: [],
      }),
    }
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return [mockStrategy]
        if (name === 'searchIndexer') return mockSearchIndexer
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexPost(makeRequest({
      action: 'reindex',
      entityId: 'catalog:catalog_product',
    }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual(expect.objectContaining({
      ok: true,
      action: 'reindex',
      entityId: 'catalog:catalog_product',
      useQueue: true,
    }))
    expect(mockSearchIndexer.reindexEntityToFulltext).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: 'catalog:catalog_product',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
        useQueue: true,
      }),
    )
    expect(mockStartReindexProgressJob).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'fulltext',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
      }),
    )
    expect(mockProgressService.updateProgress).toHaveBeenCalledWith(
      'progress-1',
      { totalCount: 0 },
      expect.objectContaining({ tenantId: 'tenant-123', organizationId: 'org-456' }),
    )
    expect(mockCompleteReindexProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'fulltext',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
        resultSummary: expect.objectContaining({
          recordsIndexed: 0,
          jobsEnqueued: 0,
          errors: 0,
        }),
      }),
    )
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456', managedGeneration)
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test.each([
    { label: 'entity', payload: { action: 'reindex', entityId: 'test:product', useQueue: false }, failedEntityId: 'test:product' },
    { label: 'full', payload: { action: 'reindex', useQueue: true }, failedEntityId: 'all' },
  ])('fails progress and returns a localized error when the fulltext driver cannot clear a scoped $label reindex', async ({ payload, failedEntityId }) => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const driver: FullTextSearchDriver = {
      id: 'algolia',
      ensureReady: jest.fn(async () => {}),
      isHealthy: jest.fn(async () => true),
      search: jest.fn(async () => []),
      index: jest.fn(async () => {}),
      delete: jest.fn(async () => {}),
      bulkIndex: jest.fn(async () => {}),
      recreateIndex: jest.fn(async () => {}),
    }
    const strategy = new FullTextSearchStrategy(driver)
    const queryEngine: QueryEngine = { query: jest.fn() }
    const enqueue = jest.fn(async () => 'job-1')
    const searchIndexer = new SearchIndexer(
      new SearchService({ strategies: [strategy] }),
      [{ entities: [{ entityId: 'test:product', enabled: true }] }],
      { queryEngine, fulltextQueue: { enqueue } as unknown as SearchIndexerOptions['fulltextQueue'] },
    )
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return [strategy]
        if (name === 'searchIndexer') return searchIndexer
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexPost(makeRequest(payload))
    const body = await res.json()

    expect(body.ok).toBe(false)
    expect(body.error).toBe('Reindex did not complete. Check the search activity log for details.')
    expect(body.result.errors).toEqual([
      { entityId: failedEntityId, error: 'Reindex operation failed.' },
    ])
    expect(JSON.stringify(body)).not.toContain('implement purge or listDocumentIds')
    expect(mockFailReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
      type: 'fulltext',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      errorMessage: 'Reindex operation failed.',
    }))
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('implement purge or listDocumentIds') }),
      expect.objectContaining({ module: 'search', code: 'search.reindex_entity_failed' }),
    )
    expect(mockCompleteReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456', managedGeneration)
    expect(driver.recreateIndex).not.toHaveBeenCalled()
    expect(driver.bulkIndex).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
    expect(queryEngine.query).not.toHaveBeenCalled()
  })

  test('fails progress on a partial rebuild and keeps the lock while queued workers drain', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    let lockHeld = false
    mockAcquireReindexLock.mockImplementation(async (_db, { fulltextGeneration }) => {
      lockHeld = true
      mockGetActiveFulltextReindexLock.mockResolvedValue(fulltextGeneration)
      return { acquired: true }
    })
    mockClearReindexLock.mockImplementation(async () => {
      lockHeld = false
    })
    mockGetReindexLockStatus.mockImplementation(async () => (lockHeld
      ? { type: 'fulltext', action: 'reindex', startedAt: new Date().toISOString(), processedCount: 0, totalCount: 1 }
      : null))
    const driver: FullTextSearchDriver = {
      id: 'meilisearch',
      ensureReady: jest.fn(async () => {}),
      isHealthy: jest.fn(async () => true),
      search: jest.fn(async () => []),
      index: jest.fn(async () => {}),
      delete: jest.fn(async () => {}),
      bulkIndex: jest.fn(async () => {}),
      purge: jest.fn(async (entityId: string) => {
        if (entityId === 'test:product') throw new Error('purge unavailable')
      }),
      recreateIndex: jest.fn(async () => {}),
    }
    const strategy = new FullTextSearchStrategy(driver)
    const queryEngine = {
      query: jest.fn(async () => ({ items: [{ id: 'c-1', organization_id: 'org-456' }], total: 1 })),
    } as unknown as QueryEngine
    const enqueue = jest.fn(async () => 'job-1')
    const searchIndexer = new SearchIndexer(
      new SearchService({ strategies: [strategy] }),
      [{ entities: [{ entityId: 'test:product', enabled: true }, { entityId: 'test:customer', enabled: true }] }],
      { queryEngine, fulltextQueue: { enqueue } as unknown as SearchIndexerOptions['fulltextQueue'] },
    )
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return [strategy]
        if (name === 'searchIndexer') return searchIndexer
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexPost(makeRequest({ action: 'reindex' }))
    const body = await res.json()

    expect(body.ok).toBe(false)
    expect(body.error).toBe('Reindex did not complete. Check the search activity log for details.')
    expect(body.result).toEqual(expect.objectContaining({
      jobsEnqueued: 1,
      errors: [{ entityId: 'test:product', error: 'Reindex operation failed.' }],
    }))
    expect(JSON.stringify(body)).not.toContain('purge unavailable')
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'purge unavailable' }),
      expect.objectContaining({ module: 'search', code: 'search.reindex_entity_failed' }),
    )
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      jobType: 'batch-index',
      records: [{ entityId: 'test:customer', recordId: 'c-1' }],
    }))
    expect(mockStartReindexProgressJob.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0])
    expect(mockProgressService.updateProgress).toHaveBeenCalledWith('progress-1', { totalCount: 1, processedCount: 0 }, expect.anything())
    expect(mockSetReindexLockTotal).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 1, 'org-456', managedGeneration)
    expect(mockFailReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
      progressJobId: 'progress-1', errorMessage: 'Reindex operation failed.',
    }))
    expect(JSON.stringify(mockFailReindexProgress.mock.calls)).not.toContain('purge unavailable')
    expect(mockCompleteReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockRecordIndexerError).toHaveBeenCalledWith(
      { em: mockEm },
      expect.objectContaining({ entityType: 'test:product' }),
    )

    const retry = await fulltextReindexPost(makeRequest({ action: 'reindex' }))

    expect(retry.status).toBe(409)
    expect(mockAcquireReindexLock).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(mockStartReindexProgressJob).toHaveBeenCalledTimes(1)
  })

  test('starts progress before enqueueing and settles a queued reindex whose batches drained before the request finished', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    mockSetReindexLockTotal.mockResolvedValue({ processedCount: 2, totalCount: 2 })
    const driver: FullTextSearchDriver = {
      id: 'meilisearch',
      ensureReady: jest.fn(async () => {}),
      isHealthy: jest.fn(async () => true),
      search: jest.fn(async () => []),
      index: jest.fn(async () => {}),
      delete: jest.fn(async () => {}),
      bulkIndex: jest.fn(async () => {}),
      purge: jest.fn(async () => {}),
      recreateIndex: jest.fn(async () => {}),
    }
    const strategy = new FullTextSearchStrategy(driver)
    const queryEngine = {
      query: jest.fn(async () => ({
        items: [{ id: 'p-1', organization_id: 'org-456' }, { id: 'p-2', organization_id: 'org-456' }],
        total: 2,
      })),
    } as unknown as QueryEngine
    const enqueue = jest.fn(async () => 'job-1')
    const searchIndexer = new SearchIndexer(
      new SearchService({ strategies: [strategy] }),
      [{ entities: [{ entityId: 'test:product', enabled: true }] }],
      { queryEngine, fulltextQueue: { enqueue } as unknown as SearchIndexerOptions['fulltextQueue'] },
    )
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return [strategy]
        if (name === 'searchIndexer') return searchIndexer
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexPost(makeRequest({ action: 'reindex' }))
    const body = await res.json()

    expect(body.ok).toBe(true)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(mockStartReindexProgressJob.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0])
    expect(mockSetReindexLockTotal).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 2, 'org-456', managedGeneration)
    expect(mockCompleteReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
      type: 'fulltext',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      resultSummary: expect.objectContaining({ recordsIndexed: 2, jobsEnqueued: 1 }),
    }))
    expect(mockFailReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456', managedGeneration)
  })

  test('masks marker text in entity reindex errors and unexpected route exceptions while logging and reporting', async () => {
    const entityMarker = 'INTERNAL_MARKER_SEARCH_ENTITY_13957_meili_secret'
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const strategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      recreateIndex: jest.fn().mockResolvedValue(undefined),
    }
    const searchIndexer = {
      listEnabledEntities: jest.fn(() => ['test:product']),
      reindexEntityToFulltext: jest.fn().mockResolvedValue({
        success: false,
        entitiesProcessed: 1,
        recordsIndexed: 0,
        jobsEnqueued: 0,
        errors: [{ entityId: 'test:product', error: `Query failed: ${entityMarker}` }],
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return [strategy]
        if (name === 'searchIndexer') return searchIndexer
        return undefined
      },
      dispose: jest.fn().mockResolvedValue(undefined),
    })

    const entityRes = await fulltextReindexPost(makeRequest({ action: 'reindex', entityId: 'test:product', useQueue: false }))
    const entityBody = await entityRes.json()

    expect(entityRes.status).toBe(200)
    expect(entityBody.ok).toBe(false)
    expect(entityBody.result.errors).toEqual([{ entityId: 'test:product', error: 'Reindex operation failed.' }])
    expect(JSON.stringify(entityBody)).not.toContain(entityMarker)
    expect(mockLoggerError).toHaveBeenCalledWith(
      'Reindex entity failed',
      expect.objectContaining({ entityId: 'test:product', err: expect.any(Error) }),
    )
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: `Query failed: ${entityMarker}` }),
      expect.objectContaining({ module: 'search', code: 'search.reindex_entity_failed' }),
    )

    jest.clearAllMocks()
    mockAuth()
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(null)
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: 'tenant-123', selectedId: null, filterIds: null, allowedIds: null,
    })
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockManagedAcquisition()
    const catchMarker = 'INTERNAL_MARKER_SEARCH_CATCH_13957_internal_host'
    const unexpectedError = new Error(`connect ECONNREFUSED ${catchMarker}`)
    searchIndexer.reindexEntityToFulltext.mockRejectedValueOnce(unexpectedError)

    const catchRes = await fulltextReindexPost(makeRequest({ action: 'reindex', entityId: 'test:product', useQueue: false }))
    const catchBody = await catchRes.json()

    expect(catchRes.status).toBe(500)
    expect(catchBody).toEqual({ error: 'Reindex operation failed. Please try again or contact support.' })
    expect(JSON.stringify(catchBody)).not.toContain(catchMarker)
    expect(mockLoggerError).toHaveBeenCalledWith('Failed', expect.objectContaining({ err: unexpectedError }))
    expect(mockReportError).toHaveBeenCalledWith(
      unexpectedError,
      expect.objectContaining({ module: 'search', code: 'search.reindex_failed' }),
    )
    expect(mockFailReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: 'Reindex operation failed.',
    }))
  })

  test('outer POST catch masks unexpected scope errors and preserves CrudHttpError such as 503 Retry-After', async () => {
    const scopeMarker = 'INTERNAL_MARKER_SEARCH_OUTER_13957_scope_db'
    const scopeError = new Error(`scope query failed: ${scopeMarker}`)
    mockResolveOrganizationScope.mockRejectedValueOnce(scopeError)
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'em' ? { getKysely: () => ({}) } : {}),
      dispose: jest.fn().mockResolvedValue(undefined),
    })

    const outerRes = await fulltextReindexPost(makeRequest({ action: 'reindex' }))
    const outerBody = await outerRes.json()

    expect(outerRes.status).toBe(500)
    expect(outerBody).toEqual({ error: 'Reindex operation failed. Please try again or contact support.' })
    expect(JSON.stringify(outerBody)).not.toContain(scopeMarker)
    expect(mockLoggerError).toHaveBeenCalledWith('Failed', expect.objectContaining({ err: scopeError }))
    expect(mockReportError).toHaveBeenCalledWith(
      scopeError,
      expect.objectContaining({ module: 'search', code: 'search.reindex_failed' }),
    )

    jest.clearAllMocks()
    mockAuth()
    mockResolveOrganizationScope.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 8 }))
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'em' ? { getKysely: () => ({}) } : {}),
      dispose: jest.fn().mockResolvedValue(undefined),
    })

    const encRes = await fulltextReindexPost(makeRequest({ action: 'reindex' }))
    expect(encRes.status).toBe(503)
    expect(encRes.headers.get('Retry-After')).toBe('8')
    await expect(encRes.json()).resolves.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  test('masks result.errors marker text even when result.success is true with partial batch errors', async () => {
    const partialMarker = 'INTERNAL_MARKER_SEARCH_PARTIAL_13957_batch_err'
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const strategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      recreateIndex: jest.fn().mockResolvedValue(undefined),
    }
    const searchIndexer = {
      listEnabledEntities: jest.fn(() => ['test:product']),
      reindexEntityToFulltext: jest.fn().mockResolvedValue({
        success: true,
        entitiesProcessed: 1,
        recordsIndexed: 10,
        jobsEnqueued: 0,
        errors: [{ entityId: 'test:product', error: `Batch 2 failed: ${partialMarker}` }],
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return [strategy]
        if (name === 'searchIndexer') return searchIndexer
        return undefined
      },
      dispose: jest.fn().mockResolvedValue(undefined),
    })

    const res = await fulltextReindexPost(makeRequest({ action: 'reindex', entityId: 'test:product', useQueue: false }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.result.errors).toEqual([{ entityId: 'test:product', error: 'Reindex operation failed.' }])
    expect(JSON.stringify(body)).not.toContain(partialMarker)
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: `Batch 2 failed: ${partialMarker}` }),
      expect.objectContaining({ module: 'search', code: 'search.reindex_entity_failed' }),
    )
  })

  test('omits untrusted client entityId from telemetry attributes when entityId is not in enabledEntities', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const strategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      recreateIndex: jest.fn().mockResolvedValue(undefined),
    }
    const untrustedEntityId = 'untrusted:client_supplied_arbitrary_string'
    const searchIndexer = {
      listEnabledEntities: jest.fn(() => ['test:product']),
      reindexEntityToFulltext: jest.fn().mockResolvedValue({
        success: false,
        entitiesProcessed: 0,
        recordsIndexed: 0,
        jobsEnqueued: 0,
        errors: [{ entityId: untrustedEntityId, error: 'Entity not configured for search' }],
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return [strategy]
        if (name === 'searchIndexer') return searchIndexer
        return undefined
      },
      dispose: jest.fn().mockResolvedValue(undefined),
    })

    const res = await fulltextReindexPost(makeRequest({ action: 'reindex', entityId: untrustedEntityId, useQueue: false }))
    expect(res.status).toBe(200)
    expect(mockReportError).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'search', code: 'search.reindex_entity_failed', attributes: { action: 'reindex' } },
    )
  })

  test('runReindex inner catch preserves EncryptionUnavailableError 503 Retry-After and reports independent cleanup faults', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const strategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      recreateIndex: jest.fn().mockResolvedValue(undefined),
    }
    const searchIndexer = {
      listEnabledEntities: jest.fn(() => ['test:product']),
      reindexEntityToFulltext: jest.fn(),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'searchStrategies') return [strategy]
        if (name === 'searchIndexer') return searchIndexer
        return undefined
      },
      dispose: jest.fn().mockResolvedValue(undefined),
    })

    const httpProgressError = new Error('progress table unavailable')
    const httpLockError = new Error('lock table unavailable')
    searchIndexer.reindexEntityToFulltext.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 9 }))
    mockFailReindexProgress.mockRejectedValueOnce(httpProgressError)
    mockClearReindexLock.mockRejectedValueOnce(httpLockError)
    const encRes = await fulltextReindexPost(makeRequest({ action: 'reindex', entityId: 'test:product', useQueue: false }))
    expect(encRes.status).toBe(503)
    expect(encRes.headers.get('Retry-After')).toBe('9')
    await expect(encRes.json()).resolves.toMatchObject({ code: 'ENCRYPTION_UNAVAILABLE' })
    expect(mockFailReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: 'Reindex operation failed.',
    }))
    expect(mockReportError).toHaveBeenCalledTimes(2)
    expect(mockReportError).toHaveBeenCalledWith(
      httpProgressError,
      { module: 'search', code: 'search.reindex_progress_fail_failed', attributes: { action: 'reindex' } },
    )
    expect(mockReportError).toHaveBeenCalledWith(
      httpLockError,
      { module: 'search', code: 'search.reindex_lock_clear_failed', attributes: { action: 'reindex' } },
    )

    jest.clearAllMocks()
    mockAuth()
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(null)
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: 'tenant-123', selectedId: null, filterIds: null, allowedIds: null,
    })
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockManagedAcquisition()
    const marker = 'INTERNAL_MARKER_SEARCH_CLEANUP_13957'
    const primaryError = new Error(`primary boom ${marker}`)
    const logError = new Error('error log db down')
    const progressError = new Error('progress db down')
    const lockError = new Error('lock db down')
    searchIndexer.reindexEntityToFulltext.mockRejectedValueOnce(primaryError)
    mockRecordIndexerError.mockRejectedValueOnce(logError)
    mockFailReindexProgress.mockRejectedValueOnce(progressError)
    mockClearReindexLock.mockRejectedValueOnce(lockError)

    const failRes = await fulltextReindexPost(makeRequest({ action: 'reindex', entityId: 'test:product', useQueue: false }))
    const failBody = await failRes.json()
    expect(failRes.status).toBe(500)
    expect(failBody).toEqual({ error: 'Reindex operation failed. Please try again or contact support.' })
    expect(JSON.stringify(failBody)).not.toContain(marker)
    expect(mockReportError).toHaveBeenCalledTimes(4)
    expect(mockReportError).toHaveBeenNthCalledWith(
      1,
      primaryError,
      { module: 'search', code: 'search.reindex_failed', attributes: { action: 'reindex' } },
    )
    expect(mockReportError).toHaveBeenNthCalledWith(
      2,
      logError,
      { module: 'search', code: 'search.reindex_error_log_failed', attributes: { action: 'reindex' } },
    )
    expect(mockReportError).toHaveBeenNthCalledWith(
      3,
      progressError,
      { module: 'search', code: 'search.reindex_progress_fail_failed', attributes: { action: 'reindex' } },
    )
    expect(mockReportError).toHaveBeenNthCalledWith(
      4,
      lockError,
      { module: 'search', code: 'search.reindex_lock_clear_failed', attributes: { action: 'reindex' } },
    )
  })

  function makeProducerRace(queryEngine: QueryEngine) {
    let activeGeneration: string | null = null
    const queued: FulltextBatchIndexPayload[] = []
    const enqueue = jest.fn(async (payload: FulltextBatchIndexPayload) => {
      queued.push(payload)
      return 'job-id'
    })
    const removeQueuedJobsByScope = jest.fn(async () => ({ removed: queued.splice(0).length }))
    const queue = { enqueue, removeQueuedJobsByScope }
    const strategy = new FullTextSearchStrategy({
      id: 'meilisearch',
      ensureReady: async () => {},
      isHealthy: async () => true,
      search: async () => [],
      index: async () => {},
      delete: async () => {},
      bulkIndex: async () => {},
      purge: async () => {},
      recreateIndex: async () => {},
    })
    const searchIndexer = new SearchIndexer(
      new SearchService({ strategies: [strategy] }),
      [{ entities: [{ entityId: 'test:product', enabled: true }] }],
      { queryEngine, fulltextQueue: queue as unknown as SearchIndexerOptions['fulltextQueue'] },
    )
    const services: Record<string, unknown> = {
      em: makeCancelEntityManager({}), rbacService: {}, searchStrategies: [strategy], searchIndexer,
      fulltextIndexQueue: queue, progressService: mockProgressService,
    }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name] })
    mockGetActiveFulltextReindexLock.mockImplementation(async () => activeGeneration)
    mockAcquireReindexLock.mockImplementation(async (_db, { fulltextGeneration }) => {
      activeGeneration = fulltextGeneration
      return { acquired: true }
    })
    mockClearReindexLock.mockImplementation(async (_db, _tenantId, _type, _orgId, generation) => {
      if (activeGeneration === generation) activeGeneration = null
    })
    return {
      start: () => fulltextReindexPost(makeRequest({ entityId: 'test:product' })),
      cancel: () => fulltextReindexCancelPost(new Request('http://localhost/api/search/reindex/cancel', { method: 'POST' })),
      queue,
      queued,
      generation: () => activeGeneration,
    }
  }

  test('refreshes only the original fulltext generation while a producer waits on its first page', async () => {
    jest.useFakeTimers()
    const pageEntered = Promise.withResolvers<void>()
    const releasePage = Promise.withResolvers<void>()
    const query = jest.fn(async () => {
      pageEntered.resolve()
      await releasePage.promise
      return { items: [{ id: 'slow-1' }], total: 1 }
    })
    const run = makeProducerRace({ query })
    const response = run.start()
    try {
      await pageEntered.promise
      const generation = run.generation()
      await jest.advanceTimersByTimeAsync(31_000)
      expect(mockUpdateReindexProgress).toHaveBeenCalledTimes(3)
      expect(mockUpdateReindexProgress).toHaveBeenLastCalledWith(expect.anything(), 'tenant-123', 'fulltext', 0, 'org-456', generation)
      releasePage.resolve()
      await expect((await response).json()).resolves.toMatchObject({ result: { recordsIndexed: 1, jobsEnqueued: 1 } })
      expect(run.queued).toEqual([expect.objectContaining({ reindexGeneration: generation })])
      const heartbeatCalls = mockUpdateReindexProgress.mock.calls.length
      await jest.advanceTimersByTimeAsync(31_000)
      expect(mockUpdateReindexProgress).toHaveBeenCalledTimes(heartbeatCalls)
    } finally {
      releasePage.resolve()
      await response
      jest.useRealTimers()
    }
  })

  test('a cancelled producer resuming its first page cannot publish or settle the replacement generation', async () => {
    const pageEntered = Promise.withResolvers<void>()
    const releasePage = Promise.withResolvers<void>()
    const query = jest.fn().mockImplementationOnce(async () => {
      pageEntered.resolve()
      await releasePage.promise
      return { items: [{ id: 'original-1' }, { id: 'original-2' }], total: 2 }
    }).mockResolvedValueOnce({ items: [{ id: 'replacement-1' }], total: 1 })
    const race = makeProducerRace({ query })
    mockStartReindexProgressJob.mockResolvedValueOnce('original-progress').mockResolvedValueOnce('replacement-progress')
    mockFindActiveReindexProgressJob.mockResolvedValueOnce({ id: 'original-progress' })

    const original = race.start()
    try {
      await pageEntered.promise
      const originalGeneration = race.generation()
      const cancelled = await race.cancel()
      await expect(cancelled.json()).resolves.toEqual({ ok: true, jobsRemoved: 0 })
      expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ progressJobId: 'original-progress' }))

      expect((await race.start()).status).toBe(200)
      const replacementGeneration = race.generation()
      expect(replacementGeneration).not.toBe(originalGeneration)
      releasePage.resolve()
      await expect((await original).json()).resolves.toMatchObject({ result: { recordsIndexed: 0, jobsEnqueued: 0 } })
      expect(race.generation()).toBe(replacementGeneration)
      expect(race.queued).toEqual([expect.objectContaining({
        records: [{ entityId: 'test:product', recordId: 'replacement-1' }],
        reindexGeneration: replacementGeneration,
      })])
      expect(mockSetReindexLockTotal).toHaveBeenCalledTimes(1)
      expect(mockSetReindexLockTotal).toHaveBeenCalledWith(expect.anything(), 'tenant-123', 'fulltext', 1, 'org-456', replacementGeneration)
      expect(mockProgressService.updateProgress).toHaveBeenCalledTimes(1)
      expect(mockProgressService.updateProgress).toHaveBeenCalledWith('replacement-progress', { totalCount: 1, processedCount: 0 }, expect.anything())
      expect(mockCompleteReindexProgress).not.toHaveBeenCalled()
      expect(mockFailReindexProgress).not.toHaveBeenCalled()
    } finally {
      releasePage.resolve()
      await original
    }
  })

  test('a first producer cannot acquire a never-used scope while cancellation is removing its waiting jobs', async () => {
    const removalEntered = Promise.withResolvers<void>()
    const releaseRemoval = Promise.withResolvers<void>()
    const startWaiting = Promise.withResolvers<void>()
    const query = jest.fn().mockResolvedValue({ items: [{ id: 'first-1' }], total: 1 })
    const race = makeProducerRace({ query })
    race.queue.removeQueuedJobsByScope.mockImplementationOnce(async () => {
      removalEntered.resolve()
      await releaseRemoval.promise
      return { removed: race.queued.splice(0).length }
    })

    mockWithFulltextReindexTransaction.mockImplementationOnce(async (em, _tenantId, write) => write(em))
    const cancelling = race.cancel()
    await removalEntered.promise
    mockWithFulltextReindexTransaction.mockImplementationOnce(async (em, _tenantId, write) => {
      startWaiting.resolve()
      await cancelling
      return write(em)
    })
    const first = race.start()
    try {
      await startWaiting.promise
      expect(mockAcquireReindexLock).not.toHaveBeenCalled()
      expect(query).not.toHaveBeenCalled()
      releaseRemoval.resolve()
      await expect((await cancelling).json()).resolves.toEqual({ ok: true, jobsRemoved: 0 })
      expect((await first).status).toBe(200)
      expect(race.queued).toEqual([expect.objectContaining({ reindexGeneration: race.generation() })])
      expect(mockSetReindexLockTotal).toHaveBeenCalledWith(expect.anything(), 'tenant-123', 'fulltext', 1, 'org-456', race.generation())
    } finally {
      releaseRemoval.resolve()
      await Promise.all([cancelling, first])
    }
  })

  test('cancel uses the same selected organization as reindex instead of the home organization', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: 'tenant-123', selectedId: 'org-457', filterIds: ['org-457'],
    })
    const mockDb = { db: true }
    const mockEm = makeCancelEntityManager(mockDb)
    const mockQueue = {
      getJobCounts: jest.fn().mockResolvedValue({ waiting: 3, active: 1, completed: 0, failed: 0 }),
      clear: jest.fn().mockResolvedValue({ removed: 4 }),
      removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 2 }),
    }
    const mockProgressService = { progress: true }
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return mockProgressService
        if (name === 'fulltextIndexQueue') return mockQueue
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexCancelPost(new Request('http://localhost/api/search/reindex/cancel', {
      method: 'POST',
    }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, jobsRemoved: 2 })
    expect(mockQueue.removeQueuedJobsByScope).toHaveBeenCalledWith({
      tenantId: 'tenant-123',
      organizationId: 'org-457',
      jobTypes: ['batch-index'],
    })
    expect(mockQueue.clear).not.toHaveBeenCalled()
    expect(mockGetActiveFulltextReindexLock).toHaveBeenLastCalledWith(mockDb, 'tenant-123', 'org-457', { forUpdate: true })
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-457', 'generation-1')
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
      progressService: mockProgressService,
      type: 'fulltext',
      tenantId: 'tenant-123',
      organizationId: 'org-457',
      userId: 'user-789',
      progressJobId: 'progress-1',
    }))
    expect(mockFindActiveReindexProgressJob.mock.invocationCallOrder[0]).toBeLessThan(mockQueue.removeQueuedJobsByScope.mock.invocationCallOrder[0])
    expect(mockCancelReindexProgress.mock.invocationCallOrder[0]).toBeLessThan(mockClearReindexLock.mock.invocationCallOrder[0])
    expect(mockRecordIndexerLog).toHaveBeenCalledWith(
      { em: mockEm },
      expect.objectContaining({
        source: 'fulltext',
        details: { jobsRemoved: 2 },
        tenantId: 'tenant-123',
        organizationId: 'org-457',
      }),
    )
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test.each([null, 'replacement'])('cancel leaves the queue and progress alone when the observed generation changes to %s', async (generation) => {
    mockGetActiveFulltextReindexLock.mockResolvedValueOnce('original').mockResolvedValueOnce(generation)
    const removeQueuedJobsByScope = jest.fn()
    const services: Record<string, unknown> = {
      em: makeCancelEntityManager({}), rbacService: {}, progressService: {}, fulltextIndexQueue: { removeQueuedJobsByScope },
    }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name] })

    const response = await fulltextReindexCancelPost(new Request('http://localhost/api/search/reindex/cancel', { method: 'POST' }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true, jobsRemoved: 0 })
    expect(removeQueuedJobsByScope).not.toHaveBeenCalled()
    expect(mockFindActiveReindexProgressJob).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
  })

  test('cancel leaves progress and the lock active when scoped removal fails', async () => {
    const removeQueuedJobsByScope = jest.fn().mockRejectedValue(new Error('queue unavailable'))
    const services: Record<string, unknown> = {
      em: makeCancelEntityManager({}), rbacService: {}, progressService: {}, fulltextIndexQueue: { removeQueuedJobsByScope },
    }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name] })

    const response = await fulltextReindexCancelPost(new Request('http://localhost/api/search/reindex/cancel', { method: 'POST' }))

    expect(response.status).toBe(503)
    expect(removeQueuedJobsByScope).toHaveBeenCalledTimes(1)
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
  })

  test('cancel refuses tenant-wide queue and lock changes for a restricted caller without an organization', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ tenantId: 'tenant-123', orgId: null, sub: 'user-789' })
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(['org-456', 'org-457'])
    const removeQueuedJobsByScope = jest.fn()
    const dispose = jest.fn()
    const services: Record<string, unknown> = {
      em: {}, rbacService: {}, fulltextIndexQueue: { removeQueuedJobsByScope },
    }
    mockCreateRequestContainer.mockResolvedValue({ resolve: (name: string) => services[name], dispose })

    const response = await fulltextReindexCancelPost(new Request('http://localhost/api/search/reindex/cancel', {
      method: 'POST',
    }))

    expect(response.status).toBe(403)
    expect(removeQueuedJobsByScope).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalled()
  })

  test('cancel fails closed when scoped fulltext queue removal is unavailable', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockQueue = {
      clear: jest.fn().mockResolvedValue({ removed: 4 }),
    }
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return {}
        if (name === 'em') return mockEm
        if (name === 'progressService') return { progress: true }
        if (name === 'fulltextIndexQueue') return mockQueue
        throw new Error(`Unknown service: ${name}`)
      }),
      dispose: jest.fn().mockResolvedValue(undefined),
    }
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexCancelPost(new Request('http://localhost/api/search/reindex/cancel', {
      method: 'POST',
    }))
    const body = await res.json()

    expect(res.status).toBe(503)
    expect(body.error).toBe('Scoped queue cancellation is not available.')
    expect(mockQueue.clear).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).not.toHaveBeenCalled()
    expect(mockContainer.dispose).toHaveBeenCalled()
  })
})

describe('fulltext reindex routes when the progress module is disabled', () => {
  const progressDisabledError = new Error("[internal] AwilixResolutionError: Could not resolve 'progressService'")

  beforeEach(() => {
    jest.clearAllMocks()
    mockAuth()
    mockResolveFeatureScopedOrganizationIds.mockResolvedValue(null)
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: 'tenant-123', selectedId: null, filterIds: null, allowedIds: null })
    mockSetReindexLockTotal.mockImplementation(async (_db: unknown, _tenantId: string, _type: string, totalCount: number) => ({
      processedCount: 0,
      totalCount,
    }))
    mockGetReindexLockStatus.mockResolvedValue(null)
    mockManagedAcquisition()
  })

  function makeSearchIndexer(jobsEnqueued: number) {
    return {
      listEnabledEntities: jest.fn(() => ['catalog:catalog_product']),
      reindexEntityToFulltext: jest.fn().mockResolvedValue({
        success: true,
        recordsIndexed: jobsEnqueued * 10,
        jobsEnqueued,
        errors: [],
      }),
    }
  }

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
    const mockStrategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      recreateIndex: jest.fn().mockResolvedValue(undefined),
    }
    const mockSearchIndexer = makeSearchIndexer(0)
    const mockContainer = makeContainer({
      em: mockEm,
      searchStrategies: [mockStrategy],
      searchIndexer: mockSearchIndexer,
    })
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexPost(makeRequest({ action: 'reindex', entityId: 'catalog:catalog_product' }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual(expect.objectContaining({ ok: true, action: 'reindex', useQueue: true }))
    expect(mockAcquireReindexLock).toHaveBeenCalled()
    expect(mockSearchIndexer.reindexEntityToFulltext).toHaveBeenCalled()
    expect(mockCompleteReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456', managedGeneration)
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test('queued reindex keeps the lock for the workers without a progress service', async () => {
    const mockDb = { db: true }
    const mockEm = { getKysely: jest.fn(() => mockDb) }
    const mockStrategy = {
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
      recreateIndex: jest.fn().mockResolvedValue(undefined),
    }
    const mockSearchIndexer = makeSearchIndexer(3)
    const mockContainer = makeContainer({
      em: mockEm,
      searchStrategies: [mockStrategy],
      searchIndexer: mockSearchIndexer,
    })
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexPost(makeRequest({ action: 'reindex', entityId: 'catalog:catalog_product' }))

    expect(res.status).toBe(200)
    expect(mockAcquireReindexLock).toHaveBeenCalled()
    expect(mockSearchIndexer.reindexEntityToFulltext).toHaveBeenCalled()
    expect(mockCompleteReindexProgress).not.toHaveBeenCalled()
    expect(mockClearReindexLock).not.toHaveBeenCalled()
    expect(mockContainer.dispose).toHaveBeenCalled()
  })

  test('cancel drains the scoped queue and clears the lock without a progress service', async () => {
    const mockDb = { db: true }
    const mockEm = makeCancelEntityManager(mockDb)
    const mockQueue = {
      clear: jest.fn(),
      removeQueuedJobsByScope: jest.fn().mockResolvedValue({ removed: 2 }),
    }
    const mockContainer = makeContainer({ em: mockEm, fulltextIndexQueue: mockQueue })
    mockCreateRequestContainer.mockResolvedValue(mockContainer)

    const res = await fulltextReindexCancelPost(new Request('http://localhost/api/search/reindex/cancel', {
      method: 'POST',
    }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, jobsRemoved: 2 })
    expect(mockQueue.removeQueuedJobsByScope).toHaveBeenCalledWith({
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      jobTypes: ['batch-index'],
    })
    expect(mockClearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456', 'generation-1')
    expect(mockFindActiveReindexProgressJob).not.toHaveBeenCalled()
    expect(mockCancelReindexProgress).toHaveBeenCalledWith(expect.objectContaining({ progressService: null }))
    expect(mockContainer.dispose).toHaveBeenCalled()
  })
})
