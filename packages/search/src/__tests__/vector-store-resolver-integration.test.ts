import { VectorSearchStrategy } from '../strategies/vector.strategy'
import { VectorIndexService } from '../vector/services/vector-index.service'
import {
  VectorStoreProviderError,
  createBindingFromCompatDriver,
  createStaticVectorStoreResolver,
} from '../vector/provider'
import { handleVectorIndexJob } from '../modules/search/workers/vector-index.worker'
import type { VectorDriver, VectorDriverQueryResult } from '../vector/types'
import type { QueuedJob, JobContext } from '@open-mercato/queue'
import type { VectorIndexJobPayload } from '../queue/vector-indexing'

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../modules/search/lib/auto-indexing', () => ({
  resolveAutoIndexingEnabled: jest.fn().mockResolvedValue(true),
}))
jest.mock('../modules/search/lib/embedding-config', () => ({
  resolveEmbeddingRuntimeConfig: jest.fn().mockResolvedValue({ config: null, source: 'env' }),
}))

function createMockDriver(id: 'pgvector' | 'qdrant', overrides: Partial<VectorDriver> = {}): VectorDriver {
  return {
    id,
    ensureReady: jest.fn(async () => undefined),
    upsert: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
    getChecksum: jest.fn(async () => null),
    query: jest.fn(async () => []),
    getTableDimension: jest.fn(async () => 1536),
    getStatus: jest.fn(async () => ({ available: true })),
    isHealthy: jest.fn(async () => true),
    close: jest.fn(async () => undefined),
    ...overrides,
  }
}

describe('vectorStoreResolver core consumer integration', () => {
  it('filters spoofed tenant, disallowed org, disallowed entity, and missing identity hits in VectorSearchStrategy', async () => {
    const hits: Array<VectorDriverQueryResult & { tenantId?: string }> = [
      {
        entityId: 'customers:person',
        recordId: 'valid-org',
        organizationId: 'org-1',
        tenantId: 'tenant-a',
        score: 0.99,
        checksum: 'c1',
        resultTitle: 'Valid Org',
      },
      {
        entityId: 'customers:person',
        recordId: 'valid-global',
        organizationId: null,
        tenantId: 'tenant-a',
        score: 0.95,
        checksum: 'c2',
        resultTitle: 'Valid Global',
      },
      {
        entityId: 'customers:person',
        recordId: 'spoofed-tenant',
        organizationId: 'org-1',
        tenantId: 'tenant-b',
        score: 0.999,
        checksum: 'c3',
        resultTitle: 'Wrong Tenant',
      },
      {
        entityId: 'customers:person',
        recordId: 'wrong-org',
        organizationId: 'org-999',
        tenantId: 'tenant-a',
        score: 0.98,
        checksum: 'c4',
        resultTitle: 'Wrong Org',
      },
      {
        entityId: 'sales:order',
        recordId: 'wrong-entity',
        organizationId: 'org-1',
        tenantId: 'tenant-a',
        score: 0.97,
        checksum: 'c5',
        resultTitle: 'Wrong Entity',
      },
      {
        entityId: 'customers:person',
        recordId: '',
        organizationId: 'org-1',
        tenantId: 'tenant-a',
        score: 0.96,
        checksum: 'c6',
        resultTitle: 'Missing Record ID',
      },
    ]

    const driver = createMockDriver('qdrant', {
      query: jest.fn(async () => hits),
    })
    const strategy = new VectorSearchStrategy(
      { available: true, createEmbedding: async () => [0.1, 0.2] },
      driver,
    )

    const results = await strategy.search('alice', {
      tenantId: 'tenant-a',
      organizationIds: ['org-1'],
      entityTypes: ['customers:person'],
    })

    expect(results.map((result) => result.recordId)).toEqual(['valid-org', 'valid-global'])
  })

  it('routes VectorIndexService through vectorStoreResolver and rejects unqualified driver overrides', async () => {
    const qdrantDriver = createMockDriver('qdrant')
    const pgDriver = createMockDriver('pgvector')

    const resolver = createStaticVectorStoreResolver({
      defaultBinding: createBindingFromCompatDriver({
        driver: qdrantDriver,
        providerId: 'open-mercato/qdrant',
        qualified: true,
      }),
      extraBindings: [
        createBindingFromCompatDriver({
          driver: pgDriver,
          providerId: 'open-mercato/pgvector',
          qualified: true,
        }),
      ],
      selectionMode: 'explicit',
    })

    const service = new VectorIndexService({
      drivers: resolver.getCompatDrivers(),
      resolver,
      embeddingService: { available: true, createEmbedding: async () => [0.1, 0.2] } as never,
      queryEngine: { query: async () => ({ items: [] }) } as never,
      moduleConfigs: [
        {
          entities: [
            { entityId: 'demo:default' as never },
            { entityId: 'demo:pg' as never, driverId: 'pgvector' },
            { entityId: 'demo:chroma' as never, driverId: 'chromadb' },
          ],
        },
      ],
    })

    await service.ensureDriverReady('demo:default' as never)
    expect(qdrantDriver.ensureReady).toHaveBeenCalledTimes(1)

    await service.ensureDriverReady('demo:pg' as never)
    expect(pgDriver.ensureReady).toHaveBeenCalledTimes(1)

    await expect(service.ensureDriverReady('demo:chroma' as never)).rejects.toThrow(
      VectorStoreProviderError,
    )
  })

  it('fails worker indexing explicitly when the active vector store is unreachable instead of falling back', async () => {
    const unreachableQdrant = createMockDriver('qdrant', {
      getStatus: jest.fn(async () => ({ available: false, reason: 'store_unreachable' })),
      isHealthy: jest.fn(async () => false),
    })
    const resolver = createStaticVectorStoreResolver({
      defaultBinding: createBindingFromCompatDriver({
        driver: unreachableQdrant,
        providerId: 'open-mercato/qdrant',
        qualified: true,
      }),
      selectionMode: 'explicit',
    })

    const mockSearchIndexer = {
      indexRecordById: jest.fn(),
      deleteRecord: jest.fn(),
    }
    const ctx = {
      resolve: jest.fn((name: string) => {
        if (name === 'vectorStoreResolver') return resolver
        if (name === 'vectorDrivers') return resolver.getCompatDrivers()
        if (name === 'searchIndexer') return mockSearchIndexer
        if (name === 'vectorEmbeddingService') return { available: true, dimension: 1536, updateConfig: jest.fn() }
        if (name === 'em') return null
        if (name === 'eventBus') return null
        throw new Error(`Unknown ${name}`)
      }),
    }

    const job: QueuedJob<VectorIndexJobPayload> = {
      id: 'job-1',
      createdAt: new Date().toISOString(),
      payload: {
        jobType: 'index',
        entityType: 'customers:person',
        recordId: 'rec-1',
        tenantId: 'tenant-a',
        organizationId: 'org-1',
      },
    }
    const jobCtx: JobContext = { jobId: 'job-1', attemptNumber: 1, queueName: 'vector' }

    await expect(handleVectorIndexJob(job, jobCtx, ctx as never)).rejects.toThrow(
      VectorStoreProviderError,
    )
    expect(mockSearchIndexer.indexRecordById).not.toHaveBeenCalled()
  })
})
