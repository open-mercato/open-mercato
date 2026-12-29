import { registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { QueuedJob } from '@open-mercato/queue'
import { SearchIndexer } from '../../../indexer/search-indexer'
import { SearchService } from '../../../service'
import type { SearchModuleConfig, SearchStrategy } from '../../../types'
import type { FulltextIndexJobPayload } from '../../../queue/fulltext-indexing'
import { handleFulltextIndexJob } from '../workers/fulltext-index.worker'

jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn().mockResolvedValue(undefined),
}))

function createMockStrategy(id: 'fulltext' | 'vector' | 'tokens') {
  return {
    id,
    name: id,
    priority: id === 'fulltext' ? 30 : id === 'vector' ? 20 : 10,
    isAvailable: jest.fn().mockResolvedValue(true),
    ensureReady: jest.fn().mockResolvedValue(undefined),
    search: jest.fn().mockResolvedValue([]),
    index: jest.fn().mockResolvedValue(undefined),
    bulkIndex: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    purge: jest.fn().mockResolvedValue(undefined),
  } satisfies SearchStrategy
}

function createHarness(moduleConfigs: SearchModuleConfig[]) {
  registerSearchModuleConfigs(moduleConfigs)
  const fulltext = createMockStrategy('fulltext')
  const vector = createMockStrategy('vector')
  const tokens = createMockStrategy('tokens')
  const strategies = [fulltext, vector, tokens]
  const searchService = new SearchService({ strategies })
  const query = jest.fn().mockResolvedValue({
    items: [{ id: 'rec-1', name: 'Acme Corp' }],
    total: 1,
  })
  const queryEngine: QueryEngine = { query }
  const searchIndexer = new SearchIndexer(searchService, moduleConfigs, {
    queryEngine,
    encryptedCustomFieldKeysResolver: async () => new Set<string>(),
  })
  const ctx = {
    resolve<T = unknown>(name: string): T {
      if (name === 'searchStrategies') return strategies as T
      if (name === 'searchIndexer') return searchIndexer as T
      if (name === 'searchService') return searchService as T
      throw new Error(`[internal] Service unavailable: ${name}`)
    },
  }
  return { fulltext, vector, tokens, searchService, searchIndexer, query, ctx }
}

afterEach(() => {
  registerSearchModuleConfigs([])
  jest.clearAllMocks()
})

describe('fulltext-index.worker single-record strategy isolation', () => {
  it('writes single-record index jobs exclusively to the fulltext strategy', async () => {
    const { fulltext, vector, tokens, ctx } = createHarness([
      {
        entities: [
          {
            entityId: 'customers:customer_company_profile',
            enabled: true,
            strategies: ['fulltext', 'vector', 'tokens'],
            formatResult: async (buildCtx) => ({ title: String(buildCtx.record.name ?? '') }),
          },
        ],
      },
    ])

    const job: QueuedJob<FulltextIndexJobPayload> = {
      id: 'job-single-1',
      payload: {
        jobType: 'index',
        entityType: 'customers:customer_company_profile',
        recordId: 'rec-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      createdAt: new Date().toISOString(),
    }

    await handleFulltextIndexJob(
      job,
      { jobId: job.id, attemptNumber: 1, queueName: 'fulltext-indexing' },
      ctx,
    )

    expect(fulltext.index).toHaveBeenCalledTimes(1)
    expect(fulltext.index).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: 'customers:customer_company_profile',
        recordId: 'rec-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
    )
    expect(tokens.isAvailable).not.toHaveBeenCalled()
    expect(tokens.index).not.toHaveBeenCalled()
    expect(tokens.bulkIndex).not.toHaveBeenCalled()
    expect(vector.isAvailable).not.toHaveBeenCalled()
    expect(vector.index).not.toHaveBeenCalled()
    expect(vector.bulkIndex).not.toHaveBeenCalled()
  })

  it('skips single-record fulltext jobs without querying when entity excludes fulltext', async () => {
    const { fulltext, vector, tokens, query, ctx } = createHarness([
      {
        entities: [
          {
            entityId: 'customers:customer_company_profile',
            enabled: true,
            strategies: ['tokens'],
          },
        ],
      },
    ])

    const job: QueuedJob<FulltextIndexJobPayload> = {
      id: 'job-single-2',
      payload: {
        jobType: 'index',
        entityType: 'customers:customer_company_profile',
        recordId: 'rec-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      createdAt: new Date().toISOString(),
    }

    await handleFulltextIndexJob(
      job,
      { jobId: job.id, attemptNumber: 1, queueName: 'fulltext-indexing' },
      ctx,
    )

    expect(query).not.toHaveBeenCalled()
    expect(fulltext.index).not.toHaveBeenCalled()
    expect(tokens.index).not.toHaveBeenCalled()
    expect(vector.index).not.toHaveBeenCalled()
  })

  it('preserves multi-strategy indexing when SearchIndexer.indexRecordById is called without strategyId', async () => {
    const { fulltext, vector, tokens, searchIndexer } = createHarness([
      {
        entities: [
          {
            entityId: 'customers:customer_company_profile',
            enabled: true,
            strategies: ['fulltext', 'vector', 'tokens'],
            formatResult: async (buildCtx) => ({ title: String(buildCtx.record.name ?? '') }),
          },
        ],
      },
    ])

    const result = await searchIndexer.indexRecordById({
      entityId: 'customers:customer_company_profile',
      recordId: 'rec-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(result).toEqual({ action: 'indexed' })
    expect(fulltext.index).toHaveBeenCalledTimes(1)
    expect(tokens.index).toHaveBeenCalledTimes(1)
    expect(vector.index).toHaveBeenCalledTimes(1)
  })
})
