import { registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { SearchIndexer } from '../indexer/search-indexer'
import { SearchService } from '../service'
import { SearchStrategy, SearchResult, IndexableRecord, SearchModuleConfig } from '../types'

/**
 * Create a mock search strategy for testing
 */
function createMockStrategy(overrides: Partial<SearchStrategy> = {}): SearchStrategy {
  return {
    id: 'mock',
    name: 'Mock Strategy',
    priority: 10,
    isAvailable: jest.fn().mockResolvedValue(true),
    ensureReady: jest.fn().mockResolvedValue(undefined),
    search: jest.fn().mockResolvedValue([]),
    index: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    bulkIndex: jest.fn().mockResolvedValue(undefined),
    purge: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

/**
 * Create a mock search result for testing
 */
function createMockResult(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    entityId: 'test:entity',
    recordId: 'rec-123',
    score: 0.9,
    source: 'mock',
    presenter: { title: 'Test Result' },
    ...overrides,
  }
}

/**
 * Create a mock indexable record for testing
 */
function createMockRecord(overrides: Partial<IndexableRecord> = {}): IndexableRecord {
  return {
    entityId: 'test:entity',
    recordId: 'rec-123',
    tenantId: 'tenant-123',
    organizationId: 'org-456',
    fields: { name: 'Test' },
    presenter: { title: 'Test Record' },
    ...overrides,
  }
}

describe('SearchService', () => {
  describe('constructor', () => {
    it('should create service with no strategies', () => {
      const service = new SearchService()
      expect(service.getRegisteredStrategies()).toEqual([])
    })

    it('should create service with provided strategies', () => {
      const strategy = createMockStrategy({ id: 'test' })
      const service = new SearchService({ strategies: [strategy] })
      expect(service.getRegisteredStrategies()).toContain('test')
    })

    it('should use default strategies when not specified', () => {
      const service = new SearchService()
      expect(service.getDefaultStrategies()).toEqual(['tokens'])
    })

    it('should use custom default strategies when provided', () => {
      const service = new SearchService({
        defaultStrategies: ['meilisearch', 'vector'],
      })
      expect(service.getDefaultStrategies()).toEqual(['meilisearch', 'vector'])
    })
  })

  describe('strategy management', () => {
    it('should register a strategy', () => {
      const service = new SearchService()
      const strategy = createMockStrategy({ id: 'new-strategy' })

      service.registerStrategy(strategy)

      expect(service.getRegisteredStrategies()).toContain('new-strategy')
      expect(service.getStrategy('new-strategy')).toBe(strategy)
    })

    it('should unregister a strategy', () => {
      const strategy = createMockStrategy({ id: 'test' })
      const service = new SearchService({ strategies: [strategy] })

      service.unregisterStrategy('test')

      expect(service.getRegisteredStrategies()).not.toContain('test')
      expect(service.getStrategy('test')).toBeUndefined()
    })

    it('should check strategy availability', async () => {
      const availableStrategy = createMockStrategy({
        id: 'available',
        isAvailable: jest.fn().mockResolvedValue(true),
      })
      const unavailableStrategy = createMockStrategy({
        id: 'unavailable',
        isAvailable: jest.fn().mockResolvedValue(false),
      })
      const service = new SearchService({
        strategies: [availableStrategy, unavailableStrategy],
      })

      expect(await service.isStrategyAvailable('available')).toBe(true)
      expect(await service.isStrategyAvailable('unavailable')).toBe(false)
      expect(await service.isStrategyAvailable('nonexistent')).toBe(false)
    })
  })

  describe('search', () => {
    it('should return empty array when no strategies available', async () => {
      const service = new SearchService()

      const results = await service.search('test query', { tenantId: 'tenant-123' })

      expect(results).toEqual([])
    })

    it('should execute search on available strategies', async () => {
      const mockResults = [createMockResult()]
      const strategy = createMockStrategy({
        id: 'test',
        search: jest.fn().mockResolvedValue(mockResults),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['test'],
      })

      const results = await service.search('test query', { tenantId: 'tenant-123' })

      expect(strategy.ensureReady).toHaveBeenCalled()
      expect(strategy.search).toHaveBeenCalledWith('test query', { tenantId: 'tenant-123' })
      expect(results).toHaveLength(1)
      expect(results[0].recordId).toBe('rec-123')
    })

    it('should skip unavailable strategies', async () => {
      const availableStrategy = createMockStrategy({
        id: 'available',
        isAvailable: jest.fn().mockResolvedValue(true),
        search: jest.fn().mockResolvedValue([createMockResult({ source: 'available' })]),
      })
      const unavailableStrategy = createMockStrategy({
        id: 'unavailable',
        isAvailable: jest.fn().mockResolvedValue(false),
        search: jest.fn().mockResolvedValue([createMockResult({ source: 'unavailable' })]),
      })
      const service = new SearchService({
        strategies: [availableStrategy, unavailableStrategy],
        defaultStrategies: ['available', 'unavailable'],
      })

      const results = await service.search('test', { tenantId: 'tenant-123' })

      expect(unavailableStrategy.search).not.toHaveBeenCalled()
      expect(results.every((r) => r.source === 'available')).toBe(true)
    })

    it('should merge results from multiple strategies', async () => {
      const strategy1 = createMockStrategy({
        id: 'strategy1',
        priority: 20,
        search: jest.fn().mockResolvedValue([
          createMockResult({ recordId: 'rec-1', source: 'strategy1', score: 0.9 }),
        ]),
      })
      const strategy2 = createMockStrategy({
        id: 'strategy2',
        priority: 10,
        search: jest.fn().mockResolvedValue([
          createMockResult({ recordId: 'rec-2', source: 'strategy2', score: 0.8 }),
        ]),
      })
      const service = new SearchService({
        strategies: [strategy1, strategy2],
        defaultStrategies: ['strategy1', 'strategy2'],
      })

      const results = await service.search('test', { tenantId: 'tenant-123' })

      expect(results).toHaveLength(2)
    })

    it('should handle strategy search failures gracefully', async () => {
      const failingStrategy = createMockStrategy({
        id: 'failing',
        search: jest.fn().mockRejectedValue(new Error('Search failed')),
      })
      const workingStrategy = createMockStrategy({
        id: 'working',
        search: jest.fn().mockResolvedValue([createMockResult({ source: 'working' })]),
      })
      const service = new SearchService({
        strategies: [failingStrategy, workingStrategy],
        defaultStrategies: ['failing', 'working'],
      })

      const results = await service.search('test', { tenantId: 'tenant-123' })

      // Should return results from working strategy despite failing strategy
      expect(results).toHaveLength(1)
      expect(results[0].source).toBe('working')
    })

    it('fails the whole search when one strategy throws an encryption-unavailable error (D48)', async () => {
      const unavailable = new EncryptionUnavailableError()
      const failingStrategy = createMockStrategy({ id: 'failing', search: jest.fn().mockRejectedValue(unavailable) })
      const workingStrategy = createMockStrategy({
        id: 'working',
        search: jest.fn().mockResolvedValue([createMockResult({ source: 'working' })]),
      })
      const presenterEnricher = jest.fn()
      const service = new SearchService({
        strategies: [workingStrategy, failingStrategy],
        defaultStrategies: ['working', 'failing'],
        presenterEnricher,
      })

      await expect(service.search('test', { tenantId: 'tenant-123' })).rejects.toBe(unavailable)
      expect(presenterEnricher).not.toHaveBeenCalled()
    })

    it('should use fallback strategy when no default strategies available', async () => {
      const fallbackStrategy = createMockStrategy({
        id: 'fallback',
        search: jest.fn().mockResolvedValue([createMockResult({ source: 'fallback' })]),
      })
      const unavailableStrategy = createMockStrategy({
        id: 'primary',
        isAvailable: jest.fn().mockResolvedValue(false),
      })
      const service = new SearchService({
        strategies: [unavailableStrategy, fallbackStrategy],
        defaultStrategies: ['primary'],
        fallbackStrategy: 'fallback',
      })

      const results = await service.search('test', { tenantId: 'tenant-123' })

      expect(results).toHaveLength(1)
      expect(results[0].source).toBe('fallback')
    })

    it('should drop cross-organization results for scoped multi-org searches', async () => {
      const strategy = createMockStrategy({
        id: 'test',
        search: jest.fn().mockResolvedValue([
          createMockResult({ recordId: 'rec-a', organizationId: 'org-A' }),
          createMockResult({ recordId: 'rec-b', organizationId: 'org-B' }),
          createMockResult({ recordId: 'rec-c', organizationId: 'org-C' }),
          createMockResult({ recordId: 'rec-unknown', organizationId: undefined }),
        ]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['test'],
      })

      const results = await service.search('test', {
        tenantId: 'tenant-123',
        organizationIds: ['org-A', 'org-B'],
      })

      expect(results.map((result) => result.recordId)).toEqual(['rec-a', 'rec-b'])
    })

    it('fuses only declared catalogue hits across tokens, vectors and fulltext after scope filtering', async () => {
      const entityId = 'feature_toggles:feature_toggle'
      const strategy = (id: string, organizationId: string | null, title: string) => createMockStrategy({
        id,
        search: jest.fn().mockResolvedValue([createMockResult({ entityId, source: id, organizationId, presenter: { title } })]),
      })
      const service = new SearchService({ strategies: [
        strategy('tokens', null, 'Canonical'),
        strategy('vector', 'org-456', 'Vector'),
        strategy('fulltext', 'org-456', 'Fulltext'),
        strategy('foreign', 'org-foreign', 'Forbidden'),
      ], defaultStrategies: ['tokens', 'vector', 'fulltext', 'foreign'] })

      const results = await service.search('catalogue', { tenantId: 'tenant-123', organizationId: 'org-456' })
      expect(results).toHaveLength(1)
      expect(results[0].organizationId).toBeNull()
      expect(new Set(results[0].metadata?._sources as string[])).toEqual(new Set(['tokens', 'vector', 'fulltext']))
      expect(results[0].presenter?.title).not.toBe('Forbidden')
    })

    it('counts one catalogue contribution per strategy when several organizations hold a vector', async () => {
      const entityId = 'feature_toggles:feature_toggle'
      const strategy = createMockStrategy({ id: 'vector', search: jest.fn().mockResolvedValue([
        createMockResult({ entityId, source: 'vector', organizationId: 'org-456' }),
        createMockResult({ entityId, source: 'vector', organizationId: 'org-789' }),
      ]) })
      const service = new SearchService({ strategies: [strategy], defaultStrategies: ['vector'] })
      const results = await service.search('catalogue', { tenantId: 'tenant-123' })
      expect(results).toHaveLength(1)
      expect(results[0].score).toBeCloseTo(1 / 61)
      expect(results[0].metadata?._sources).toEqual(['vector'])
    })

    it('keeps ordinary organization identities separate when searching all organizations', async () => {
      const strategy = createMockStrategy({ search: jest.fn().mockResolvedValue([
        createMockResult({ organizationId: 'org-456' }),
        createMockResult({ organizationId: 'org-789' }),
      ]) })
      const service = new SearchService({ strategies: [strategy], defaultStrategies: ['mock'] })
      const results = await service.search('ordinary', { tenantId: 'tenant-123' })
      expect(results.map((result) => result.organizationId).sort()).toEqual(['org-456', 'org-789'])
    })

    it('quarantines private artifacts before provider ranking and enrichment while keeping scoped synthetic inputs', async () => {
      const scopeModule = await import('@open-mercato/core/modules/query_index/lib/search-scope')
      const resolveScope = jest.mocked(scopeModule.resolveQueryIndexSearchScope).mockResolvedValueOnce({
        searchableEntityTypes: ['feature_toggles:feature_toggle'],
        blockedEntityTypes: ['directory:tenant'], tenantGlobalEntityTypes: ['feature_toggles:feature_toggle'],
      })
      try {
        const strategy = createMockStrategy({ id: 'test', search: jest.fn().mockResolvedValue([
          createMockResult({ entityId: 'directory:tenant', recordId: 'private', organizationId: 'org-A' }),
          createMockResult({ entityId: 'provider:remote_record', recordId: 'remote', organizationId: 'org-A' }),
        ]) })
        const presenterEnricher = jest.fn(async (results: SearchResult[]) => results)
        const service = new SearchService({ strategies: [strategy], defaultStrategies: ['test'], presenterEnricher })
        const results = await service.search('secret', { tenantId: 'victim-tenant', organizationId: 'org-A', entityTypes: ['directory:tenant', 'provider:remote_record'], limit: 1 })
        expect(strategy.search).toHaveBeenCalledWith('secret', expect.objectContaining({ entityTypes: ['provider:remote_record'], limit: 1 }))
        expect(results.map((result) => result.recordId)).toEqual(['remote'])
        expect(presenterEnricher).toHaveBeenCalledWith([expect.objectContaining({ recordId: 'remote' })], 'victim-tenant', 'org-A')
      } finally {
        resolveScope.mockClear()
      }
    })

    it('keeps an organization-less hit only for a declared platform-wide catalogue', async () => {
      const strategy = createMockStrategy({
        id: 'test',
        search: jest.fn().mockResolvedValue([
          createMockResult({ entityId: 'feature_toggles:feature_toggle', recordId: 'toggle-1', organizationId: null }),
          createMockResult({ entityId: 'directory:tenant', recordId: 'tenant-row', organizationId: null }),
          createMockResult({ recordId: 'rec-a', organizationId: 'org-A' }),
          createMockResult({ recordId: 'rec-b', organizationId: 'org-B' }),
        ]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['test'],
      })

      const results = await service.search('test', {
        tenantId: 'tenant-123',
        organizationId: 'org-A',
      })

      expect(results.map((result) => result.recordId).sort()).toEqual(['rec-a', 'toggle-1'])
    })

    it('should fail closed for an empty organization allowlist', async () => {
      const strategy = createMockStrategy({
        id: 'test',
        search: jest.fn().mockResolvedValue([
          createMockResult({ recordId: 'rec-a', organizationId: 'org-A' }),
        ]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['test'],
      })

      const results = await service.search('test', {
        tenantId: 'tenant-123',
        organizationIds: [],
      })

      expect(results).toEqual([])
      expect(strategy.search).not.toHaveBeenCalled()
    })

    it('should enrich results when navigation metadata is missing even if presenter title exists', async () => {
      const strategy = createMockStrategy({
        id: 'test',
        search: jest.fn().mockResolvedValue([
          createMockResult({
            presenter: { title: 'Needs Link' },
            url: undefined,
            links: [],
          }),
        ]),
      })
      const presenterEnricher = jest.fn().mockResolvedValue([
        createMockResult({
          presenter: { title: 'Needs Link' },
          url: '/backend/test/rec-123',
          links: [{ href: '/backend/test/rec-123/edit', label: 'Edit', kind: 'secondary' }],
        }),
      ])
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['test'],
        presenterEnricher,
      })

      const results = await service.search('test', { tenantId: 'tenant-123' })

      expect(presenterEnricher).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            recordId: 'rec-123',
            presenter: { title: 'Needs Link' },
            url: undefined,
            links: [],
          }),
        ]),
        'tenant-123',
        undefined,
      )
      expect(results[0].url).toBe('/backend/test/rec-123')
      expect(results[0].links).toEqual([
        { href: '/backend/test/rec-123/edit', label: 'Edit', kind: 'secondary' },
      ])
    })

    it('rethrows an encryption-unavailable error from the presenter enricher so the route answers 503', async () => {
      const strategy = createMockStrategy({ id: 'test', search: jest.fn().mockResolvedValue([createMockResult()]) })
      const unavailable = new EncryptionUnavailableError()
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['test'],
        presenterEnricher: jest.fn().mockRejectedValue(unavailable),
      })

      await expect(service.search('test', { tenantId: 'tenant-123' })).rejects.toBe(unavailable)
    })

    it('keeps the unenriched results when the presenter enricher fails for another reason', async () => {
      const strategy = createMockStrategy({ id: 'test', search: jest.fn().mockResolvedValue([createMockResult()]) })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['test'],
        presenterEnricher: jest.fn().mockRejectedValue(new Error('boom')),
      })

      const results = await service.search('test', { tenantId: 'tenant-123' })
      expect(results.map((result) => result.recordId)).toEqual(['rec-123'])
    })
  })

  describe('index', () => {
    it('should index record on all available strategies', async () => {
      const strategy1 = createMockStrategy({ id: 'strategy1' })
      const strategy2 = createMockStrategy({ id: 'strategy2' })
      const service = new SearchService({
        strategies: [strategy1, strategy2],
      })
      const record = createMockRecord()

      await service.index(record)

      expect(strategy1.index).toHaveBeenCalledWith(record)
      expect(strategy2.index).toHaveBeenCalledWith(record)
    })

    it('should skip unavailable strategies', async () => {
      const availableStrategy = createMockStrategy({
        id: 'available',
        isAvailable: jest.fn().mockResolvedValue(true),
      })
      const unavailableStrategy = createMockStrategy({
        id: 'unavailable',
        isAvailable: jest.fn().mockResolvedValue(false),
      })
      const service = new SearchService({
        strategies: [availableStrategy, unavailableStrategy],
      })
      const record = createMockRecord()

      await service.index(record)

      expect(availableStrategy.index).toHaveBeenCalled()
      expect(unavailableStrategy.index).not.toHaveBeenCalled()
    })

    // issue #3103: a strategy index failure must surface to the caller so the
    // queue worker re-throws and the job is retried instead of silently completing.
    it('should reject when a strategy index fails (so the queue can retry)', async () => {
      const strategy = createMockStrategy({
        id: 'vector',
        index: jest.fn().mockRejectedValue(new Error('sorry, too many clients already')),
      })
      const service = new SearchService({ strategies: [strategy] })

      await expect(service.index(createMockRecord())).rejects.toThrow(
        'Search index failed for 1 strategy(ies): vector (sorry, too many clients already)'
      )
    })

    it('should still reject when only one of several strategies fails', async () => {
      const ok = createMockStrategy({ id: 'tokens', index: jest.fn().mockResolvedValue(undefined) })
      const failing = createMockStrategy({
        id: 'vector',
        index: jest.fn().mockRejectedValue(new Error('embedding provider blip')),
      })
      const service = new SearchService({ strategies: [ok, failing] })

      await expect(service.index(createMockRecord())).rejects.toThrow(
        'Search index failed for 1 strategy(ies): vector (embedding provider blip)'
      )
      // Successful strategies still commit their work.
      expect(ok.index).toHaveBeenCalled()
    })

    it('should preserve the original strategy errors on the thrown AggregateError', async () => {
      const cause = new Error('sorry, too many clients already')
      const strategy = createMockStrategy({ id: 'vector', index: jest.fn().mockRejectedValue(cause) })
      const service = new SearchService({ strategies: [strategy] })

      await expect(service.index(createMockRecord())).rejects.toMatchObject({
        errors: [cause],
      })
    })

    it('should resolve when all strategies succeed', async () => {
      const strategy = createMockStrategy({ id: 'tokens', index: jest.fn().mockResolvedValue(undefined) })
      const service = new SearchService({ strategies: [strategy] })

      await expect(service.index(createMockRecord())).resolves.toBeUndefined()
    })
  })

  describe('bulkIndex', () => {
    it('should bulk index records on strategies that support it', async () => {
      const strategy = createMockStrategy({
        id: 'test',
        bulkIndex: jest.fn().mockResolvedValue(undefined),
      })
      const service = new SearchService({ strategies: [strategy] })
      const records = [createMockRecord({ recordId: 'rec-1' }), createMockRecord({ recordId: 'rec-2' })]

      await service.bulkIndex(records)

      expect(strategy.bulkIndex).toHaveBeenCalledWith(records)
    })

    it('should fallback to individual indexing when bulkIndex not supported', async () => {
      const strategy = createMockStrategy({
        id: 'test',
        bulkIndex: undefined,
        index: jest.fn().mockResolvedValue(undefined),
      })
      const service = new SearchService({ strategies: [strategy] })
      const records = [createMockRecord({ recordId: 'rec-1' }), createMockRecord({ recordId: 'rec-2' })]

      await service.bulkIndex(records)

      expect(strategy.index).toHaveBeenCalledTimes(2)
    })

    it('should bound in-flight writes when falling back to individual indexing', async () => {
      let inFlight = 0
      let peakInFlight = 0
      const strategy = createMockStrategy({
        id: 'test',
        bulkIndex: undefined,
        index: jest.fn(async () => {
          inFlight++
          peakInFlight = Math.max(peakInFlight, inFlight)
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          inFlight--
        }),
      })
      const service = new SearchService({ strategies: [strategy] })
      const records = Array.from({ length: 50 }, (_, index) =>
        createMockRecord({ recordId: `rec-${index}` }),
      )

      await service.bulkIndex(records)

      expect(strategy.index).toHaveBeenCalledTimes(50)
      expect(peakInFlight).toBeLessThanOrEqual(4)
    })

    it('should do nothing when records array is empty', async () => {
      const strategy = createMockStrategy({ id: 'test' })
      const service = new SearchService({ strategies: [strategy] })

      await service.bulkIndex([])

      expect(strategy.bulkIndex).not.toHaveBeenCalled()
      expect(strategy.index).not.toHaveBeenCalled()
    })

    it('should throw error when strategy bulkIndex fails', async () => {
      const strategy = createMockStrategy({
        id: 'failing-strategy',
        bulkIndex: jest.fn().mockRejectedValue(new Error('Index strategy failed')),
      })
      const service = new SearchService({ strategies: [strategy] })
      const records = [createMockRecord({ recordId: 'rec-1' })]

      await expect(service.bulkIndex(records)).rejects.toThrow(
        'Bulk indexing failed for 1 strategy(ies): failing-strategy (Index strategy failed)'
      )
    })

    it('should throw error when multiple strategies fail', async () => {
      const strategy1 = createMockStrategy({
        id: 'failing1',
        bulkIndex: jest.fn().mockRejectedValue(new Error('First failure')),
      })
      const strategy2 = createMockStrategy({
        id: 'failing2',
        bulkIndex: jest.fn().mockRejectedValue(new Error('Second failure')),
      })
      const service = new SearchService({ strategies: [strategy1, strategy2] })
      const records = [createMockRecord({ recordId: 'rec-1' })]

      await expect(service.bulkIndex(records)).rejects.toThrow(
        'Bulk indexing failed for 2 strategy(ies): failing1 (First failure), failing2 (Second failure)'
      )
    })
  })

  describe('delete', () => {
    it('should delete from all available strategies', async () => {
      const strategy1 = createMockStrategy({ id: 'strategy1' })
      const strategy2 = createMockStrategy({ id: 'strategy2' })
      const service = new SearchService({
        strategies: [strategy1, strategy2],
      })

      await service.delete('test:entity', 'rec-123', 'tenant-123')

      expect(strategy1.delete).toHaveBeenCalledWith('test:entity', 'rec-123', 'tenant-123')
      expect(strategy2.delete).toHaveBeenCalledWith('test:entity', 'rec-123', 'tenant-123')
    })

    // issue #3103: deletes must also surface failures so removals are retried.
    it('should reject when a strategy delete fails (so the queue can retry)', async () => {
      const strategy = createMockStrategy({
        id: 'fulltext',
        delete: jest.fn().mockRejectedValue(new Error('connection reset')),
      })
      const service = new SearchService({ strategies: [strategy] })

      await expect(service.delete('test:entity', 'rec-123', 'tenant-123')).rejects.toThrow(
        'Search delete failed for 1 strategy(ies): fulltext (connection reset)'
      )
    })
  })

  describe('purge', () => {
    it('should purge from strategies that support it', async () => {
      const strategyWithPurge = createMockStrategy({
        id: 'with-purge',
        purge: jest.fn().mockResolvedValue(undefined),
      })
      const strategyWithoutPurge = createMockStrategy({
        id: 'without-purge',
        purge: undefined,
      })
      const service = new SearchService({
        strategies: [strategyWithPurge, strategyWithoutPurge],
      })

      await service.purge('test:entity', 'tenant-123')

      // organizationId is forwarded as undefined for a tenant-wide purge (issue #2935)
      expect(strategyWithPurge.purge).toHaveBeenCalledWith('test:entity', 'tenant-123', undefined)
    })

    // issue #3103: purge failures must surface so the reindex job is retried.
    it('should reject when a strategy purge fails (so the queue can retry)', async () => {
      const strategy = createMockStrategy({
        id: 'tokens',
        purge: jest.fn().mockRejectedValue(new Error('sorry, too many clients already')),
      })
      const service = new SearchService({ strategies: [strategy] })

      await expect(service.purge('test:entity', 'tenant-123')).rejects.toThrow(
        'Search purge failed for 1 strategy(ies): tokens (sorry, too many clients already)'
      )
    })
  })

  describe('availability checks (issue #1404)', () => {
    it('runs strategy availability probes in parallel, not sequentially', async () => {
      const probeTimings: Record<string, { start: number; end: number }> = {}
      const makeSlowStrategy = (id: string, delayMs: number) =>
        createMockStrategy({
          id,
          isAvailable: jest.fn().mockImplementation(async () => {
            const start = Date.now()
            await new Promise((resolve) => setTimeout(resolve, delayMs))
            probeTimings[id] = { start, end: Date.now() }
            return true
          }),
          search: jest.fn().mockResolvedValue([]),
        })

      const slowA = makeSlowStrategy('slow-a', 60)
      const slowB = makeSlowStrategy('slow-b', 60)
      const slowC = makeSlowStrategy('slow-c', 60)
      const service = new SearchService({
        strategies: [slowA, slowB, slowC],
        defaultStrategies: ['slow-a', 'slow-b', 'slow-c'],
        availabilityCacheTtlMs: 0,
      })

      jest.useFakeTimers({ now: 0 })
      try {
        const start = Date.now()
        const search = service.search('q', { tenantId: 't-1' })
        await jest.runAllTimersAsync()
        await search
        const elapsed = Date.now() - start
        const timings = Object.values(probeTimings)
        const latestStart = Math.max(...timings.map((timing) => timing.start))
        const earliestEnd = Math.min(...timings.map((timing) => timing.end))

        expect(timings).toHaveLength(3)
        expect(latestStart).toBeLessThan(earliestEnd)
        expect(elapsed).toBeLessThan(120)
        expect(slowA.isAvailable).toHaveBeenCalledTimes(1)
        expect(slowB.isAvailable).toHaveBeenCalledTimes(1)
        expect(slowC.isAvailable).toHaveBeenCalledTimes(1)
      } finally {
        jest.useRealTimers()
      }
    })

    it('caches positive availability checks within the TTL window', async () => {
      const strategy = createMockStrategy({
        id: 'cached',
        isAvailable: jest.fn().mockResolvedValue(true),
        search: jest.fn().mockResolvedValue([]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['cached'],
        availabilityCacheTtlMs: 60_000,
      })

      await service.search('q', { tenantId: 't-1' })
      await service.search('q', { tenantId: 't-1' })
      await service.search('q', { tenantId: 't-1' })

      expect(strategy.isAvailable).toHaveBeenCalledTimes(1)
    })

    it('caches negative availability checks within the TTL window', async () => {
      const strategy = createMockStrategy({
        id: 'down',
        isAvailable: jest.fn().mockResolvedValue(false),
        search: jest.fn().mockResolvedValue([]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['down'],
        availabilityCacheTtlMs: 60_000,
      })

      await service.search('q', { tenantId: 't-1' })
      await service.search('q', { tenantId: 't-1' })

      expect(strategy.isAvailable).toHaveBeenCalledTimes(1)
    })

    it('caches thrown availability errors as unavailable within the TTL window', async () => {
      const strategy = createMockStrategy({
        id: 'flaky',
        isAvailable: jest.fn().mockRejectedValue(new Error('boom')),
        search: jest.fn().mockResolvedValue([]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['flaky'],
        availabilityCacheTtlMs: 60_000,
      })

      const r1 = await service.search('q', { tenantId: 't-1' })
      const r2 = await service.search('q', { tenantId: 't-1' })

      expect(r1).toEqual([])
      expect(r2).toEqual([])
      expect(strategy.isAvailable).toHaveBeenCalledTimes(1)
      expect(strategy.search).not.toHaveBeenCalled()
    })

    it('coalesces concurrent probes of the same strategy onto a single in-flight call', async () => {
      let resolveProbe: ((value: boolean) => void) | undefined
      const strategy = createMockStrategy({
        id: 'coalesced',
        isAvailable: jest.fn().mockImplementation(
          () =>
            new Promise<boolean>((resolve) => {
              resolveProbe = resolve
            }),
        ),
        search: jest.fn().mockResolvedValue([]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['coalesced'],
        availabilityCacheTtlMs: 0,
      })

      const p1 = service.search('q', { tenantId: 't-1' })
      const p2 = service.search('q', { tenantId: 't-1' })
      const p3 = service.isStrategyAvailable('coalesced')

      // Wait a tick so all three callers register their probes.
      await new Promise((resolve) => setTimeout(resolve, 5))
      resolveProbe?.(true)
      await Promise.all([p1, p2, p3])

      expect(strategy.isAvailable).toHaveBeenCalledTimes(1)
    })

    it('invalidates the availability cache on demand', async () => {
      const strategy = createMockStrategy({
        id: 'invalidated',
        isAvailable: jest.fn().mockResolvedValue(true),
        search: jest.fn().mockResolvedValue([]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['invalidated'],
        availabilityCacheTtlMs: 60_000,
      })

      await service.search('q', { tenantId: 't-1' })
      service.invalidateAvailabilityCache('invalidated')
      await service.search('q', { tenantId: 't-1' })

      expect(strategy.isAvailable).toHaveBeenCalledTimes(2)
    })

    it('invalidates cached availability when a strategy is unregistered and re-registered', async () => {
      const strategy = createMockStrategy({
        id: 'reregistered',
        isAvailable: jest.fn().mockResolvedValue(true),
        search: jest.fn().mockResolvedValue([]),
      })
      const service = new SearchService({
        strategies: [strategy],
        defaultStrategies: ['reregistered'],
        availabilityCacheTtlMs: 60_000,
      })

      await service.search('q', { tenantId: 't-1' })
      service.unregisterStrategy('reregistered')
      service.registerStrategy(strategy)
      await service.search('q', { tenantId: 't-1' })

      expect(strategy.isAvailable).toHaveBeenCalledTimes(2)
    })
  })
})

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => ({
  buildQueryIndexSearchScopePredicate: () => jest.requireActual('kysely').sql`true`,
  filterQueryIndexSearchRecords: async (_database: unknown, _scope: unknown, records: unknown[]) => records,
  resolveQueryIndexSearchScope: jest.fn(async () => ({
    blockedEntityTypes: [],
    tenantGlobalEntityTypes: jest.requireActual('@open-mercato/core/modules/query_index/lib/tenant-global').listTenantGlobalEntityTypes(),
  })),
}))

describe('entity strategy pins on writes', () => {
  afterEach(() => registerSearchModuleConfigs([]))

  it('does not send a pinned record to the embedding strategy', async () => {
    registerSearchModuleConfigs([{ entities: [{ entityId: 'test:entity', strategies: ['fulltext'] }] }])
    const fulltext = createMockStrategy({ id: 'fulltext' })
    const vector = createMockStrategy({ id: 'vector' })
    const service = new SearchService({ strategies: [fulltext, vector] })
    const record = createMockRecord({ text: 'Private content not authorized for embedding' })

    await service.index(record)

    expect(fulltext.index).toHaveBeenCalledWith(record)
    expect(vector.index).not.toHaveBeenCalled()
  })

  it('enforces a pin through the config-aware indexer entry point', async () => {
    const configs: SearchModuleConfig[] = [{ entities: [{ entityId: 'test:entity', strategies: ['fulltext'],
      buildSource: () => ({ text: 'Text intended only for the selected writer', checksumSource: 'revision-1' }),
    }] }]
    registerSearchModuleConfigs(configs)
    const fulltext = createMockStrategy({ id: 'fulltext' })
    const vector = createMockStrategy({ id: 'vector' })
    const service = new SearchService({ strategies: [fulltext, vector] })
    const indexer = new SearchIndexer(service, configs)

    await indexer.indexRecord({ entityId: 'test:entity', recordId: 'rec-123', tenantId: 'tenant-123', record: { name: 'Title' } })

    expect(fulltext.index).toHaveBeenCalledTimes(1)
    expect(vector.index).not.toHaveBeenCalled()
  })

  it('does not fall back when the only permitted writer is unavailable', async () => {
    registerSearchModuleConfigs([{ entities: [{ entityId: 'test:entity', strategies: ['fulltext'] }] }])
    const fulltext = createMockStrategy({ id: 'fulltext', isAvailable: jest.fn().mockResolvedValue(false) })
    const vector = createMockStrategy({ id: 'vector' })
    const service = new SearchService({ strategies: [fulltext, vector], fallbackStrategy: 'vector' })
    await service.index(createMockRecord())
    await service.bulkIndex([createMockRecord()])
    expect(fulltext.index).not.toHaveBeenCalled()
    expect(vector.index).not.toHaveBeenCalled()
    expect(vector.bulkIndex).not.toHaveBeenCalled()
  })

  it.each([true, false])('filters mixed bulk records with native bulk support %s', async (nativeBulk) => {
    registerSearchModuleConfigs([{ entities: [
      { entityId: 'test:entity', strategies: ['fulltext'] },
      { entityId: 'test:disabled', strategies: [] },
    ] }])
    const fulltext = createMockStrategy({ id: 'fulltext' })
    const vector = createMockStrategy({ id: 'vector', ...(nativeBulk ? {} : { bulkIndex: undefined }) })
    const service = new SearchService({ strategies: [fulltext, vector] })
    const pinned = createMockRecord()
    const unpinned = createMockRecord({ entityId: 'test:unpinned', recordId: 'public' })
    const disabled = createMockRecord({ entityId: 'test:disabled', recordId: 'disabled' })

    await service.bulkIndex([pinned, unpinned, disabled])

    expect(fulltext.bulkIndex).toHaveBeenCalledWith([pinned, unpinned])
    if (nativeBulk) {
      expect(vector.bulkIndex).toHaveBeenCalledWith([unpinned])
    } else {
      expect(vector.index).toHaveBeenCalledTimes(1)
      expect(vector.index).toHaveBeenCalledWith(unpinned)
    }
  })

  it('keeps cleanup unrestricted and unpinned direct writes unchanged', async () => {
    registerSearchModuleConfigs([{ entities: [{ entityId: 'test:entity', strategies: [] }] }])
    const vector = createMockStrategy({ id: 'vector' })
    const service = new SearchService({ strategies: [vector] })
    await service.index(createMockRecord())
    await service.bulkIndex([createMockRecord()])
    expect(vector.index).not.toHaveBeenCalled()
    expect(vector.bulkIndex).not.toHaveBeenCalled()
    await service.index(createMockRecord({ entityId: 'test:unpinned' }))
    expect(vector.index).toHaveBeenCalledTimes(1)
    await service.delete('test:entity', 'rec-123', 'tenant-123')
    expect(vector.delete).toHaveBeenCalledWith('test:entity', 'rec-123', 'tenant-123')
  })
})

describe('result visibility filter', () => {
  const viewer = { auth: { sub: 'user-1', tenantId: 'tenant-123', orgId: 'org-456' }, container: {} }
  const gated = createMockResult({ entityId: 'test:gated', recordId: 'gated-1', organizationId: 'org-456' })
  const gatedHidden = createMockResult({ entityId: 'test:gated', recordId: 'gated-2', organizationId: 'org-456' })
  const open = createMockResult({ entityId: 'test:open', recordId: 'open-1', organizationId: 'org-456' })

  function createService(filterResults: jest.Mock) {
    const strategy = createMockStrategy({ search: jest.fn().mockResolvedValue([gated, gatedHidden, open]) })
    return new SearchService({
      strategies: [strategy],
      defaultStrategies: ['mock'],
      resolveResultFilter: (entityId) => (entityId === 'test:gated' ? filterResults : undefined),
    })
  }

  function recordIds(results: SearchResult[]): string[] {
    return results.map((result) => result.recordId).sort()
  }

  it('keeps only the results the hook returns and passes the caller', async () => {
    const filterResults = jest.fn(async ({ results }: { results: SearchResult[] }) =>
      results.filter((result) => result.recordId === 'gated-1'),
    )
    const results = await createService(filterResults).search('q', { tenantId: 'tenant-123', organizationIds: ['org-456'], viewer })
    expect(recordIds(results)).toEqual(['gated-1', 'open-1'])
    expect(filterResults).toHaveBeenCalledTimes(1)
    expect(filterResults.mock.calls[0][0]).toMatchObject({
      entityId: 'test:gated',
      tenantId: 'tenant-123',
      organizationIds: ['org-456'],
      viewer,
    })
    expect(recordIds(filterResults.mock.calls[0][0].results)).toEqual(['gated-1', 'gated-2'])
  })

  it('tries the next token page with the same scope when visibility filters the full first page', async () => {
    const anotherVisibleResult = { ...gated, recordId: 'gated-3', source: 'tokens' }
    const filterResults = jest.fn(({ results }: { results: SearchResult[] }) =>
      results.filter((result) => result.recordId !== gatedHidden.recordId),
    )
    const search = jest.fn()
      .mockResolvedValueOnce([{ ...gatedHidden, source: 'tokens' }])
      .mockResolvedValueOnce([{ ...gated, source: 'tokens' }, anotherVisibleResult, { ...gatedHidden, source: 'tokens' }])
    const service = new SearchService({
      strategies: [createMockStrategy({ id: 'tokens', search })],
      resolveResultFilter: (entityId) => entityId === gated.entityId ? filterResults : undefined,
    })
    const scope = { tenantId: 'tenant-123', organizationIds: ['org-456'], viewer }

    const results = await service.search('q', { ...scope, limit: 1 })

    expect(recordIds(results)).toEqual(['gated-1'])
    expect(search).toHaveBeenCalledTimes(2)
    expect(search).toHaveBeenNthCalledWith(2, 'q', expect.objectContaining({ ...scope, offset: 1, limit: 100 }))
    expect(filterResults).toHaveBeenCalledTimes(2)
    expect(filterResults.mock.calls[1][0]).toMatchObject(scope)
  })

  it('does not continue when the token strategy already exhausted its candidates', async () => {
    const search = jest.fn().mockResolvedValue([{ ...gatedHidden, source: 'tokens' }])
    const service = new SearchService({
      strategies: [createMockStrategy({ id: 'tokens', search })],
      resolveResultFilter: () => () => [],
    })

    const results = await service.search('q', { tenantId: 'tenant-123', viewer, limit: 2 })

    expect(results).toEqual([])
    expect(search).toHaveBeenCalledTimes(1)
  })

  it('stops after the additional token page if none of its records is visible', async () => {
    const hiddenPage = Array.from({ length: 100 }, (_, index) => ({
      ...gatedHidden, recordId: `gated-page-${index}`, source: 'tokens',
    }))
    const search = jest.fn().mockResolvedValueOnce(hiddenPage.slice(0, 1)).mockResolvedValueOnce(hiddenPage)
    const service = new SearchService({
      strategies: [createMockStrategy({ id: 'tokens', search })],
      resolveResultFilter: () => () => [],
    })

    const results = await service.search('q', { tenantId: 'tenant-123', viewer, limit: 1 })

    expect(results).toEqual([])
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('ignores results the hook did not receive', async () => {
    const filterResults = jest.fn(async () => [createMockResult({ entityId: 'test:gated', recordId: 'gated-1' })])
    const results = await createService(filterResults).search('q', { tenantId: 'tenant-123', viewer })
    expect(recordIds(results)).toEqual(['open-1'])
  })

  it('drops every result of a gated entity when the hook throws', async () => {
    const filterResults = jest.fn(async () => {
      throw new Error('lookup failed')
    })
    const results = await createService(filterResults).search('q', { tenantId: 'tenant-123', viewer })
    expect(recordIds(results)).toEqual(['open-1'])
  })

  it('rethrows an encryption-unavailable error from the hook instead of dropping the hits (D48)', async () => {
    const unavailable = new EncryptionUnavailableError()
    const filterResults = jest.fn(async () => {
      throw unavailable
    })
    await expect(createService(filterResults).search('q', { tenantId: 'tenant-123', viewer })).rejects.toBe(unavailable)
  })

  it('drops every result of a gated entity when the search has no viewer', async () => {
    const filterResults = jest.fn()
    const results = await createService(filterResults).search('q', { tenantId: 'tenant-123' })
    expect(recordIds(results)).toEqual(['open-1'])
    expect(filterResults).not.toHaveBeenCalled()
  })

  it('leaves results unchanged for entities without the hook', async () => {
    const strategy = createMockStrategy({ search: jest.fn().mockResolvedValue([gated, gatedHidden, open]) })
    const results = await new SearchService({ strategies: [strategy], defaultStrategies: ['mock'] })
      .search('q', { tenantId: 'tenant-123' })
    expect(recordIds(results)).toEqual(['gated-1', 'gated-2', 'open-1'])
  })
})

describe('tokens partial matches (#11484)', () => {
  const viewerOptions = { tenantId: 'tenant-123', viewer: { auth: { sub: 'user-1' }, container: {} } } as never
  const person = (recordId: string, source: string, partialMatch?: boolean): SearchResult => createMockResult({
    entityId: 'customers:customer_person_profile',
    recordId,
    source,
    ...(partialMatch ? { partialMatch: true } : {}),
  })
  const searchWith = (strategies: SearchStrategy[], resolveResultFilter?: ConstructorParameters<typeof SearchService>[0]['resolveResultFilter']) =>
    new SearchService({ strategies, defaultStrategies: strategies.map((strategy) => strategy.id), resolveResultFilter })
  const ids = (results: SearchResult[]) => results.map((result) => result.recordId).sort()

  it('keeps the partial matches a viewer may see when the only full match is hidden from them', async () => {
    const hiddenMessage = createMockResult({ entityId: 'messages:message', recordId: 'message-1', source: 'tokens' })
    const tokens = createMockStrategy({
      id: 'tokens',
      search: jest.fn().mockResolvedValue([hiddenMessage, person('person-1', 'tokens', true), person('person-2', 'tokens', true)]),
    })
    const hideMessages = ({ results }: { results: SearchResult[] }) => results.filter((entry) => entry.entityId !== 'messages:message')

    const results = await searchWith([tokens], (entityId) => (entityId === 'messages:message' ? hideMessages : undefined))
      .search('acme invoice', viewerOptions)

    expect(ids(results)).toEqual(['person-1', 'person-2'])
    expect(results.every((result) => result.partialMatch === true)).toBe(true)
  })

  it('drops the partial matches when a visible full token match survives', async () => {
    const tokens = createMockStrategy({
      id: 'tokens',
      search: jest.fn().mockResolvedValue([person('person-full', 'tokens'), person('person-partial', 'tokens', true)]),
    })

    expect(ids(await searchWith([tokens]).search('acme invoice', viewerOptions))).toEqual(['person-full'])
  })

  it('does not let another engine\'s hits suppress or confirm the tokens fallback', async () => {
    const tokens = createMockStrategy({
      id: 'tokens',
      search: jest.fn().mockResolvedValue([person('elar-1', 'tokens', true), person('elar-2', 'tokens', true)]),
    })
    const vector = createMockStrategy({ id: 'vector', search: jest.fn().mockResolvedValue([person('semantic-1', 'vector')]) })

    const results = await searchWith([tokens, vector]).search('Elar Dlel', viewerOptions)

    expect(ids(results)).toEqual(['elar-1', 'elar-2', 'semantic-1'])
    expect(results.filter((result) => result.partialMatch === true).map((result) => result.recordId).sort()).toEqual(['elar-1', 'elar-2'])
  })

  it('clears the flag on a record another engine also found', async () => {
    const tokens = createMockStrategy({ id: 'tokens', search: jest.fn().mockResolvedValue([person('elar-1', 'tokens', true)]) })
    const vector = createMockStrategy({ id: 'vector', search: jest.fn().mockResolvedValue([person('elar-1', 'vector')]) })

    const [result] = await searchWith([tokens, vector]).search('Elar Dlel', viewerOptions)

    expect(result.recordId).toBe('elar-1')
    expect(result.partialMatch).toBeUndefined()
  })

  it('passes one merged row per record to visibility hooks before selecting token fallback', async () => {
    const tokens = createMockStrategy({
      id: 'tokens',
      search: jest.fn().mockResolvedValue([person('full', 'tokens'), person('partial', 'tokens', true)]),
    })
    const vector = createMockStrategy({ id: 'vector', search: jest.fn().mockResolvedValue([person('full', 'vector')]) })
    const filter = jest.fn(({ results }: { results: SearchResult[] }) =>
      results.filter((result) => result.recordId !== 'full'))

    const results = await searchWith([tokens, vector], () => filter).search('acme invoice', viewerOptions)

    expect(filter).toHaveBeenCalledTimes(1)
    expect(filter.mock.calls[0]?.[0].results).toEqual([
      expect.objectContaining({ recordId: 'full', metadata: expect.objectContaining({ _sources: ['tokens', 'vector'] }) }),
      expect.objectContaining({ recordId: 'partial' }),
    ])
    expect(ids(results)).toEqual(['partial'])
  })

  it('recovers visible partial matches from the retry page when the full first page is hidden', async () => {
    const hiddenFirst = createMockResult({ entityId: 'messages:message', recordId: 'message-1', source: 'tokens' })
    const hiddenSecond = createMockResult({ entityId: 'messages:message', recordId: 'message-2', source: 'tokens' })
    const search = jest.fn()
      .mockResolvedValueOnce([hiddenFirst])
      .mockResolvedValueOnce([hiddenSecond, person('person-1', 'tokens', true), person('person-2', 'tokens', true)])
    const hideMessages = ({ results }: { results: SearchResult[] }) => results.filter((entry) => entry.entityId !== 'messages:message')

    const results = await searchWith([createMockStrategy({ id: 'tokens', search })], (entityId) => (entityId === 'messages:message' ? hideMessages : undefined))
      .search('acme invoice', { ...(viewerOptions as Record<string, unknown>), limit: 1 } as never)

    expect(ids(results)).toEqual(['person-1'])
    expect(results[0]?.partialMatch).toBe(true)
    expect(search).toHaveBeenCalledTimes(2)
    expect(search).toHaveBeenNthCalledWith(2, 'acme invoice', expect.objectContaining({ offset: 1, limit: 100 }))
  })
})
