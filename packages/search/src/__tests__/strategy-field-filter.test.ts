import { SearchService } from '../service'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'
import { TokenSearchStrategy } from '../strategies/token.strategy'
import { VectorSearchStrategy } from '../strategies/vector.strategy'
import { createMeilisearchDriver } from '@open-mercato/fulltext-meilisearch'
import type { FullTextSearchDriver } from '../fulltext/types'
import type { VectorDriver } from '../vector/types'
import type { SearchOptions, SearchResult, SearchStrategy } from '../types'

const mockSearchRankedCandidates = jest.fn()
const mockMeiliSearch = jest.fn()

jest.mock('meilisearch', () => ({
  Meilisearch: jest.fn().mockImplementation(() => ({
    index: () => ({
      search: (...args: unknown[]) => mockMeiliSearch(...args),
    }),
  })),
}))

jest.mock('@open-mercato/shared/lib/search/tokenProvider', () => ({
  getActiveSearchTokenProvider: () => ({
    searchRankedCandidates: (...args: unknown[]) => mockSearchRankedCandidates(...args),
  }),
}))

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => {
  const { sql } = jest.requireActual('kysely') as typeof import('kysely')
  return {
    resolveQueryIndexSearchScope: async () => ({
      tenantGlobalEntityTypes: [],
      blockedEntityTypes: [],
    }),
    buildQueryIndexSearchScopePredicate: () => sql<boolean>`true`,
    filterQueryIndexSearchRecords: async (_db: unknown, _scope: unknown, records: unknown[]) => records,
  }
})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ENTITY = 'catalog:catalog_product'

beforeEach(() => {
  mockSearchRankedCandidates.mockReset()
  mockSearchRankedCandidates.mockResolvedValue([])
  mockMeiliSearch.mockReset()
  mockMeiliSearch.mockResolvedValue({ hits: [] })
})

describe('SearchStrategy field allowlist enforcement (#13949)', () => {
  describe('TokenSearchStrategy', () => {
    const db = {} as never

    it('declares supportsFieldFilter and forwards normalized fields to the search token provider', async () => {
      const strategy = new TokenSearchStrategy(db)
      expect(strategy.supportsFieldFilter).toBe(true)

      mockSearchRankedCandidates.mockResolvedValue([
        {
          entityType: PRODUCT_ENTITY,
          recordId: 'prod-1',
          organizationId: ORG_ID,
          matchCount: 1,
        },
      ])

      const results = await strategy.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        entityTypes: [PRODUCT_ENTITY],
        fields: ['title', ' sku ', 'title', ''],
      })

      expect(results).toHaveLength(1)
      expect(mockSearchRankedCandidates).toHaveBeenCalledTimes(1)
      expect(mockSearchRankedCandidates.mock.calls[0][1]).toMatchObject({
        fields: ['title', 'sku'],
      })
    })

    it('omits fields when not specified, preserving staff search across all indexed fields', async () => {
      const strategy = new TokenSearchStrategy(db)
      await strategy.search('85176200', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        entityTypes: [PRODUCT_ENTITY],
      })

      expect(mockSearchRankedCandidates).toHaveBeenCalledTimes(1)
      expect(mockSearchRankedCandidates.mock.calls[0][1]).not.toHaveProperty('fields')
    })

    it('fails closed on empty or whitespace-only fields without calling the provider', async () => {
      const strategy = new TokenSearchStrategy(db)

      await expect(strategy.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: [],
      })).resolves.toEqual([])

      await expect(strategy.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: ['   '],
      })).resolves.toEqual([])

      expect(mockSearchRankedCandidates).not.toHaveBeenCalled()
    })
  })

  describe('FullTextSearchStrategy & Meilisearch driver', () => {
    it('forwards normalized fields when driver declares supportsFieldFilter', async () => {
      const driverSearch = jest.fn(async () => [
        { recordId: 'prod-1', entityId: PRODUCT_ENTITY, score: 0.9, organizationId: ORG_ID },
      ])
      const driver: FullTextSearchDriver = {
        id: 'test-fulltext',
        supportsFieldFilter: true,
        ensureReady: async () => {},
        isHealthy: async () => true,
        search: driverSearch,
        index: async () => {},
        delete: async () => {},
      }
      const strategy = new FullTextSearchStrategy(driver)

      expect(strategy.supportsFieldFilter).toBe(true)
      const results = await strategy.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: ['title', ' subtitle ', 'title'],
      })

      expect(results).toHaveLength(1)
      expect(driverSearch).toHaveBeenCalledWith('merino', expect.objectContaining({
        fields: ['title', 'subtitle'],
      }))
    })

    it('fails closed when driver lacks supportsFieldFilter or when fields is empty', async () => {
      const driverSearch = jest.fn(async () => [
        { recordId: 'prod-1', entityId: PRODUCT_ENTITY, score: 0.9, organizationId: ORG_ID },
      ])
      const legacyDriver: FullTextSearchDriver = {
        id: 'legacy-fulltext',
        ensureReady: async () => {},
        isHealthy: async () => true,
        search: driverSearch,
        index: async () => {},
        delete: async () => {},
      }
      const legacyStrategy = new FullTextSearchStrategy(legacyDriver)

      expect(legacyStrategy.supportsFieldFilter).toBe(false)
      await expect(legacyStrategy.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: ['title'],
      })).resolves.toEqual([])
      expect(driverSearch).not.toHaveBeenCalled()

      const capableStrategy = new FullTextSearchStrategy({ ...legacyDriver, supportsFieldFilter: true })
      await expect(capableStrategy.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: [],
      })).resolves.toEqual([])
      expect(driverSearch).not.toHaveBeenCalled()
    })

    it('passes attributesToSearchOn in Meilisearch driver when fields are supplied and fails closed on empty fields', async () => {
      const driver = createMeilisearchDriver({ host: 'http://127.0.0.1:7700', apiKey: 'test-key' })
      expect(driver.supportsFieldFilter).toBe(true)

      await driver.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: ['title', 'sku'],
      })
      expect(mockMeiliSearch).toHaveBeenCalledWith('merino', expect.objectContaining({
        attributesToSearchOn: ['title', 'sku'],
      }))

      mockMeiliSearch.mockClear()
      await expect(driver.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: [],
      })).resolves.toEqual([])
      expect(mockMeiliSearch).not.toHaveBeenCalled()

      await expect(driver.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: ['*', '_presenter', '_url'],
      })).resolves.toEqual([])
      expect(mockMeiliSearch).not.toHaveBeenCalled()

      await driver.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: ['title', '*', '_presenter'],
      })
      expect(mockMeiliSearch).toHaveBeenCalledWith('merino', expect.objectContaining({
        attributesToSearchOn: ['title'],
      }))
      mockMeiliSearch.mockClear()

      await driver.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(mockMeiliSearch).toHaveBeenCalledTimes(1)
      expect(mockMeiliSearch.mock.calls[0][1]).not.toHaveProperty('attributesToSearchOn')
    })
  })

  describe('VectorSearchStrategy', () => {
    it('fails closed when fields is supplied and preserves unfiltered vector search when omitted', async () => {
      const createEmbedding = jest.fn(async () => [0.1, 0.2, 0.3])
      const driverQuery = jest.fn(async () => [
        {
          entityId: PRODUCT_ENTITY,
          recordId: 'prod-1',
          organizationId: ORG_ID,
          score: 0.95,
          checksum: 'abc',
          resultTitle: 'Merino Sweater',
        },
      ])
      const vectorDriver: VectorDriver = {
        id: 'pgvector',
        supportsIndexDocFilter: true,
        ensureReady: async () => {},
        isHealthy: async () => true,
        upsert: async () => {},
        delete: async () => {},
        query: driverQuery,
        getChecksum: async () => null,
      }
      const strategy = new VectorSearchStrategy({ available: true, createEmbedding }, vectorDriver)

      expect((strategy as SearchStrategy).supportsFieldFilter).not.toBe(true)

      await expect(strategy.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: ['title'],
      })).resolves.toEqual([])
      expect(createEmbedding).not.toHaveBeenCalled()
      expect(driverQuery).not.toHaveBeenCalled()

      const unfiltered = await strategy.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(unfiltered).toHaveLength(1)
      expect(createEmbedding).toHaveBeenCalledTimes(1)
      expect(driverQuery).toHaveBeenCalledTimes(1)
    })
  })

  describe('SearchService', () => {
    function makeStubStrategy(id: string, supportsFieldFilter: boolean): { strategy: SearchStrategy; calls: SearchOptions[] } {
      const calls: SearchOptions[] = []
      const strategy: SearchStrategy = {
        id,
        name: id,
        priority: 10,
        supportsFieldFilter,
        isAvailable: async () => true,
        ensureReady: async () => {},
        index: async () => {},
        delete: async () => {},
        async search(_query: string, options: SearchOptions): Promise<SearchResult[]> {
          calls.push(options)
          return [{ entityId: PRODUCT_ENTITY, recordId: `${id}-1`, score: 1, source: id, organizationId: ORG_ID }]
        },
      }
      return { strategy, calls }
    }

    it('runs only strategies with supportsFieldFilter when options.fields is set and fails closed on empty fields', async () => {
      const capable = makeStubStrategy('tokens', true)
      const incapable = makeStubStrategy('vector', false)
      const service = new SearchService({
        strategies: [capable.strategy, incapable.strategy],
        defaultStrategies: ['tokens', 'vector'],
      })

      const filtered = await service.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: ['title', ' sku ', 'title'],
      })

      expect(filtered.map((item) => item.recordId)).toEqual(['tokens-1'])
      expect(capable.calls).toHaveLength(1)
      expect(capable.calls[0].fields).toEqual(['title', 'sku'])
      expect(incapable.calls).toHaveLength(0)

      const empty = await service.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        fields: [],
      })
      expect(empty).toEqual([])
      expect(capable.calls).toHaveLength(1)

      const unfiltered = await service.search('merino', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      expect(unfiltered.map((item) => item.recordId).sort()).toEqual(['tokens-1', 'vector-1'])
      expect(incapable.calls).toHaveLength(1)
    })
  })
})
