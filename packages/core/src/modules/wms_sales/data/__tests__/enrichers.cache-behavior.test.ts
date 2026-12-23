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
import { E } from '#generated/entities.ids.generated'
import {
  InventoryBalance,
  InventoryReservation,
  SalesOrderWarehouseAssignment,
  Warehouse,
} from '@open-mercato/core/modules/wms/data/entities'
import {
  WMS_ENRICHER_CACHE_TTL_MS,
  WMS_INVENTORY_CACHE_TAG,
  WMS_WAREHOUSE_CACHE_TAG,
} from '@open-mercato/core/modules/wms/lib/enricherCacheTags'
import { invalidateWmsInventoryEnricherCache } from '@open-mercato/core/modules/wms/lib/invalidateInventoryEnricherCache'
import { hasAnyWmsSalesOrderData } from '@open-mercato/core/modules/wms/lib/inventoryRead'
import { enrichers } from '../enrichers'

const findWithDecryptionMock = jest.mocked(findWithDecryption)
const findOneWithDecryptionMock = jest.mocked(findOneWithDecryption)
const reportTelemetryErrorMock = jest.mocked(reportTelemetryError)

const salesOrderEnricher = enrichers.find((enricher) => enricher.id === 'wms.sales-order-inventory')!

function createCache() {
  const store = new Map<string, unknown>()
  return {
    store,
    get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value)
    }),
    deleteByTags: jest.fn(async () => 0),
  }
}

function createQueryEngine() {
  return {
    query: jest.fn(async (entityId: string) => {
      if (entityId === E.sales.sales_order_line) {
        return {
          items: [
            {
              id: 'line-1',
              order_id: 'order-1',
              product_variant_id: 'variant-1',
              quantity: '2',
              line_number: 1,
            },
          ],
          page: 1,
          pageSize: 1,
          total: 1,
        }
      }
      return { items: [], page: 1, pageSize: 0, total: 0 }
    }),
  }
}

type ContextOptions = {
  hasData?: boolean | (() => boolean)
  includeCache?: boolean
  organizationId?: string
  tenantId?: string
  existenceError?: Error
}

function createContext(
  cache: { get: unknown; set: unknown; deleteByTags?: unknown } | null,
  queryEngine: ReturnType<typeof createQueryEngine>,
  options: ContextOptions = {},
) {
  const hasDataOption = options.hasData ?? true
  const execute = jest.fn(async (sql: string) => {
    if (sql.includes('as has_data')) {
      if (options.existenceError) throw options.existenceError
      return [{ has_data: typeof hasDataOption === 'function' ? hasDataOption() : hasDataOption }]
    }
    if (sql.includes('from wms_asns')) {
      return [{ open_asn_count: 0, next_expected_at: null }]
    }
    return []
  })
  const forkedEm = {
    getConnection: jest.fn(() => ({ execute })),
  }
  const fork = jest.fn(() => forkedEm)
  const em = {
    fork,
    getConnection: jest.fn(() => ({ execute })),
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
        if (name === 'featureTogglesService') {
          return {
            getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }),
          }
        }
        if (name === 'em') return em
        if (name === 'queryEngine') return queryEngine
        throw new Error(`[internal] Unexpected resolve: ${name}`)
      },
    },
    __spies: { execute, fork },
  } as never
}

describe('wms.sales-order-inventory empty tenant/org short-circuit', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
    reportTelemetryErrorMock.mockReset()
    findOneWithDecryptionMock.mockResolvedValue({ id: 'warehouse-1' } as Warehouse)
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) return []
      if (entity === SalesOrderWarehouseAssignment) return []
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '2',
            quantityAllocated: '0',
          } as InventoryBalance,
        ]
      }
      if (entity === Warehouse) {
        return [{ id: 'warehouse-1', name: 'Main DC' } as Warehouse]
      }
      return []
    })
  })

  it('short-circuits without forking or loading order lines when scope has no WMS rows and hits cache on repeat calls', async () => {
    const cache = createCache()
    const queryEngine = createQueryEngine()
    const ctx = createContext(cache, queryEngine, { hasData: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const first = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)

    expect(first).toEqual([
      {
        id: 'order-1',
        _wms: {
          assignedWarehouseId: null,
          assignedWarehouseName: null,
          isExplicitlyAssigned: false,
          stockSummary: [],
          reservationSummary: {
            status: 'unreserved',
            reservationIds: [],
            reservations: [],
          },
          inboundSummary: {
            openAsnCount: 0,
            nextExpectedAt: null,
          },
        },
      },
    ])
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
    expect(ctx.__spies.fork).not.toHaveBeenCalled()
    expect(queryEngine.query).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(cache.set).toHaveBeenCalledWith(
      'wms:sales-order:has-data:tenant-1:org-1',
      false,
      {
        ttl: WMS_ENRICHER_CACHE_TTL_MS,
        tags: expect.arrayContaining([
          WMS_INVENTORY_CACHE_TAG,
          WMS_WAREHOUSE_CACHE_TAG,
          'tenant:tenant-1',
          'organization:org-1',
        ]),
      },
    )

    // Subsequent call hits cached `false` and skips EXISTS SQL as well.
    const second = await salesOrderEnricher.enrichOne({ id: 'order-2' }, ctx as never)
    expect(second).toMatchObject({
      id: 'order-2',
      _wms: { assignedWarehouseId: null, stockSummary: [] },
    })
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(1)
    expect(ctx.__spies.fork).not.toHaveBeenCalled()
    expect(queryEngine.query).not.toHaveBeenCalled()
  })

  it('passes through for non-empty scopes and caches the positive existence check', async () => {
    const cache = createCache()
    const queryEngine = createQueryEngine()
    const ctx = createContext(cache, queryEngine, { hasData: true }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const first = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)

    expect(first[0]).toMatchObject({
      id: 'order-1',
      _wms: {
        assignedWarehouseId: 'warehouse-1',
        assignedWarehouseName: 'Main DC',
        stockSummary: [{ catalogVariantId: 'variant-1', available: '8', reserved: '2' }],
      },
    })
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(2) // EXISTS + inboundSummary
    expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)

    await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)
    expect(ctx.__spies.execute).toHaveBeenCalledTimes(3) // only inboundSummary on repeat
    expect(ctx.__spies.fork).toHaveBeenCalledTimes(2)
  })

  it.each(['inventory', 'warehouse'] as const)(
    'evicts cached false on %s tag invalidation via CacheService and resumes enrichment',
    async (invalidationScope) => {
      const cache = new CacheService({ strategy: 'memory' })
      const queryEngine = createQueryEngine()
      let hasData = false
      const ctx = createContext(cache, queryEngine, { hasData: () => hasData }) as Record<string, unknown> & {
        container: { resolve: (name: string) => unknown }
        __spies: { execute: jest.Mock; fork: jest.Mock }
      }

      const emptyResult = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)
      expect((emptyResult[0] as { _wms: { stockSummary: unknown[] } })._wms.stockSummary).toEqual([])
      expect(queryEngine.query).not.toHaveBeenCalled()

      hasData = true
      await invalidateWmsInventoryEnricherCache(ctx.container as never, 'tenant-1', invalidationScope)

      const populatedResult = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)
      expect((populatedResult[0] as { _wms: { assignedWarehouseId: string | null } })._wms.assignedWarehouseId).toBe(
        'warehouse-1',
      )
      expect(queryEngine.query).toHaveBeenCalledTimes(1)
    },
  )

  it('re-checks presence after the 30 s TTL expires in CacheService', async () => {
    const cache = new CacheService({ strategy: 'memory' })
    const queryEngine = createQueryEngine()
    let hasData = false
    const nowSpy = jest.spyOn(Date, 'now')
    const start = 1_700_000_000_000
    nowSpy.mockReturnValue(start)

    try {
      const ctx = createContext(cache, queryEngine, { hasData: () => hasData }) as Record<string, unknown> & {
        __spies: { execute: jest.Mock; fork: jest.Mock }
      }

      await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)
      expect(queryEngine.query).not.toHaveBeenCalled()

      hasData = true
      nowSpy.mockReturnValue(start + WMS_ENRICHER_CACHE_TTL_MS + 1)

      const refreshed = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)
      expect((refreshed[0] as { _wms: { assignedWarehouseId: string | null } })._wms.assignedWarehouseId).toBe(
        'warehouse-1',
      )
      expect(queryEngine.query).toHaveBeenCalledTimes(1)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('fails open when cache service is unavailable', async () => {
    const queryEngine = createQueryEngine()
    const ctx = createContext(null, queryEngine, { hasData: false, includeCache: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const result = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)

    expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
    expect(queryEngine.query).toHaveBeenCalledTimes(1)
    expect((result[0] as { _wms: { assignedWarehouseId: string | null } })._wms.assignedWarehouseId).toBe('warehouse-1')
  })

  it('fails open and reports telemetry error when cache.get throws', async () => {
    const cacheError = new Error('redis down')
    const failingCache = {
      get: jest.fn().mockRejectedValue(cacheError),
      set: jest.fn(),
    }
    const queryEngine = createQueryEngine()
    const ctx = createContext(failingCache, queryEngine, { hasData: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const result = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)

    expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
    expect((result[0] as { _wms: { assignedWarehouseId: string | null } })._wms.assignedWarehouseId).toBe('warehouse-1')
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(cacheError, {
      module: 'wms_sales',
      code: 'wms_sales.sales_order_existence_cache_failed',
      attributes: { operation: 'get' },
    })
  })

  it('returns the live result and reports telemetry error when cache.set throws', async () => {
    const cacheError = new Error('redis write failed')
    const failingCache = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockRejectedValue(cacheError),
    }
    const queryEngine = createQueryEngine()
    const ctx = createContext(failingCache, queryEngine, { hasData: false }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const result = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)

    expect(ctx.__spies.fork).not.toHaveBeenCalled()
    expect((result[0] as { _wms: { stockSummary: unknown[] } })._wms.stockSummary).toEqual([])
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(cacheError, {
      module: 'wms_sales',
      code: 'wms_sales.sales_order_existence_cache_failed',
      attributes: { operation: 'set' },
    })
  })

  it('fails open and reports telemetry error when the existence SQL throws (e.g. migration lag)', async () => {
    const sqlError = new Error('relation "wms_asns" does not exist')
    const cache = createCache()
    const queryEngine = createQueryEngine()
    const ctx = createContext(cache, queryEngine, { existenceError: sqlError }) as Record<string, unknown> & {
      __spies: { execute: jest.Mock; fork: jest.Mock }
    }

    const result = await salesOrderEnricher.enrichMany!([{ id: 'order-1' }], ctx as never)

    expect(ctx.__spies.fork).toHaveBeenCalledTimes(1)
    expect((result[0] as { _wms: { assignedWarehouseId: string | null } })._wms.assignedWarehouseId).toBe('warehouse-1')
    expect(cache.set).not.toHaveBeenCalled()
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(sqlError, {
      module: 'wms_sales',
      code: 'wms_sales.sales_order_existence_query_failed',
    })
  })
})

describe('hasAnyWmsSalesOrderData', () => {
  it('queries all 5 WMS sales-order tables scoped by organizationId and tenantId', async () => {
    const execute = jest.fn().mockResolvedValue([{ has_data: false }])
    const em = { getConnection: () => ({ execute }) } as never

    const result = await hasAnyWmsSalesOrderData(em, { organizationId: 'org-1', tenantId: 'tenant-1' })

    expect(result).toBe(false)
    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, params] = execute.mock.calls[0] as [string, string[]]
    expect(sql).toContain('wms_inventory_reservations')
    expect(sql).toContain('wms_inventory_balances')
    expect(sql).toContain('wms_warehouses')
    expect(sql).toContain('wms_sales_order_warehouse_assignments')
    expect(sql).toContain('wms_asns')
    expect(params).toEqual([
      'org-1',
      'tenant-1',
      'org-1',
      'tenant-1',
      'org-1',
      'tenant-1',
      'org-1',
      'tenant-1',
      'org-1',
      'tenant-1',
    ])
  })

  it('fails open when scope is incomplete or em has no getConnection', async () => {
    const execute = jest.fn().mockResolvedValue([{ has_data: false }])
    const em = { getConnection: () => ({ execute }) } as never

    await expect(hasAnyWmsSalesOrderData(em, { organizationId: '', tenantId: 'tenant-1' })).resolves.toBe(true)
    await expect(hasAnyWmsSalesOrderData({} as never, { organizationId: 'org-1', tenantId: 'tenant-1' })).resolves.toBe(true)
    expect(execute).not.toHaveBeenCalled()
  })
})
