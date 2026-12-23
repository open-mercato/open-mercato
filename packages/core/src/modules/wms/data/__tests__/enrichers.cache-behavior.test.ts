/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/telemetry/runtime')
  return {
    ...actual,
    reportTelemetryError: jest.fn(),
  }
})

import { CacheService } from '@open-mercato/cache'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { applyResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-runner'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { E } from '#generated/entities.ids.generated'
import { InventoryBalance, ProductInventoryProfile } from '../entities'
import { enrichers } from '../enrichers'
import { WMS_ENRICHER_CACHE_TTL_MS, WMS_INVENTORY_CACHE_TAG } from '../../lib/enricherCacheTags'
import { invalidateWmsInventoryEnricherCache } from '../../lib/invalidateInventoryEnricherCache'
import { hasAnyWmsInventoryData } from '../../lib/inventoryRead'

const findWithDecryptionMock = jest.mocked(findWithDecryption)
const findOneWithDecryptionMock = jest.mocked(findOneWithDecryption)
const reportTelemetryErrorMock = jest.mocked(reportTelemetryError)

const productEnricher = enrichers.find((enricher) => enricher.id === 'wms.catalog-product-inventory')!
const variantEnricher = enrichers.find((enricher) => enricher.id === 'wms.catalog-variant-inventory')!

function createCache() {
  const store = new Map<string, unknown>()
  return {
    store,
    get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value)
    }),
    deleteByTags: jest.fn(async (tags: string[]) => {
      // The runner's tags are opaque here; the unit under test only needs the
      // whole-store drop a tag invalidation produces for these entries.
      store.clear()
      return tags.length
    }),
  }
}

function createQueryEngine(handler: (entityId: string) => unknown[]) {
  return {
    query: jest.fn(async (entityId: string) => {
      const items = handler(entityId)
      return { items, page: 1, pageSize: items.length, total: items.length }
    }),
  }
}

type ContextOptions = {
  hasData?: boolean | (() => boolean)
  includeCache?: boolean
  organizationId?: string
  tenantId?: string
}

function createContext(
  cache: { get: unknown; set: unknown; deleteByTags?: unknown } | null,
  queryEngine: ReturnType<typeof createQueryEngine>,
  options: ContextOptions = {},
) {
  const hasDataOption = options.hasData ?? true
  const execute = jest.fn(async () => [
    { has_data: typeof hasDataOption === 'function' ? hasDataOption() : hasDataOption },
  ])
  const forkedEm = {
    getConnection: jest.fn(() => ({ execute })),
  }
  const fork = jest.fn(() => forkedEm)
  const em = {
    fork,
    getConnection: jest.fn(() => ({ execute })),
    persist: jest.fn(),
    create: jest.fn((_: unknown, data: unknown) => data),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const includeCache = options.includeCache ?? cache !== null
  return {
    organizationId: options.organizationId ?? 'org-1',
    tenantId: options.tenantId ?? 'tenant-1',
    userId: 'user-1',
    userFeatures: ['wms.view'],
    em,
    container: {
      resolve: (name: string) => {
        if (name === 'cache' && includeCache) return cache
        if (name === 'em') return em
        if (name === 'queryEngine') return queryEngine
        throw new Error(`[internal] Unexpected resolve: ${name}`)
      },
    },
    __spies: { execute, fork },
  } as never
}

describe('wms.catalog-product-inventory read-through cache behavior', () => {
  let onHand = '10'

  beforeEach(() => {
    registerResponseEnrichers([{ moduleId: 'wms', enrichers: [productEnricher] }])
    onHand = '10'
    findOneWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockResolvedValue(null)
    findWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === ProductInventoryProfile) return []
      if (entity === InventoryBalance) {
        return [
          {
            id: 'balance-1',
            catalogVariantId: 'variant-1',
            quantityOnHand: onHand,
            quantityReserved: '0',
            quantityAllocated: '0',
          },
        ]
      }
      return []
    })
  })

  afterAll(() => {
    registerResponseEnrichers([])
  })

  const variantsQueryEngine = () =>
    createQueryEngine((entityId) =>
      entityId === E.catalog.catalog_product_variant
        ? [{ id: 'variant-1', product_id: 'product-1' }]
        : [],
    )

  it('performs no cross-module reads on a second enrichment within the TTL', async () => {
    const cache = createCache()
    const queryEngine = variantsQueryEngine()
    const records = [{ id: 'product-1', name: 'Widget' }]

    const first = await applyResponseEnrichers(
      records,
      E.catalog.catalog_product,
      createContext(cache, queryEngine),
    )
    expect((first.items[0] as { _wms: { stockSummary: Array<{ available: string }> } })._wms.stockSummary[0].available).toBe('10')

    const readsAfterFirst = queryEngine.query.mock.calls.length + findWithDecryptionMock.mock.calls.length
    expect(readsAfterFirst).toBeGreaterThan(0)

    const second = await applyResponseEnrichers(
      records,
      E.catalog.catalog_product,
      createContext(cache, queryEngine),
    )

    expect(queryEngine.query.mock.calls.length + findWithDecryptionMock.mock.calls.length).toBe(
      readsAfterFirst,
    )
    expect((second.items[0] as { _wms: { stockSummary: Array<{ available: string }> } })._wms.stockSummary[0].available).toBe('10')
  })

  it('reflects a stock change after the WMS write drops the cache tag', async () => {
    const cache = createCache()
    const queryEngine = variantsQueryEngine()
    const records = [{ id: 'product-1', name: 'Widget' }]

    await applyResponseEnrichers(records, E.catalog.catalog_product, createContext(cache, queryEngine))

    onHand = '3'
    await cache.deleteByTags(['wms:inventory'])

    const afterWrite = await applyResponseEnrichers(
      records,
      E.catalog.catalog_product,
      createContext(cache, queryEngine),
    )

    expect((afterWrite.items[0] as { _wms: { stockSummary: Array<{ available: string }> } })._wms.stockSummary[0].available).toBe('3')
  })

  it('keeps base product fields fresh while serving the cached enrichment', async () => {
    const cache = createCache()
    const queryEngine = variantsQueryEngine()

    await applyResponseEnrichers(
      [{ id: 'product-1', name: 'Old name' }],
      E.catalog.catalog_product,
      createContext(cache, queryEngine),
    )

    const second = await applyResponseEnrichers(
      [{ id: 'product-1', name: 'Renamed' }],
      E.catalog.catalog_product,
      createContext(cache, queryEngine),
    )

    expect((second.items[0] as { name: string }).name).toBe('Renamed')
    expect((second.items[0] as { _wms: unknown })._wms).toBeDefined()
  })
})

describe('wms catalog enrichers empty tenant/org short-circuit', () => {
  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockResolvedValue(null)
    findWithDecryptionMock.mockReset()
    reportTelemetryErrorMock.mockReset()
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === ProductInventoryProfile) return []
      if (entity === InventoryBalance) {
        return [
          {
            id: 'balance-1',
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '0',
            quantityAllocated: '0',
          },
        ]
      }
      return []
    })
  })

  const variantsQueryEngine = () =>
    createQueryEngine((entityId) =>
      entityId === E.catalog.catalog_product_variant
        ? [{ id: 'variant-1', product_id: 'product-1' }]
        : [],
    )

  it('short-circuits catalogProductInventoryEnricher without forking or querying when scope has no WMS rows', async () => {
    const cache = createCache()
    const queryEngine = variantsQueryEngine()
    const ctx = createContext(cache, queryEngine, { hasData: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const first = await productEnricher.enrichMany!(
      [{ id: 'product-1', name: 'Widget' }],
      ctx as never,
    )

    expect(first).toEqual([
      {
        id: 'product-1',
        name: 'Widget',
        _wms: {
          inventoryProfile: null,
          stockSummary: [],
          reorderStatus: {
            state: 'no_profile',
            available: '0',
            reorderPoint: '0',
            safetyStock: '0',
          },
        },
      },
    ])
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
    expect(ctx.__spies.fork).not.toHaveBeenCalled()
    expect(queryEngine.query).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(cache.set).toHaveBeenCalledWith(
      'wms:inventory:has-data:tenant-1:org-1',
      false,
      {
        ttl: WMS_ENRICHER_CACHE_TTL_MS,
        tags: expect.arrayContaining([
          WMS_INVENTORY_CACHE_TAG,
          'tenant:tenant-1',
          'organization:org-1',
        ]),
      },
    )

    // Subsequent call for a different product hits the cached `false` and skips EXISTS SQL too.
    const second = await productEnricher.enrichMany!(
      [{ id: 'product-2', name: 'Other' }],
      ctx as never,
    )
    expect(second[0]).toMatchObject({
      id: 'product-2',
      _wms: { inventoryProfile: null, stockSummary: [] },
    })
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
    expect(ctx.__spies.fork).not.toHaveBeenCalled()
    expect(queryEngine.query).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('short-circuits catalogVariantInventoryEnricher symmetrically when scope has no WMS rows', async () => {
    const cache = createCache()
    const queryEngine = variantsQueryEngine()
    const ctx = createContext(cache, queryEngine, { hasData: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const result = await variantEnricher.enrichMany!(
      [{ id: 'variant-1', product_id: 'product-1' }],
      ctx as never,
    )

    expect(result).toEqual([
      {
        id: 'variant-1',
        product_id: 'product-1',
        _wms: {
          inventoryProfile: null,
          stockSummary: [],
          reorderStatus: {
            state: 'no_profile',
            available: '0',
            reorderPoint: '0',
            safetyStock: '0',
          },
        },
      },
    ])
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
    expect(ctx.__spies.fork).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('passes through for non-empty scopes and caches the positive existence check', async () => {
    const cache = createCache()
    const queryEngine = variantsQueryEngine()
    const ctx = createContext(cache, queryEngine, { hasData: true }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const first = await productEnricher.enrichMany!(
      [{ id: 'product-1', name: 'Widget' }],
      ctx as never,
    )
    expect((first[0] as { _wms: { stockSummary: Array<{ available: string }> } })._wms.stockSummary).toEqual([
      {
        catalogVariantId: 'variant-1',
        onHand: '10',
        reserved: '0',
        allocated: '0',
        available: '10',
      },
    ])
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
    expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)

    await productEnricher.enrichMany!([{ id: 'product-1', name: 'Widget' }], ctx as never)
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
    expect(ctx.__spies.fork).toHaveBeenCalledTimes(2)
  })

  it('evicts cached false on WMS_INVENTORY_CACHE_TAG invalidation via CacheService and resumes enrichment', async () => {
    const cache = new CacheService({ strategy: 'memory' })
    const queryEngine = variantsQueryEngine()
    let hasData = false
    const ctx = createContext(cache, queryEngine, { hasData: () => hasData }) as Record<string, unknown> & {
      container: { resolve: (name: string) => unknown }
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const emptyResult = await productEnricher.enrichMany!(
      [{ id: 'product-1', name: 'Widget' }],
      ctx as never,
    )
    expect((emptyResult[0] as { _wms: { stockSummary: unknown[] } })._wms.stockSummary).toEqual([])
    expect(queryEngine.query).not.toHaveBeenCalled()

    // First inventory record created -> invalidation subscriber clears WMS_INVENTORY_CACHE_TAG
    hasData = true
    await invalidateWmsInventoryEnricherCache(ctx.container as never, 'tenant-1', 'inventory')

    const populatedResult = await productEnricher.enrichMany!(
      [{ id: 'product-1', name: 'Widget' }],
      ctx as never,
    )
    expect((populatedResult[0] as { _wms: { stockSummary: Array<{ available: string }> } })._wms.stockSummary).toEqual([
      {
        catalogVariantId: 'variant-1',
        onHand: '10',
        reserved: '0',
        allocated: '0',
        available: '10',
      },
    ])
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(2)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)
  })

  it('fails open when the cache service is unavailable', async () => {
    const queryEngine = variantsQueryEngine()
    const ctx = createContext(null, queryEngine, { hasData: false, includeCache: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const result = await productEnricher.enrichMany!(
      [{ id: 'product-1', name: 'Widget' }],
      ctx as never,
    )

    expect(ctx.__spies.execute).not.toHaveBeenCalled()
    expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)
    expect((result[0] as { _wms: { stockSummary: Array<{ available: string }> } })._wms.stockSummary[0].available).toBe('10')
  })

  it('fails open and reports telemetry error when cache.get throws', async () => {
    const cacheError = new Error('redis down')
    const failingCache = {
      get: jest.fn().mockRejectedValue(cacheError),
      set: jest.fn(),
    }
    const queryEngine = variantsQueryEngine()
    const ctx = createContext(failingCache, queryEngine, { hasData: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const result = await productEnricher.enrichMany!(
      [{ id: 'product-1', name: 'Widget' }],
      ctx as never,
    )

    expect(ctx.__spies.execute).not.toHaveBeenCalled()
    expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
    expect((result[0] as { _wms: { stockSummary: Array<{ available: string }> } })._wms.stockSummary[0].available).toBe('10')
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(cacheError, {
      module: 'wms',
      code: 'wms.inventory_existence_cache_failed',
      attributes: { operation: 'get' },
    })
  })

  it('returns the live result and reports telemetry error when cache.set throws', async () => {
    const cacheError = new Error('redis write failed')
    const failingCache = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockRejectedValue(cacheError),
    }
    const queryEngine = variantsQueryEngine()
    const ctx = createContext(failingCache, queryEngine, { hasData: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const result = await productEnricher.enrichMany!(
      [{ id: 'product-1', name: 'Widget' }],
      ctx as never,
    )

    expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
    expect(ctx.__spies.fork).not.toHaveBeenCalled()
    expect((result[0] as { _wms: { stockSummary: unknown[] } })._wms.stockSummary).toEqual([])
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(cacheError, {
      module: 'wms',
      code: 'wms.inventory_existence_cache_failed',
      attributes: { operation: 'set' },
    })
  })

  it('fails open without executing SQL when organizationId or tenantId is empty', async () => {
    const cache = createCache()
    const queryEngine = variantsQueryEngine()
    const ctx = createContext(cache, queryEngine, { hasData: false, organizationId: '' }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    await productEnricher.enrichMany!([{ id: 'product-1', name: 'Widget' }], ctx as never)

    expect(ctx.__spies.execute).not.toHaveBeenCalled()
    expect(cache.get).not.toHaveBeenCalled()
    expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
  })
})

describe('hasAnyWmsInventoryData', () => {
  it('queries both WMS inventory tables scoped by organizationId and tenantId', async () => {
    const execute = jest.fn().mockResolvedValue([{ has_data: false }])
    const em = { getConnection: () => ({ execute }) } as never

    const result = await hasAnyWmsInventoryData(em, { organizationId: 'org-1', tenantId: 'tenant-1' })

    expect(result).toBe(false)
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('wms_product_inventory_profiles'),
      ['org-1', 'tenant-1', 'org-1', 'tenant-1'],
    )
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('wms_inventory_balances'),
      ['org-1', 'tenant-1', 'org-1', 'tenant-1'],
    )
  })

  it('parses string and numeric driver booleans and fails open on empty rows', async () => {
    const makeEm = (rows: unknown[]) => ({ getConnection: () => ({ execute: jest.fn().mockResolvedValue(rows) }) }) as never
    const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }

    await expect(hasAnyWmsInventoryData(makeEm([{ has_data: 'f' }]), scope)).resolves.toBe(false)
    await expect(hasAnyWmsInventoryData(makeEm([{ has_data: 't' }]), scope)).resolves.toBe(true)
    await expect(hasAnyWmsInventoryData(makeEm([{ has_data: 0 }]), scope)).resolves.toBe(false)
    await expect(hasAnyWmsInventoryData(makeEm([{ has_data: 1 }]), scope)).resolves.toBe(true)
    await expect(hasAnyWmsInventoryData(makeEm([]), scope)).resolves.toBe(true)
  })
})
