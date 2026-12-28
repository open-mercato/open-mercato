import { asValue, createContainer } from 'awilix'
import { registerScopedSearchModule } from '../di'
import type { ActiveFulltextProvider } from '../fulltext/provider'
import type { FullTextSearchDriver } from '../fulltext/types'
import { STRATEGY_AVAILABILITY_CACHE_KEY, SearchService } from '../service'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'
import { VectorSearchStrategy, type EmbeddingService } from '../strategies/vector.strategy'
import type { SearchStrategy } from '../types'
import type { VectorDriver } from '../vector/types'

const GLOBAL_AVAILABILITY_CACHE_KEY = Symbol.for('@open-mercato/search.strategyAvailabilityCache.v1')

function createMockFulltextDriver(overrides: Partial<FullTextSearchDriver> = {}): FullTextSearchDriver {
  return {
    id: 'meilisearch',
    ensureReady: jest.fn().mockResolvedValue(undefined),
    isHealthy: jest.fn().mockResolvedValue(true),
    search: jest.fn().mockResolvedValue([]),
    index: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

function createMockVectorDriver(overrides: Partial<VectorDriver> = {}): VectorDriver {
  return {
    id: 'pgvector',
    ensureReady: jest.fn().mockResolvedValue(undefined),
    isHealthy: jest.fn().mockResolvedValue(true),
    upsert: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    query: jest.fn().mockResolvedValue([]),
    getChecksum: jest.fn().mockResolvedValue(null),
    ...overrides,
  }
}

function createMockEmbeddingService(available = true): EmbeddingService {
  return {
    available,
    createEmbedding: jest.fn().mockResolvedValue([0.1, 0.2]),
  }
}

function createMockStrategy(overrides: Partial<SearchStrategy> = {}): SearchStrategy {
  return {
    id: 'fulltext',
    name: 'Mock Strategy',
    priority: 10,
    isAvailable: jest.fn().mockResolvedValue(true),
    ensureReady: jest.fn().mockResolvedValue(undefined),
    search: jest.fn().mockResolvedValue([]),
    index: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('process-scoped strategy availability cache (issue #2981)', () => {
  const savedDisableFlag = process.env.SEARCH_DISABLE_SINGLETON_CACHE

  beforeEach(() => {
    delete process.env.SEARCH_DISABLE_SINGLETON_CACHE
    delete (globalThis as Record<PropertyKey, unknown>)[GLOBAL_AVAILABILITY_CACHE_KEY]
  })

  afterEach(() => {
    jest.useRealTimers()
    if (savedDisableFlag === undefined) {
      delete process.env.SEARCH_DISABLE_SINGLETON_CACHE
    } else {
      process.env.SEARCH_DISABLE_SINGLETON_CACHE = savedDisableFlag
    }
    delete (globalThis as Record<PropertyKey, unknown>)[GLOBAL_AVAILABILITY_CACHE_KEY]
  })

  it('shares cached availability across separate SearchService instances for the same fulltext driver', async () => {
    const sharedDriver = createMockFulltextDriver()
    const serviceA = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      defaultStrategies: ['fulltext'],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceB = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      defaultStrategies: ['fulltext'],
      availabilityCacheTtlMs: 60_000,
    })

    expect(await serviceA.isStrategyAvailable('fulltext')).toBe(true)
    expect(await serviceB.isStrategyAvailable('fulltext')).toBe(true)
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(1)
  })

  it('shares cached availability by probe reference for app-owned fulltext providers and isolates distinct probes', async () => {
    const sharedDriver = createMockFulltextDriver()
    const probeA = jest.fn().mockResolvedValue({ status: 'ready' })
    const probeB = jest.fn().mockResolvedValue({ status: 'unavailable' })

    const serviceA1 = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver, undefined, undefined, probeA)],
      defaultStrategies: ['fulltext'],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceA2 = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver, undefined, undefined, probeA)],
      defaultStrategies: ['fulltext'],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceB = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver, undefined, undefined, probeB)],
      defaultStrategies: ['fulltext'],
      availabilityCacheTtlMs: 60_000,
    })

    expect(await serviceA1.isStrategyAvailable('fulltext')).toBe(true)
    expect(await serviceA2.isStrategyAvailable('fulltext')).toBe(true)
    expect(await serviceB.isStrategyAvailable('fulltext')).toBe(false)
    expect(probeA).toHaveBeenCalledTimes(1)
    expect(probeB).toHaveBeenCalledTimes(1)
    expect(sharedDriver.isHealthy).not.toHaveBeenCalled()
  })

  it('coalesces concurrent probes across separate SearchService instances sharing a driver', async () => {
    const deferred = createDeferred<boolean>()
    const sharedDriver = createMockFulltextDriver({
      isHealthy: jest.fn().mockImplementation(() => deferred.promise),
    })

    const serviceA = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      defaultStrategies: ['fulltext'],
      availabilityCacheTtlMs: 0,
    })
    const serviceB = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      defaultStrategies: ['fulltext'],
      availabilityCacheTtlMs: 0,
    })

    const p1 = serviceA.isStrategyAvailable('fulltext')
    const p2 = serviceB.isStrategyAvailable('fulltext')

    deferred.resolve(true)
    expect(await Promise.all([p1, p2])).toEqual([true, true])
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(1)
  })

  it('isolates distinct drivers and mock strategies that share the same strategy ID', async () => {
    const driverDown = createMockFulltextDriver({ isHealthy: jest.fn().mockResolvedValue(false) })
    const driverUp = createMockFulltextDriver({ isHealthy: jest.fn().mockResolvedValue(true) })
    const mockDown = createMockStrategy({ id: 'fulltext', isAvailable: jest.fn().mockResolvedValue(false) })
    const mockUp = createMockStrategy({ id: 'fulltext', isAvailable: jest.fn().mockResolvedValue(true) })

    const serviceDriverDown = new SearchService({
      strategies: [new FullTextSearchStrategy(driverDown)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceDriverUp = new SearchService({
      strategies: [new FullTextSearchStrategy(driverUp)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceMockDown = new SearchService({
      strategies: [mockDown],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceMockUp = new SearchService({
      strategies: [mockUp],
      availabilityCacheTtlMs: 60_000,
    })

    expect(await serviceDriverDown.isStrategyAvailable('fulltext')).toBe(false)
    expect(await serviceDriverUp.isStrategyAvailable('fulltext')).toBe(true)
    expect(await serviceMockDown.isStrategyAvailable('fulltext')).toBe(false)
    expect(await serviceMockUp.isStrategyAvailable('fulltext')).toBe(true)
    expect(driverDown.isHealthy).toHaveBeenCalledTimes(1)
    expect(driverUp.isHealthy).toHaveBeenCalledTimes(1)
    expect(mockDown.isAvailable).toHaveBeenCalledTimes(1)
    expect(mockUp.isAvailable).toHaveBeenCalledTimes(1)
  })

  it('shares vector driver health across requests while isolating embeddingService.available state', async () => {
    const sharedVectorDriver = createMockVectorDriver()
    const unavailableEmbedding = createMockEmbeddingService(false)
    const readyEmbeddingA = createMockEmbeddingService(true)
    const readyEmbeddingB = createMockEmbeddingService(true)

    const serviceUnavailable = new SearchService({
      strategies: [new VectorSearchStrategy(unavailableEmbedding, sharedVectorDriver)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceReadyA = new SearchService({
      strategies: [new VectorSearchStrategy(readyEmbeddingA, sharedVectorDriver)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceReadyB = new SearchService({
      strategies: [new VectorSearchStrategy(readyEmbeddingB, sharedVectorDriver)],
      availabilityCacheTtlMs: 60_000,
    })

    expect(await serviceUnavailable.isStrategyAvailable('vector')).toBe(false)
    expect(sharedVectorDriver.isHealthy).not.toHaveBeenCalled()

    expect(await serviceReadyA.isStrategyAvailable('vector')).toBe(true)
    expect(await serviceReadyB.isStrategyAvailable('vector')).toBe(true)
    expect(sharedVectorDriver.isHealthy).toHaveBeenCalledTimes(1)

    // Still returns false for a tenant whose embedding provider is unconfigured.
    expect(await serviceUnavailable.isStrategyAvailable('vector')).toBe(false)

    // Transitioning the same embeddingService instance from unavailable -> ready takes effect immediately.
    unavailableEmbedding.available = true
    expect(await serviceUnavailable.isStrategyAvailable('vector')).toBe(true)
    expect(sharedVectorDriver.isHealthy).toHaveBeenCalledTimes(1)
  })

  it('respects SEARCH_DISABLE_SINGLETON_CACHE by isolating cache and invalidation per SearchService instance', async () => {
    const sharedDriver = createMockFulltextDriver()
    const processService = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })
    expect(await processService.isStrategyAvailable('fulltext')).toBe(true)
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(1)

    process.env.SEARCH_DISABLE_SINGLETON_CACHE = '1'
    const isolatedA = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })
    const isolatedB = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })

    expect(await isolatedA.isStrategyAvailable('fulltext')).toBe(true)
    expect(await isolatedB.isStrategyAvailable('fulltext')).toBe(true)
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(3)

    // Invalidating an isolated instance must not clear the process cache or sibling isolated instance.
    isolatedA.invalidateAvailabilityCache('fulltext')
    expect(await processService.isStrategyAvailable('fulltext')).toBe(true)
    expect(await isolatedB.isStrategyAvailable('fulltext')).toBe(true)
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(3)

    expect(await isolatedA.isStrategyAvailable('fulltext')).toBe(true)
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(4)
  })

  it('accepts truthy SEARCH_DISABLE_SINGLETON_CACHE values matching container.ts', async () => {
    process.env.SEARCH_DISABLE_SINGLETON_CACHE = 'true'
    const sharedDriver = createMockFulltextDriver()
    const serviceA = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceB = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })

    await serviceA.isStrategyAvailable('fulltext')
    await serviceB.isStrategyAvailable('fulltext')
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(2)
  })

  it('expires shared entries after TTL and does not let availabilityCacheTtlMs: 0 clobber cached entries', async () => {
    jest.useFakeTimers({ now: 1_000 })
    const sharedDriver = createMockFulltextDriver({
      isHealthy: jest.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true),
    })

    const cachedA = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 2_000,
    })
    const uncached = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 0,
    })
    const cachedB = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 2_000,
    })

    expect(await cachedA.isStrategyAvailable('fulltext')).toBe(true)
    expect(await uncached.isStrategyAvailable('fulltext')).toBe(false)
    // cachedB still sees cachedA's unexpired positive entry because ttl=0 did not overwrite it.
    expect(await cachedB.isStrategyAvailable('fulltext')).toBe(true)
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(2)

    jest.advanceTimersByTime(2_000)
    expect(await cachedB.isStrategyAvailable('fulltext')).toBe(true)
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(3)
  })

  it('propagates invalidateAvailabilityCache across instances sharing a driver without clearing unrelated drivers', async () => {
    const sharedDriver = createMockFulltextDriver()
    const unrelatedDriver = createMockFulltextDriver()

    const serviceA = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceB = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceUnrelated = new SearchService({
      strategies: [new FullTextSearchStrategy(unrelatedDriver)],
      availabilityCacheTtlMs: 60_000,
    })

    await serviceA.isStrategyAvailable('fulltext')
    await serviceUnrelated.isStrategyAvailable('fulltext')
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(1)
    expect(unrelatedDriver.isHealthy).toHaveBeenCalledTimes(1)

    serviceA.invalidateAvailabilityCache('fulltext')
    await serviceB.isStrategyAvailable('fulltext')
    await serviceUnrelated.isStrategyAvailable('fulltext')
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(2)
    expect(unrelatedDriver.isHealthy).toHaveBeenCalledTimes(1)

    // No-argument invalidation clears only drivers registered on serviceA.
    serviceA.invalidateAvailabilityCache()
    await serviceB.isStrategyAvailable('fulltext')
    await serviceUnrelated.isStrategyAvailable('fulltext')
    expect(sharedDriver.isHealthy).toHaveBeenCalledTimes(3)
    expect(unrelatedDriver.isHealthy).toHaveBeenCalledTimes(1)
  })

  it('prevents a stale in-flight probe from overwriting cache after invalidation and a newer probe', async () => {
    const probe1 = createDeferred<boolean>()
    const probe2 = createDeferred<boolean>()
    const isHealthy = jest.fn()
      .mockImplementationOnce(() => probe1.promise)
      .mockImplementationOnce(() => probe2.promise)
    const sharedDriver = createMockFulltextDriver({ isHealthy })

    const serviceA = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceB = new SearchService({
      strategies: [new FullTextSearchStrategy(sharedDriver)],
      availabilityCacheTtlMs: 60_000,
    })

    const first = serviceA.isStrategyAvailable('fulltext')
    serviceA.invalidateAvailabilityCache('fulltext')
    const second = serviceB.isStrategyAvailable('fulltext')

    probe2.resolve(true)
    expect(await second).toBe(true)

    // Stale probe1 settles last with false and must not poison the fresh cached true.
    probe1.resolve(false)
    expect(await first).toBe(false)

    expect(await serviceB.isStrategyAvailable('fulltext')).toBe(true)
    expect(isHealthy).toHaveBeenCalledTimes(2)
  })

  it('invalidates previous and new targets on registerStrategy and unregisterStrategy without touching unrelated drivers', async () => {
    const driverA = createMockFulltextDriver()
    const driverB = createMockFulltextDriver()
    const unrelatedDriver = createMockFulltextDriver()

    const service = new SearchService({
      strategies: [new FullTextSearchStrategy(driverA)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceB = new SearchService({
      strategies: [new FullTextSearchStrategy(driverB)],
      availabilityCacheTtlMs: 60_000,
    })
    const serviceUnrelated = new SearchService({
      strategies: [new FullTextSearchStrategy(unrelatedDriver)],
      availabilityCacheTtlMs: 60_000,
    })

    await service.isStrategyAvailable('fulltext')
    await serviceB.isStrategyAvailable('fulltext')
    await serviceUnrelated.isStrategyAvailable('fulltext')

    service.registerStrategy(new FullTextSearchStrategy(driverB))
    await service.isStrategyAvailable('fulltext')
    expect(driverB.isHealthy).toHaveBeenCalledTimes(2)
    expect(unrelatedDriver.isHealthy).toHaveBeenCalledTimes(1)

    // Replacing driverB cleared driverA as well; confirm driverA re-probes on a sibling service.
    const serviceA2 = new SearchService({
      strategies: [new FullTextSearchStrategy(driverA)],
      availabilityCacheTtlMs: 60_000,
    })
    await serviceA2.isStrategyAvailable('fulltext')
    expect(driverA.isHealthy).toHaveBeenCalledTimes(2)

    service.unregisterStrategy('fulltext')
    await serviceB.isStrategyAvailable('fulltext')
    expect(driverB.isHealthy).toHaveBeenCalledTimes(3)
    expect(unrelatedDriver.isHealthy).toHaveBeenCalledTimes(1)
  })

  it('falls back to per-strategy identity when cache key resolution throws', async () => {
    const strategy = createMockStrategy({
      id: 'fulltext',
      isAvailable: jest.fn().mockResolvedValue(true),
    })
    ;(strategy as unknown as Record<symbol, () => never>)[STRATEGY_AVAILABILITY_CACHE_KEY] = () => {
      throw new Error('getter failed')
    }

    const service = new SearchService({
      strategies: [strategy],
      availabilityCacheTtlMs: 60_000,
    })

    expect(await service.isStrategyAvailable('fulltext')).toBe(true)
    expect(await service.isStrategyAvailable('fulltext')).toBe(true)
    expect(strategy.isAvailable).toHaveBeenCalledTimes(1)
    expect(() => service.invalidateAvailabilityCache('fulltext')).not.toThrow()
  })

  it('shares availability cache across request-scoped DI containers created by registerScopedSearchModule', async () => {
    const root = createContainer()
    const fulltextProbe = jest.fn().mockResolvedValue({ status: 'ready' as const, reasonCode: null })
    const fulltextDriver = createMockFulltextDriver()
    const fulltextProvider: ActiveFulltextProvider = {
      definition: {
        contractVersion: 1,
        packageVersion: '0.12.0',
        id: 'test/fulltext',
        edition: 'oss',
        label: 'Test Fulltext',
        settingsSchema: {} as ActiveFulltextProvider['definition']['settingsSchema'],
        fields: [],
        capabilities: {
          supportsPurge: true,
          supportsClearIndex: true,
          supportsRecreateIndex: true,
          supportsListDocumentIds: false,
          supportsListDocumentIdsPage: false,
          supportsGetDocuments: false,
          supportsIndexStats: false,
          supportsEntityCounts: false,
          tenancyModes: ['per-tenant-index'],
        },
        create: async () => fulltextDriver,
      },
      driver: fulltextDriver,
      source: 'explicit',
      probe: fulltextProbe,
    }
    const vectorDriver = createMockVectorDriver()

    registerScopedSearchModule(root, {
      skipTokens: true,
      fulltextProvider,
      moduleConfigs: [],
    })

    const request1 = root.createScope().register({
      vectorEmbeddingService: asValue(createMockEmbeddingService(true)),
      vectorDrivers: asValue([vectorDriver]),
    })
    const request2 = root.createScope().register({
      vectorEmbeddingService: asValue(createMockEmbeddingService(true)),
      vectorDrivers: asValue([vectorDriver]),
    })
    const request3Unavailable = root.createScope().register({
      vectorEmbeddingService: asValue(createMockEmbeddingService(false)),
      vectorDrivers: asValue([vectorDriver]),
    })

    const service1 = request1.resolve<SearchService>('searchService')
    const service2 = request2.resolve<SearchService>('searchService')
    const service3 = request3Unavailable.resolve<SearchService>('searchService')

    expect(service1).not.toBe(service2)
    expect(await service1.isStrategyAvailable('fulltext')).toBe(true)
    expect(await service2.isStrategyAvailable('fulltext')).toBe(true)
    expect(fulltextProbe).toHaveBeenCalledTimes(1)

    expect(await service1.isStrategyAvailable('vector')).toBe(true)
    expect(await service2.isStrategyAvailable('vector')).toBe(true)
    expect(vectorDriver.isHealthy).toHaveBeenCalledTimes(1)

    expect(await service3.isStrategyAvailable('vector')).toBe(false)
    expect(vectorDriver.isHealthy).toHaveBeenCalledTimes(1)

    service1.invalidateAvailabilityCache('fulltext')
    expect(await service2.isStrategyAvailable('fulltext')).toBe(true)
    expect(fulltextProbe).toHaveBeenCalledTimes(2)
  })
})
