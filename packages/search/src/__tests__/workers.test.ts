import { createLogger } from '@open-mercato/shared/lib/logger'
import { QueuedJob, JobContext } from '@open-mercato/queue'
import { VectorIndexJobPayload } from '../queue/vector-indexing'
import { FulltextIndexJobPayload } from '../queue/fulltext-indexing'

type HandlerContext = { resolve: <T = unknown>(name: string) => T }

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})


const searchLoggerWarn = createLogger('search').warn as jest.Mock
const searchLoggerError = createLogger('search').error as jest.Mock

// Mock dependencies before importing workers
jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/core/modules/query_index/lib/coverage', () => ({
  refreshCoverageSnapshot: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../vector/lib/vector-logs', () => ({
  logVectorOperation: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('../modules/search/lib/auto-indexing', () => ({
  resolveAutoIndexingEnabled: jest.fn().mockResolvedValue(true),
}))

jest.mock('../modules/search/lib/embedding-config', () => ({
  resolveEmbeddingRuntimeConfig: jest.fn().mockResolvedValue({ config: null, source: 'env' }),
}))

jest.mock('../modules/search/lib/reindex-lock', () => ({
  ...jest.requireActual('../modules/search/lib/reindex-lock'),
<<<<<<< HEAD
=======
  claimReindexBatch: jest.fn(),
  getActiveReindexLock: jest.fn(),
  withReindexTransaction: jest.fn(async (em, _tenantId, _type, callback) => callback(em)),
  getActiveFulltextReindexLock: jest.fn(),
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
  getActiveVectorReindexGeneration: jest.fn(),
  updateReindexProgress: jest.fn().mockResolvedValue(undefined),
  clearReindexLock: jest.fn().mockResolvedValue(undefined),
  isReindexLockDrained: jest.requireActual('../modules/search/lib/reindex-lock').isReindexLockDrained,
}))

jest.mock('../modules/search/lib/reindex-progress', () => ({
  findActiveReindexProgressJob: jest.fn(),
  hasActiveReindexProgress: jest.fn().mockResolvedValue(true),
  incrementReindexProgress: jest.fn().mockResolvedValue(true),
  completeReindexProgress: jest.fn().mockResolvedValue(undefined),
  failReindexProgress: jest.fn().mockResolvedValue(undefined),
}))

import { resolveEmbeddingRuntimeConfig } from '../modules/search/lib/embedding-config'
import { UnsafeOllamaBaseUrlError } from '../vector/lib/ollama-url-safety'
import { handleVectorIndexJob } from '../modules/search/workers/vector-index.worker'
import {
  __resetSkippedWithoutIndexingMemo,
  handleFulltextIndexJob,
} from '../modules/search/workers/fulltext-index.worker'
import { recordIndexerError } from '@open-mercato/shared/lib/indexers/error-log'
<<<<<<< HEAD
import { updateReindexProgress, clearReindexLock, getActiveVectorReindexGeneration } from '../modules/search/lib/reindex-lock'
=======
import { claimReindexBatch, getActiveReindexLock, updateReindexProgress, clearReindexLock, getActiveFulltextReindexLock, getActiveVectorReindexGeneration } from '../modules/search/lib/reindex-lock'
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
import {
  completeReindexProgress,
  findActiveReindexProgressJob,
  failReindexProgress,
  incrementReindexProgress,
} from '../modules/search/lib/reindex-progress'
import { refreshCoverageSnapshot } from '@open-mercato/core/modules/query_index/lib/coverage'
import { recordIndexerLog } from '@open-mercato/shared/lib/indexers/status-log'

/**
 * Create a mock job context
 */
function createMockJobContext(overrides: Partial<JobContext> = {}): JobContext {
  return {
    jobId: 'job-123',
    attemptNumber: 1,
    queueName: 'test-queue',
    ...overrides,
  }
}

/**
 * Create a mock queued job
 */
function createMockJob<T>(payload: T): QueuedJob<T> {
  return {
    id: 'job-123',
    payload,
    createdAt: new Date().toISOString(),
  }
}

describe('Vector Index Worker', () => {
  const mockSearchIndexer = {
    indexRecordById: jest.fn().mockResolvedValue({ action: 'indexed', created: true }),
    deleteRecord: jest.fn().mockResolvedValue({ action: 'deleted', existed: true }),
  }

  // Configurable embedding/preflight surface — defaults to a healthy provider.
  const mockEmbeddingService: {
    updateConfig: jest.Mock
    available: boolean
    dimension: number
    createEmbedding: jest.Mock
  } = {
    updateConfig: jest.fn(),
    available: true,
    dimension: 1536,
    createEmbedding: jest.fn().mockResolvedValue([0.1, 0.2, 0.3]),
  }
  let mockTableDimension: number | null = null
  const mockPgvectorDriver = {
    id: 'pgvector',
    getTableDimension: jest.fn(async () => mockTableDimension),
  }

  const mockContainer: HandlerContext = {
    resolve: jest.fn((name: string) => {
      if (name === 'searchIndexer') return mockSearchIndexer
      if (name === 'em') return null
      if (name === 'eventBus') return null
      if (name === 'vectorEmbeddingService') return mockEmbeddingService
      if (name === 'vectorDrivers') return [mockPgvectorDriver]
      throw new Error(`Unknown service: ${name}`)
    }) as HandlerContext['resolve'],
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getActiveVectorReindexGeneration).mockResolvedValue('2026-01-01T10:00:00Z')
    jest.mocked(findActiveReindexProgressJob).mockResolvedValue({ id: 'legacy', createdAt: new Date('2026-01-01T10:00:00Z') })
    jest.mocked(updateReindexProgress).mockResolvedValue({ processedCount: 2, totalCount: 2 })
    mockEmbeddingService.available = true
    mockEmbeddingService.dimension = 1536
    mockEmbeddingService.createEmbedding.mockResolvedValue([0.1, 0.2, 0.3])
    mockTableDimension = null
  })

  it('ignores a vector delivery that was cancelled and replaced during indexing', async () => {
    const generation = 'reindexing:old'
    jest.mocked(getActiveReindexLock).mockResolvedValueOnce(generation).mockResolvedValueOnce('reindexing:replacement')
    const em = { getKysely: () => ({}) }
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'batch-index', tenantId: 'tenant-123', organizationId: 'org-456', reindexGeneration: generation,
      batchIndex: 0, records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })
    await handleVectorIndexJob(job, createMockJobContext(), {
      resolve: (name) => name === 'em' ? em as never : mockContainer.resolve(name),
    })
    expect(mockSearchIndexer.indexRecordById).toHaveBeenCalledTimes(1)
    expect(updateReindexProgress).not.toHaveBeenCalled()
    expect(clearReindexLock).not.toHaveBeenCalled()
  })

  it('stops a long-running vector batch when its heartbeat finds the run cancelled', async () => {
    const generation = 'reindexing:cancelled'
    jest.mocked(getActiveReindexLock).mockResolvedValueOnce(generation).mockResolvedValueOnce(null)
    jest.mocked(updateReindexProgress).mockResolvedValueOnce(null)
    const em = { getKysely: () => ({}) }
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'batch-index', tenantId: 'tenant-123', organizationId: 'org-456', reindexGeneration: generation,
      batchIndex: 0, records: ['first', 'second'].map((recordId) => ({ entityId: 'test:entity', recordId })),
    })
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
    mockSearchIndexer.indexRecordById.mockImplementationOnce(async () => {
      clock.mockReturnValue(now + 15_000)
      return { action: 'indexed' }
    })
    try {
      await handleVectorIndexJob(job, createMockJobContext(), {
        resolve: (name) => name === 'em' ? em as never : mockContainer.resolve(name),
      })
      expect(mockSearchIndexer.indexRecordById).toHaveBeenCalledTimes(1)
      expect(updateReindexProgress).toHaveBeenCalledWith(expect.anything(), 'tenant-123', 'vector', 0, 'org-456', generation)
      expect(claimReindexBatch).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it('should skip job with missing required fields', async () => {
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'index',
      entityType: '',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
      organizationId: null,
    })
    const ctx = createMockJobContext()

    await handleVectorIndexJob(job, ctx, mockContainer)

    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
  })

  it('should index record when jobType is index', async () => {
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'index',
      entityType: 'customers:customer_person_profile',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
    })
    const ctx = createMockJobContext()

    await handleVectorIndexJob(job, ctx, mockContainer)

    expect(resolveEmbeddingRuntimeConfig).toHaveBeenCalledWith(mockContainer, { defaultValue: null, scope: { tenantId: 'tenant-123' } })
    expect(mockSearchIndexer.indexRecordById).toHaveBeenCalledWith({
      entityId: 'customers:customer_person_profile',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
    })
  })

  it('refreshes vector coverage from storage after indexing instead of incrementing it blindly', async () => {
    const mockEventBus = { emitEvent: jest.fn().mockResolvedValue(undefined) }
    const containerWithEventBus: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'em') return null
        if (name === 'eventBus') return mockEventBus
        if (name === 'vectorEmbeddingService') return mockEmbeddingService
        if (name === 'vectorDrivers') return [mockPgvectorDriver]
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'index',
      entityType: 'customers:customer_person_profile',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
    })

    await handleVectorIndexJob(job, createMockJobContext(), containerWithEventBus)

    expect(mockSearchIndexer.indexRecordById).toHaveBeenCalledTimes(1)
    expect(mockEventBus.emitEvent).toHaveBeenCalledWith('query_index.coverage.refresh', {
      entityType: 'customers:customer_person_profile',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      withDeleted: false,
      delayMs: 1000,
    })
    expect(refreshCoverageSnapshot).not.toHaveBeenCalled()
  })

  it('should delete record when jobType is delete', async () => {
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'delete',
      entityType: 'customers:customer_person_profile',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
      organizationId: null,
    })
    const ctx = createMockJobContext()

    await handleVectorIndexJob(job, ctx, mockContainer)

    expect(mockSearchIndexer.deleteRecord).toHaveBeenCalledWith({
      entityId: 'customers:customer_person_profile',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
    })
  })

  it('should skip when vectorIndexService is not available', async () => {
    const containerWithoutService: HandlerContext = {
      resolve: jest.fn(() => {
        throw new Error('Service not available')
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'index',
      entityType: 'test:entity',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
      organizationId: null,
    })
    const ctx = createMockJobContext()

    // Should not throw
    await handleVectorIndexJob(job, ctx, containerWithoutService)
  })

  it('should skip a batch with one warning when the dimension mismatches (no per-record indexing)', async () => {
    mockTableDimension = 768
    mockEmbeddingService.dimension = 1536
    searchLoggerWarn.mockClear()
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [
        { entityId: 'test:entity', recordId: 'rec-1' },
        { entityId: 'test:entity', recordId: 'rec-2' },
      ],
    })

    await handleVectorIndexJob(job, createMockJobContext(), mockContainer)

    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    expect(mockEmbeddingService.createEmbedding).not.toHaveBeenCalled()
    expect(searchLoggerWarn).toHaveBeenCalledTimes(1)
    expect(resolveEmbeddingRuntimeConfig).toHaveBeenCalledWith(mockContainer, { defaultValue: null, scope: { tenantId: 'tenant-123' } })
    expect(String(searchLoggerWarn.mock.calls[0][0])).toContain('Skipping vector batch')
  })

  it.each([true, false])('fails a blocked reindex batch only if it still owns the generation (%s)', async (isCurrent) => {
    const generation = '2026-12-16 15:50:00.123456+00'
    jest.mocked(resolveEmbeddingRuntimeConfig).mockRejectedValueOnce(new UnsafeOllamaBaseUrlError('operator_not_allowed'))
    jest.mocked(getActiveVectorReindexGeneration).mockResolvedValueOnce(generation).mockResolvedValueOnce(isCurrent ? generation : null)
    jest.mocked(findActiveReindexProgressJob).mockResolvedValueOnce({ id: 'progress-job', createdAt: new Date() })
    const db = { kysely: true }
    const em = { getKysely: () => db }
    const progressService = { id: 'progress' }
    const containerWithProgress: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return em
        if (name === 'progressService') return progressService
        return mockContainer.resolve(name)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    await handleVectorIndexJob(job, createMockJobContext(), containerWithProgress)

    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    expect(mockEmbeddingService.createEmbedding).not.toHaveBeenCalled()
    expect(getActiveVectorReindexGeneration).toHaveBeenCalledWith(db, 'tenant-123', 'org-456', job.createdAt)
    if (isCurrent) {
      expect(failReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
        em, progressService, tenantId: 'tenant-123', organizationId: 'org-456', type: 'vector', progressJobId: 'progress-job',
      }))
      expect(clearReindexLock).toHaveBeenCalledWith(db, 'tenant-123', 'vector', 'org-456', generation)
    } else {
      expect(failReindexProgress).not.toHaveBeenCalled()
      expect(clearReindexLock).not.toHaveBeenCalled()
    }
  })

  it('should skip a batch with one warning when the provider probe is unreachable', async () => {
    mockTableDimension = 1536
    mockEmbeddingService.dimension = 1536
    mockEmbeddingService.createEmbedding.mockRejectedValueOnce(
      new Error('fetch failed. Check OLLAMA_BASE_URL.'),
    )
    searchLoggerWarn.mockClear()
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: null,
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    await handleVectorIndexJob(job, createMockJobContext(), mockContainer)

    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    expect(mockEmbeddingService.createEmbedding).toHaveBeenCalledTimes(1)
    expect(searchLoggerWarn).toHaveBeenCalledTimes(1)
    expect(String(searchLoggerWarn.mock.calls[0][0])).toContain('Skipping vector batch')
  })

  it('should still advance reindex progress/lock when a batch is skipped (no stuck run)', async () => {
    mockTableDimension = 768
    mockEmbeddingService.dimension = 1536
    searchLoggerWarn.mockClear()
    const mockDb = { kysely: true }
    const containerWithProgress: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'em') return { getKysely: () => mockDb }
        if (name === 'progressService') return { id: 'progress' }
        if (name === 'vectorEmbeddingService') return mockEmbeddingService
        if (name === 'vectorDrivers') return [mockPgvectorDriver]
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [
        { entityId: 'test:entity', recordId: 'rec-1' },
        { entityId: 'test:entity', recordId: 'rec-2' },
      ],
    })

    await handleVectorIndexJob(job, createMockJobContext(), containerWithProgress)

    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    // Skipped records are counted as processed so the reindex run still completes.
    expect(updateReindexProgress).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 2, 'org-456', '2026-01-01T10:00:00Z')
    expect(incrementReindexProgress).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'vector', tenantId: 'tenant-123', delta: 2 }),
    )
    expect(clearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456', '2026-01-01T10:00:00Z')
  })

  it('counts handled-but-skipped batch records as processed so progress can complete', async () => {
    mockSearchIndexer.indexRecordById
      .mockResolvedValueOnce({ action: 'skipped' })
      .mockResolvedValueOnce({ action: 'skipped' })
    const mockDb = { kysely: true }
    const mockBatchEm = { getKysely: () => mockDb }
    const containerWithProgress: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'em') return mockBatchEm
        if (name === 'progressService') return { id: 'progress' }
        if (name === 'vectorEmbeddingService') return mockEmbeddingService
        if (name === 'vectorDrivers') return [mockPgvectorDriver]
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [
        { entityId: 'test:entity', recordId: 'rec-1' },
        { entityId: 'test:entity', recordId: 'rec-2' },
      ],
    })

    await handleVectorIndexJob(job, createMockJobContext(), containerWithProgress)

    expect(mockSearchIndexer.indexRecordById).toHaveBeenCalledTimes(2)
    expect(updateReindexProgress).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 2, 'org-456', '2026-01-01T10:00:00Z')
    expect(incrementReindexProgress).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'vector', tenantId: 'tenant-123', delta: 2 }),
    )
    expect(clearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456', '2026-01-01T10:00:00Z')
    expect(refreshCoverageSnapshot).toHaveBeenCalledWith(mockBatchEm, expect.objectContaining({
      entityType: 'test:entity',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
    }))
  })

  it('clears an orphaned reindex lock instead of recreating it when no progress job is active', async () => {
    jest.mocked(findActiveReindexProgressJob).mockResolvedValueOnce(null)
    const mockDb = { kysely: true }
    const containerWithProgress: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'em') return { getKysely: () => mockDb }
        if (name === 'progressService') return { id: 'progress' }
        if (name === 'vectorEmbeddingService') return mockEmbeddingService
        if (name === 'vectorDrivers') return [mockPgvectorDriver]
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    await handleVectorIndexJob(job, createMockJobContext(), containerWithProgress)

    expect(mockSearchIndexer.indexRecordById).toHaveBeenCalledTimes(1)
    expect(updateReindexProgress).not.toHaveBeenCalled()
    expect(incrementReindexProgress).not.toHaveBeenCalled()
    expect(clearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'vector', 'org-456', '2026-01-01T10:00:00Z')
  })

  it('should skip a single-record index on dimension mismatch without indexing or embedding', async () => {
    mockTableDimension = 768
    mockEmbeddingService.dimension = 1536
    searchLoggerWarn.mockClear()
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'index',
      entityType: 'customers:customer_person_profile',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
    })

    await handleVectorIndexJob(job, createMockJobContext(), mockContainer)

    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    expect(mockEmbeddingService.createEmbedding).not.toHaveBeenCalled()
    expect(searchLoggerWarn).toHaveBeenCalledTimes(1)
  })

  it('should still delete a record even when the provider is misconfigured', async () => {
    mockEmbeddingService.available = false
    const job = createMockJob<VectorIndexJobPayload>({
      jobType: 'delete',
      entityType: 'customers:customer_person_profile',
      recordId: 'rec-123',
      tenantId: 'tenant-123',
      organizationId: null,
    })

    await handleVectorIndexJob(job, createMockJobContext(), mockContainer)

    expect(mockSearchIndexer.deleteRecord).toHaveBeenCalled()
  })
})

describe('Fulltext Index Worker', () => {
  const mockFulltextStrategy = {
    id: 'fulltext',
    isAvailable: jest.fn().mockResolvedValue(true),
    bulkIndex: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    purge: jest.fn().mockResolvedValue(undefined),
  }

  // Mock Kysely query builder for batch-index tests
  const createKyselyChain = () => {
    const chain: any = {
      set: jest.fn(() => chain),
      where: jest.fn(() => chain),
      values: jest.fn(() => chain),
      select: jest.fn(() => chain),
      selectAll: jest.fn(() => chain),
      from: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      offset: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      execute: jest.fn().mockResolvedValue([]),
      executeTakeFirst: jest.fn().mockResolvedValue(undefined),
    }
    return chain
  }
  const mockDb = {
    selectFrom: jest.fn(() => createKyselyChain()),
    updateTable: jest.fn(() => createKyselyChain()),
    insertInto: jest.fn(() => createKyselyChain()),
    deleteFrom: jest.fn(() => createKyselyChain()),
  }

  const mockSearchIndexer = {
    getEntityConfig: jest.fn().mockReturnValue(null),
    indexRecordById: jest.fn().mockResolvedValue({ action: 'indexed', created: true }),
    indexRecordsById: jest.fn().mockResolvedValue({ indexed: 0, skipped: 0 }),
  }

  const mockEm = {
    getKysely: jest.fn().mockReturnValue(mockDb),
  }

  const mockContainer: HandlerContext = {
    resolve: jest.fn((name: string) => {
      if (name === 'searchStrategies') return [mockFulltextStrategy]
      if (name === 'em') return mockEm
      if (name === 'searchIndexer') return mockSearchIndexer
      throw new Error(`Unknown service: ${name}`)
    }) as HandlerContext['resolve'],
  }

  beforeEach(() => {
    jest.clearAllMocks()
    // The skip report is memoised per process, so it must be cleared between cases.
    __resetSkippedWithoutIndexingMemo()
<<<<<<< HEAD
    ;(hasActiveReindexProgress as jest.Mock).mockResolvedValue(true)
=======
    jest.mocked(getActiveReindexLock).mockResolvedValue(generation)
    jest.mocked(getActiveFulltextReindexLock).mockResolvedValue(generation)
    jest.mocked(findActiveReindexProgressJob).mockResolvedValue({ id: 'original', createdAt: new Date('2026-01-01T10:00:00.123Z') })
    jest.mocked(updateReindexProgress).mockResolvedValue({ processedCount: 2, totalCount: null })
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
    mockFulltextStrategy.isAvailable.mockResolvedValue(true)
    mockSearchIndexer.indexRecordById.mockResolvedValue({ action: 'indexed', created: true })
    mockSearchIndexer.indexRecordsById.mockResolvedValue({ indexed: 0, skipped: 0 })
  })

  it('should skip job with missing tenantId', async () => {
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: '',
      records: [],
    })
    const ctx = createMockJobContext()

    await handleFulltextIndexJob(job, ctx, mockContainer)

    expect(mockFulltextStrategy.bulkIndex).not.toHaveBeenCalled()
  })

  it('should index the whole batch in a single indexRecordsById call when jobType is batch-index', async () => {
    // Use minimal record format (just entityId + recordId)
    const records = [
      { entityId: 'test:entity', recordId: 'rec-1' },
      { entityId: 'test:entity', recordId: 'rec-2' },
    ]
    mockSearchIndexer.indexRecordsById.mockResolvedValueOnce({ indexed: 2, skipped: 0 })
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      records,
    })
    const ctx = createMockJobContext()

    await handleFulltextIndexJob(job, ctx, mockContainer)

    // Verify the whole batch is written through exactly one indexRecordsById
    // call, not one indexRecordById call per record.
    expect(mockSearchIndexer.indexRecordsById).toHaveBeenCalledTimes(1)
    expect(mockSearchIndexer.indexRecordsById).toHaveBeenCalledWith({
      items: [
        { entityId: 'test:entity', recordId: 'rec-1' },
        { entityId: 'test:entity', recordId: 'rec-2' },
      ],
      tenantId: 'tenant-123',
      organizationId: undefined,
      strategyId: 'fulltext',
    })
    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
  })

  it('counts handled fulltext batch records as processed so progress can complete', async () => {
    mockSearchIndexer.indexRecordsById.mockResolvedValueOnce({ indexed: 0, skipped: 2 })
    const records = [
      { entityId: 'test:entity', recordId: 'rec-1' },
      { entityId: 'test:entity', recordId: 'rec-2' },
    ]
    const containerWithProgress: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies') return [mockFulltextStrategy]
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'progressService') return { id: 'progress' }
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records,
    })

    await handleFulltextIndexJob(job, createMockJobContext(), containerWithProgress)

    expect(mockSearchIndexer.indexRecordsById).toHaveBeenCalledTimes(1)
    expect(updateReindexProgress).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 2, 'org-456')
    expect(incrementReindexProgress).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'fulltext', tenantId: 'tenant-123', delta: 2 }),
    )
    expect(clearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456')
  })

  it.each([
    { label: 'drained', lockCounts: { processedCount: 3, totalCount: 3 }, settles: true },
    { label: 'still draining', lockCounts: { processedCount: 2, totalCount: 3 }, settles: false },
    { label: 'total not recorded yet', lockCounts: { processedCount: 2, totalCount: null }, settles: false },
  ])('settles a fulltext reindex from the lock counts only when the lock is $label', async ({ lockCounts, settles }) => {
    ;(incrementReindexProgress as jest.Mock).mockResolvedValueOnce(false)
    ;(updateReindexProgress as jest.Mock).mockResolvedValueOnce(lockCounts)
    const containerWithProgress: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies') return [mockFulltextStrategy]
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'progressService') return { id: 'progress' }
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    await handleFulltextIndexJob(job, createMockJobContext(), containerWithProgress)

    if (settles) {
      expect(completeReindexProgress).toHaveBeenCalledWith(expect.objectContaining({
        type: 'fulltext',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
        resultSummary: lockCounts,
      }))
      expect(clearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456')
    } else {
      expect(completeReindexProgress).not.toHaveBeenCalled()
      expect(clearReindexLock).not.toHaveBeenCalled()
    }
  })

  it('re-throws a failed fulltext batch write without advancing reindex progress so the queue retries it', async () => {
    mockSearchIndexer.indexRecordsById.mockRejectedValueOnce(new Error('meilisearch unavailable'))
    const records = [
      { entityId: 'test:entity', recordId: 'rec-1' },
      { entityId: 'test:entity', recordId: 'rec-2' },
    ]
    const containerWithProgress: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies') return [mockFulltextStrategy]
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'progressService') return { id: 'progress' }
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records,
    })

    await expect(
      handleFulltextIndexJob(job, createMockJobContext(), containerWithProgress),
    ).rejects.toThrow('meilisearch unavailable')

    expect(updateReindexProgress).not.toHaveBeenCalled()
    expect(incrementReindexProgress).not.toHaveBeenCalled()
  })

  it('clears an orphaned fulltext reindex lock instead of recreating it when no progress job is active', async () => {
    ;(hasActiveReindexProgress as jest.Mock).mockResolvedValueOnce(false)
    const records = [{ entityId: 'test:entity', recordId: 'rec-1' }]
    const containerWithProgress: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies') return [mockFulltextStrategy]
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'progressService') return { id: 'progress' }
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records,
    })

    await handleFulltextIndexJob(job, createMockJobContext(), containerWithProgress)

    expect(mockSearchIndexer.indexRecordsById).toHaveBeenCalledTimes(1)
    expect(updateReindexProgress).not.toHaveBeenCalled()
    expect(incrementReindexProgress).not.toHaveBeenCalled()
<<<<<<< HEAD
    expect(clearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456')
=======
    expect(clearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456', generation)
  })

  it('finishes a held batch without advancing a replacement reindex', async () => {
    mockSearchIndexer.indexRecordsById.mockImplementationOnce(async () => {
      jest.mocked(updateReindexProgress).mockResolvedValueOnce(null)
      return { indexed: 1, skipped: 0 }
    })
    const containerWithProgress: HandlerContext = {
      resolve: (name) => name === 'progressService' ? { id: 'progress' } as never : mockContainer.resolve(name),
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    await handleFulltextIndexJob(job, createMockJobContext(), containerWithProgress)

    expect(mockSearchIndexer.indexRecordsById).toHaveBeenCalledTimes(1)
    expect(findActiveReindexProgressJob).toHaveBeenCalledTimes(1)
    expect(updateReindexProgress).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 1, 'org-456', generation)
    expect(incrementReindexProgress).not.toHaveBeenCalled()
    expect(completeReindexProgress).not.toHaveBeenCalled()
    expect(clearReindexLock).not.toHaveBeenCalled()
  })

  it('indexes a retried batch without crediting a reindex started after it was queued', async () => {
    const containerWithProgress: HandlerContext = {
      resolve: (name) => name === 'progressService' ? { id: 'progress' } as never : mockContainer.resolve(name),
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })
    job.createdAt = '2026-01-01T09:59:59.000Z'

    await handleFulltextIndexJob(job, createMockJobContext({ attemptNumber: 2 }), containerWithProgress)

    expect(mockSearchIndexer.indexRecordsById).toHaveBeenCalledTimes(1)
    expect(updateReindexProgress).not.toHaveBeenCalled()
    expect(incrementReindexProgress).not.toHaveBeenCalled()
    expect(clearReindexLock).not.toHaveBeenCalled()
  })

  it.each([undefined, null, 'reindexing:old'])('indexes a batch tagged %s without counting it against a different managed generation', async (reindexGeneration) => {
    jest.mocked(getActiveFulltextReindexLock).mockResolvedValue('reindexing:new')
    const containerWithProgress: HandlerContext = {
      resolve: (name) => name === 'progressService' ? { id: 'progress' } as never : mockContainer.resolve(name),
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      reindexGeneration,
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    await handleFulltextIndexJob(job, createMockJobContext(), containerWithProgress)

    expect(mockSearchIndexer.indexRecordsById).toHaveBeenCalledTimes(1)
    expect(findActiveReindexProgressJob).not.toHaveBeenCalled()
    expect(updateReindexProgress).not.toHaveBeenCalled()
    expect(clearReindexLock).not.toHaveBeenCalled()
  })

  it('credits A, A, B once per distinct managed batch and keeps the lock until B', async () => {
    const generation = 'reindexing:run'
    jest.mocked(getActiveReindexLock).mockResolvedValue(generation)
    const credited = new Set<number>()
    jest.mocked(claimReindexBatch).mockImplementation(async (_db, _tenant, _type, _org, _generation, index) => {
      if (credited.has(index)) return false
      credited.add(index)
      return true
    })
    jest.mocked(updateReindexProgress).mockImplementation(async () => ({ processedCount: credited.size, totalCount: 2 }))
    const progress = { updateProgress: jest.fn() }
    const deliver = (batchIndex: number) => handleFulltextIndexJob(createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index', tenantId: 'tenant-123', organizationId: 'org-456', reindexGeneration: generation,
      batchIndex, records: [{ entityId: 'test:entity', recordId: `rec-${batchIndex}` }],
    }), createMockJobContext(), {
      resolve: (name) => name === 'progressService' ? progress as never : mockContainer.resolve(name),
    })
    await deliver(0)
    await deliver(0)
    expect(updateReindexProgress).toHaveBeenCalledTimes(1)
    expect(clearReindexLock).not.toHaveBeenCalled()
    await deliver(1)
    expect(progress.updateProgress).toHaveBeenCalledTimes(2)
    expect(completeReindexProgress).toHaveBeenCalledTimes(1)
    expect(clearReindexLock).toHaveBeenCalledTimes(1)
  })

  it('settles a managed batch against only its tagged generation after the final record is handled', async () => {
    const reindexGeneration = 'reindexing:matching'
    jest.mocked(getActiveReindexLock).mockResolvedValue(reindexGeneration)
    jest.mocked(updateReindexProgress).mockResolvedValue({ processedCount: 1, totalCount: 1 })
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      reindexGeneration,
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    await handleFulltextIndexJob(job, createMockJobContext(), mockContainer)

    expect(updateReindexProgress).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 1, 'org-456', reindexGeneration)
    expect(clearReindexLock).toHaveBeenCalledWith(mockDb, 'tenant-123', 'fulltext', 'org-456', reindexGeneration)
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
  })

  it('should skip batch-index with empty records', async () => {
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      records: [],
    })
    const ctx = createMockJobContext()

    await handleFulltextIndexJob(job, ctx, mockContainer)

    expect(mockFulltextStrategy.bulkIndex).not.toHaveBeenCalled()
  })

  it('should delete record when jobType is delete', async () => {
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'delete',
      tenantId: 'tenant-123',
      entityId: 'test:entity',
      recordId: 'rec-123',
    })
    const ctx = createMockJobContext()

    await handleFulltextIndexJob(job, ctx, mockContainer)

    expect(mockFulltextStrategy.delete).toHaveBeenCalledWith('test:entity', 'rec-123', 'tenant-123')
  })

  it('should purge entity when jobType is purge', async () => {
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'purge',
      tenantId: 'tenant-123',
      entityId: 'test:entity',
    })
    const ctx = createMockJobContext()

    await handleFulltextIndexJob(job, ctx, mockContainer)

    expect(mockFulltextStrategy.purge).toHaveBeenCalledWith('test:entity', 'tenant-123')
  })

  it('should skip when fulltext strategy not configured', async () => {
    const containerWithoutStrategy: HandlerContext = {
      resolve: jest.fn(() => []) as HandlerContext['resolve'],
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      records: [{ entityId: 'test', recordId: '1' }],
    })
    const ctx = createMockJobContext()

    await handleFulltextIndexJob(job, ctx, containerWithoutStrategy)

    expect(mockFulltextStrategy.bulkIndex).not.toHaveBeenCalled()
  })

  // A job that indexes nothing used to report `completed` with no trace anywhere, so
  // "fulltext is not configured" and "everything indexed fine" were indistinguishable.
  it('records a status-log row when the fulltext strategy is unregistered, and still completes', async () => {
    const containerWithoutStrategy: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies') return []
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    // Must NOT throw: retrying forever would turn a config choice into a queue backlog.
    await expect(
      handleFulltextIndexJob(job, createMockJobContext(), containerWithoutStrategy),
    ).resolves.toBeUndefined()
    expect(mockSearchIndexer.indexRecordsById).not.toHaveBeenCalled()

    expect(recordIndexerLog).toHaveBeenCalledTimes(1)
    expect(recordIndexerLog).toHaveBeenCalledWith(
      { em: mockEm },
      expect.objectContaining({
        source: 'fulltext',
        handler: 'worker:fulltext:batch-index',
        level: 'warn',
        message: expect.stringContaining('job skipped without indexing'),
        tenantId: 'tenant-123',
        details: expect.objectContaining({
          jobType: 'batch-index',
          organizationId: 'org-456',
          skippedWithoutIndexing: true,
        }),
      }),
    )

    // The row carries the payload's organization, like the index, batch-index and error
    // rows beside it. The all-organizations status view lists every organization of the
    // caller's tenant (query_index/api/status.ts), and an organization-scoped caller sees
    // the row for their own organization instead of losing it.
    expect(recordIndexerLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-456' }),
    )

    // ...and the log line must be readable without OM_SEARCH_DEBUG=1, at the level the
    // sibling vector worker uses for the same skip and the row uses beside it.
    expect(searchLoggerWarn).toHaveBeenCalledTimes(1)
    expect(String(searchLoggerWarn.mock.calls[0][0])).toContain(
      'Fulltext strategy not configured',
    )
    expect(searchLoggerError).not.toHaveBeenCalled()
  })

  it('records a status-log row when searchStrategies cannot be resolved, and still completes', async () => {
    const containerWithoutStrategies: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'index',
      tenantId: 'tenant-123',
      organizationId: null,
      entityType: 'test:entity',
      recordId: 'rec-1',
    })

    await expect(
      handleFulltextIndexJob(job, createMockJobContext(), containerWithoutStrategies),
    ).resolves.toBeUndefined()

    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    expect(recordIndexerLog).toHaveBeenCalledTimes(1)
    expect(recordIndexerLog).toHaveBeenCalledWith(
      { em: mockEm },
      expect.objectContaining({
        source: 'fulltext',
        handler: 'worker:fulltext:index',
        level: 'warn',
        message: expect.stringContaining('searchStrategies not available'),
        tenantId: 'tenant-123',
        details: expect.objectContaining({ jobType: 'index', organizationId: null }),
      }),
    )
    expect(searchLoggerWarn).toHaveBeenCalledTimes(1)
    expect(searchLoggerError).not.toHaveBeenCalled()
  })

  // `payloadOrganizationId` guards with `'organizationId' in job.payload` because
  // FulltextDeletePayload and FulltextPurgePayload have no such field at all. The two
  // cases above cover key-present-truthy and key-present-null; this is the branch the
  // `in` operator exists for.
  it('handles a skip on a payload shape that has no organizationId field', async () => {
    const containerWithoutStrategy: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies') return []
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'delete',
      tenantId: 'tenant-123',
      entityType: 'test:entity',
      recordId: 'rec-1',
    } as unknown as FulltextIndexJobPayload)

    await expect(
      handleFulltextIndexJob(job, createMockJobContext(), containerWithoutStrategy),
    ).resolves.toBeUndefined()

    expect(recordIndexerLog).toHaveBeenCalledTimes(1)
    expect(recordIndexerLog).toHaveBeenCalledWith(
      { em: mockEm },
      expect.objectContaining({
        handler: 'worker:fulltext:delete',
        details: expect.objectContaining({ jobType: 'delete', organizationId: null }),
      }),
    )
  })

  it('reports the same skip once inside the cooldown, not once per job', async () => {
    const containerWithoutStrategy: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies') return []
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const makeJob = (recordId: string) =>
      createMockJob<FulltextIndexJobPayload>({
        jobType: 'index',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
        entityType: 'test:entity',
        recordId,
      })

    for (const recordId of ['rec-1', 'rec-2', 'rec-3']) {
      await handleFulltextIndexJob(makeJob(recordId), createMockJobContext(), containerWithoutStrategy)
    }

    expect(recordIndexerLog).toHaveBeenCalledTimes(1)
    expect(searchLoggerWarn).toHaveBeenCalledTimes(1)
  })

  it('still reports a second tenant and a second job type', async () => {
    const containerWithoutStrategy: HandlerContext = {
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies') return []
        if (name === 'em') return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    }
    const jobs = [
      { jobType: 'index' as const, tenantId: 'tenant-a' },
      { jobType: 'index' as const, tenantId: 'tenant-b' },
      { jobType: 'batch-index' as const, tenantId: 'tenant-a' },
      { jobType: 'index' as const, tenantId: 'tenant-a' },
    ]
    for (const { jobType, tenantId } of jobs) {
      const job = createMockJob<FulltextIndexJobPayload>({
        jobType,
        tenantId,
        organizationId: null,
        entityType: 'test:entity',
        recordId: 'rec-1',
        records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
      })
      await handleFulltextIndexJob(job, createMockJobContext(), containerWithoutStrategy)
    }

    // Three distinct (tenant, jobType) pairs; the repeat of the first is suppressed.
    expect(recordIndexerLog).toHaveBeenCalledTimes(3)
  })

  describe('skipped diagnostic cooldown', () => {
    const cooldownMs = 5 * 60 * 1000
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'index',
      tenantId: 'tenant-a',
      organizationId: null,
      entityType: 'test:entity',
      recordId: 'rec-1',
    })
    const skipContainer = (options: { missingStrategies?: boolean; missingDb?: boolean } = {}): HandlerContext => ({
      resolve: jest.fn((name: string) => {
        if (name === 'searchStrategies' && !options.missingStrategies) return []
        if (name === 'em' && !options.missingDb) return mockEm
        if (name === 'searchIndexer') return mockSearchIndexer
        throw new Error(`Unknown service: ${name}`)
      }) as HandlerContext['resolve'],
    })
    const runSkippedJob = (container: HandlerContext = skipContainer()) =>
      handleFulltextIndexJob(job, createMockJobContext(), container)

    beforeEach(() => {
      jest.useFakeTimers({ now: 0 })
      jest.mocked(recordIndexerLog).mockResolvedValue(undefined)
    })

    afterEach(() => {
      jest.useRealTimers()
      jest.mocked(recordIndexerLog).mockReset().mockResolvedValue(undefined)
    })

    it.each([false, true])('renews at each boundary without extending suppression (missingStrategies: %s)', async (missingStrategies) => {
      const container = skipContainer({ missingStrategies })

      await expect(runSkippedJob(container)).resolves.toBeUndefined()
      jest.setSystemTime(cooldownMs - 1)
      await expect(runSkippedJob(container)).resolves.toBeUndefined()
      expect(recordIndexerLog).toHaveBeenCalledTimes(1)
      expect(searchLoggerWarn).toHaveBeenCalledTimes(1)

      jest.setSystemTime(cooldownMs)
      await expect(runSkippedJob(container)).resolves.toBeUndefined()
      expect(recordIndexerLog).toHaveBeenCalledTimes(2)
      jest.setSystemTime(2 * cooldownMs - 1)
      await expect(runSkippedJob(container)).resolves.toBeUndefined()
      expect(recordIndexerLog).toHaveBeenCalledTimes(2)
      jest.setSystemTime(2 * cooldownMs)
      await expect(runSkippedJob(container)).resolves.toBeUndefined()
      expect(recordIndexerLog).toHaveBeenCalledTimes(3)
      expect(searchLoggerWarn).toHaveBeenCalledTimes(3)
      expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    })

    it('keeps reasons independent for the same tenant and job type', async () => {
      const configuredContainer = skipContainer()
      const missingContainer = skipContainer({ missingStrategies: true })
      for (const container of [configuredContainer, missingContainer, configuredContainer, missingContainer]) {
        await runSkippedJob(container)
      }
      expect(recordIndexerLog).toHaveBeenCalledTimes(2)
      expect(jest.mocked(recordIndexerLog).mock.calls.map(([, input]) => input.message)).toEqual([
        'Fulltext strategy not configured (MEILISEARCH_HOST unset?); job skipped without indexing',
        'searchStrategies not available; job skipped without indexing',
      ])
    })

    it('does not renew other tenant or job-type keys prematurely', async () => {
      const container = skipContainer()
      const otherTenantJob = createMockJob<FulltextIndexJobPayload>({ ...job.payload, tenantId: 'tenant-b' })
      const otherTypeJob = createMockJob<FulltextIndexJobPayload>({
        jobType: 'purge',
        tenantId: 'tenant-a',
        entityId: 'test:entity',
      })
      await runSkippedJob(container)
      jest.setSystemTime(cooldownMs - 1)
      await handleFulltextIndexJob(otherTenantJob, createMockJobContext(), container)
      await handleFulltextIndexJob(otherTypeJob, createMockJobContext(), container)
      expect(recordIndexerLog).toHaveBeenCalledTimes(3)

      jest.setSystemTime(cooldownMs)
      await runSkippedJob(container)
      await handleFulltextIndexJob(otherTenantJob, createMockJobContext(), container)
      await handleFulltextIndexJob(otherTypeJob, createMockJobContext(), container)
      expect(recordIndexerLog).toHaveBeenCalledTimes(4)
    })

    it('reserves the cooldown before a concurrent status write completes', async () => {
      let releaseWrite: () => void = () => undefined
      jest.mocked(recordIndexerLog).mockImplementationOnce(() => new Promise<void>((resolve) => {
        releaseWrite = resolve
      }))
      const firstJob = runSkippedJob()
      try {
        await expect(runSkippedJob()).resolves.toBeUndefined()
        expect(recordIndexerLog).toHaveBeenCalledTimes(1)
      } finally {
        releaseWrite()
        await firstJob
      }
    })

    it('renews after a failed status write without rejecting or retrying the skipped job', async () => {
      const actualStatusLog = jest.requireActual<typeof import('@open-mercato/shared/lib/indexers/status-log')>(
        '@open-mercato/shared/lib/indexers/status-log',
      )
      jest.mocked(recordIndexerLog).mockImplementation(actualStatusLog.recordIndexerLog)
      const execute = jest.fn().mockRejectedValueOnce(new Error('database unavailable')).mockResolvedValue([])
      const values = jest.fn().mockReturnValue({ execute })
      mockDb.insertInto.mockReturnValueOnce({ ...createKyselyChain(), values })

      await expect(runSkippedJob()).resolves.toBeUndefined()
      expect(execute).toHaveBeenCalledTimes(1)
      jest.setSystemTime(cooldownMs - 1)
      await expect(runSkippedJob()).resolves.toBeUndefined()
      expect(recordIndexerLog).toHaveBeenCalledTimes(1)

      jest.setSystemTime(cooldownMs)
      await expect(runSkippedJob()).resolves.toBeUndefined()
      expect(recordIndexerLog).toHaveBeenCalledTimes(2)
      expect(mockDb.insertInto).toHaveBeenCalledTimes(2)
      expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    })

    it('renews after a missing DB becomes available without rejecting the skipped job', async () => {
      const actualStatusLog = jest.requireActual<typeof import('@open-mercato/shared/lib/indexers/status-log')>(
        '@open-mercato/shared/lib/indexers/status-log',
      )
      jest.mocked(recordIndexerLog).mockImplementation(actualStatusLog.recordIndexerLog)
      await expect(runSkippedJob(skipContainer({ missingDb: true }))).resolves.toBeUndefined()
      expect(mockDb.insertInto).not.toHaveBeenCalled()

      jest.setSystemTime(cooldownMs - 1)
      await expect(runSkippedJob()).resolves.toBeUndefined()
      expect(recordIndexerLog).toHaveBeenCalledTimes(1)
      expect(mockDb.insertInto).not.toHaveBeenCalled()

      jest.setSystemTime(cooldownMs)
      await expect(runSkippedJob()).resolves.toBeUndefined()
      expect(recordIndexerLog).toHaveBeenCalledTimes(2)
      expect(mockDb.insertInto).toHaveBeenCalledTimes(1)
      expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
    })
  })

  it('should throw when fulltext search is not available', async () => {
    mockFulltextStrategy.isAvailable.mockResolvedValueOnce(false)
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      records: [{ entityId: 'test', recordId: '1' }],
    })
    const ctx = createMockJobContext()

    await expect(handleFulltextIndexJob(job, ctx, mockContainer)).rejects.toThrow(
      'Fulltext search is not available'
    )
  })

  // The organization is the only axis that correlates a fulltext index write with
  // the record it wrote. Dropping it from the audit trail makes every row's
  // organization_id NULL regardless of the record's real organization, which is
  // indistinguishable from a genuinely organization-less write. The vector worker
  // has always logged it; these pin the fulltext worker to the same contract.
  it('records the organization on the status log for a single index', async () => {
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      entityType: 'test:entity',
      recordId: 'rec-1',
    })

    await handleFulltextIndexJob(job, createMockJobContext(), mockContainer)

    expect(recordIndexerLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        handler: 'worker:fulltext:index',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
      }),
    )
  })

  it('records the organization on the status log for a batch index', async () => {
    mockSearchIndexer.indexRecordsById.mockResolvedValueOnce({ indexed: 1, skipped: 0 })
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'batch-index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      records: [{ entityId: 'test:entity', recordId: 'rec-1' }],
    })

    await handleFulltextIndexJob(job, createMockJobContext(), mockContainer)

    expect(recordIndexerLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        handler: 'worker:fulltext:batch-index',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
      }),
    )
  })

  it('records the organization on the error log when indexing throws', async () => {
    mockSearchIndexer.indexRecordById.mockRejectedValueOnce(new Error('boom'))
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'index',
      tenantId: 'tenant-123',
      organizationId: 'org-456',
      entityType: 'test:entity',
      recordId: 'rec-1',
    })

    await expect(handleFulltextIndexJob(job, createMockJobContext(), mockContainer)).rejects.toThrow('boom')

    expect(recordIndexerError).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        handler: 'worker:fulltext:index',
        tenantId: 'tenant-123',
        organizationId: 'org-456',
      }),
    )
  })

  // `delete` and `purge` payloads carry no organization at all, so null here is
  // the honest value rather than a dropped field. Pinned so a later payload
  // change is a deliberate decision, not a silent one.
  it('logs a null organization for a purge, whose payload carries none', async () => {
    const job = createMockJob<FulltextIndexJobPayload>({
      jobType: 'purge',
      tenantId: 'tenant-123',
      entityId: 'test:entity',
    })

    await handleFulltextIndexJob(job, createMockJobContext(), mockContainer)

    expect(recordIndexerLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ handler: 'worker:fulltext:purge', tenantId: 'tenant-123' }),
    )
    const purgeCall = (recordIndexerLog as jest.Mock).mock.calls.find(
      ([, input]) => input?.handler === 'worker:fulltext:purge',
    )
    expect(purgeCall?.[1].organizationId ?? null).toBeNull()
  })

})
