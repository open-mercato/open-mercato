/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

import { applyResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-runner'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { resetEnricherPresenceStateForTests } from '@open-mercato/shared/lib/crud/enricher-presence'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { E } from '#generated/entities.ids.generated'
import { enrichers } from '../enrichers'

const findWithDecryptionMock = jest.mocked(findWithDecryption)

function createCache() {
  const store = new Map<string, unknown>()
  return {
    store,
    get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value)
    }),
    delete: jest.fn(async (key: string) => {
      store.delete(key)
    }),
  }
}

describe('wms.sales-order-inventory presenceGuard', () => {
  const salesOrderEnricher = enrichers.find((entry) => entry.id === 'wms.sales-order-inventory')!

  beforeEach(() => {
    jest.clearAllMocks()
    resetEnricherPresenceStateForTests()
    registerResponseEnrichers([{ moduleId: 'wms_sales', enrichers: [salesOrderEnricher] }])
  })

  afterAll(() => {
    registerResponseEnrichers([])
    resetEnricherPresenceStateForTests()
  })

  it('declares presenceGuard across all 5 WMS tables with when predicate and emptyValue', () => {
    expect(salesOrderEnricher.presenceGuard).toBeDefined()
    expect(salesOrderEnricher.presenceGuard?.tables).toEqual([
      'wms_inventory_reservations',
      'wms_inventory_balances',
      'wms_warehouses',
      'wms_sales_order_warehouse_assignments',
      'wms_asns',
    ])
    expect(typeof salesOrderEnricher.presenceGuard?.when).toBe('function')
    expect(salesOrderEnricher.presenceGuard?.emptyValue).toBeDefined()
  })

  it('short-circuits orders with variant lines to stockSummary: [] on empty WMS (1 batched cold SQL, 0 warm SQL, 0 em.fork)', async () => {
    const cache = createCache()
    const execute = jest.fn(async () => [{ t_0: false, t_1: false, t_2: false, t_3: false, t_4: false }])
    const fork = jest.fn()
    const queryEngine = {
      query: jest.fn(async () => ({
        items: [{ id: 'line-1', order_id: 'order-1', product_variant_id: 'variant-1', quantity: '2' }],
        page: 1,
        pageSize: 1,
        total: 1,
      })),
    }

    const context = {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-1',
      userFeatures: ['wms.view'],
      em: {
        fork,
        getConnection: () => ({ execute }),
      },
      container: {
        resolve: (name: string) => {
          if (name === 'cache') return cache
          if (name === 'queryEngine') return queryEngine
          if (name === 'featureTogglesService') {
            return { getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: true }) }
          }
          throw new Error(`Unexpected token: ${name}`)
        },
      },
    }

    const cold = await applyResponseEnrichers([{ id: 'order-1' }], E.sales.sales_order, context)
    expect(cold.items).toEqual([
      {
        id: 'order-1',
        _wms: {
          assignedWarehouseId: null,
          assignedWarehouseName: null,
          isExplicitlyAssigned: false,
          stockSummary: [],
          reservationSummary: { status: 'unreserved', reservationIds: [], reservations: [] },
          inboundSummary: { openAsnCount: 0, nextExpectedAt: null },
        },
      },
    ])
    expect(cold._meta.enrichedBy).toEqual(['wms.sales-order-inventory'])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(fork).not.toHaveBeenCalled()
    expect(queryEngine.query).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()

    const warm = await applyResponseEnrichers([{ id: 'order-2' }], E.sales.sales_order, context)
    expect(warm.items[0]).toMatchObject({ id: 'order-2', _wms: { stockSummary: [] } })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(fork).not.toHaveBeenCalled()
  })

  it('leaves records unmodified and preserves enrichedBy without probing DB when toggle is disabled', async () => {
    const cache = createCache()
    const execute = jest.fn()
    const em = {
      fork: jest.fn(),
      getConnection: () => ({ execute }),
    }
    const context = {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-1',
      userFeatures: ['wms.view'],
      em,
      container: {
        resolve: (name: string) => {
          if (name === 'cache') return cache
          if (name === 'em') return em
          if (name === 'featureTogglesService') {
            return { getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: false }) }
          }
          throw new Error(`Unexpected token: ${name}`)
        },
      },
    }

    const result = await applyResponseEnrichers([{ id: 'order-1' }], E.sales.sales_order, context)
    expect(result.items).toEqual([{ id: 'order-1' }])
    expect(result._meta.enrichedBy).toEqual(['wms.sales-order-inventory'])
    expect(execute).not.toHaveBeenCalled()
  })
})
