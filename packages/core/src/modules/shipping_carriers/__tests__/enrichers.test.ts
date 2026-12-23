import { CacheService } from '@open-mercato/cache'
import type { EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import { salesShipmentCarrierEnricher } from '../data/enrichers'
import type { CarrierShipment } from '../data/entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/telemetry/runtime')
  return {
    ...actual,
    reportTelemetryError: jest.fn(),
  }
})

import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const mockReportTelemetryError = jest.mocked(reportTelemetryError)

const ORDER_A = '11111111-1111-4111-8111-111111111111'
const ORDER_B = '22222222-2222-4222-8222-222222222222'

const context: EnricherContext = {
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  em: {},
  container: {},
}

function makeCarrierShipment(id: string, orderId: string): CarrierShipment {
  return {
    id,
    orderId,
    providerKey: 'inpost',
    trackingNumber: `TRK-${id}`,
    unifiedStatus: 'in_transit',
  } as CarrierShipment
}

const expectedCarrier = (shipment: CarrierShipment) => ({
  shipmentId: shipment.id,
  providerKey: shipment.providerKey,
  trackingNumber: shipment.trackingNumber,
  status: shipment.unifiedStatus,
})

describe('shipping_carriers sales shipment enricher', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('targets the entity id the sales shipments route enriches', () => {
    expect(salesShipmentCarrierEnricher.targetEntity).toBe('sales.shipment')
  })

  test.each([
    ['snake_case order_id', { id: 'ship-1', order_id: ORDER_A }],
    ['camelCase orderId', { id: 'ship-1', orderId: ORDER_A }],
  ])('enrichOne attaches _carrier for a record with %s', async (_label, record) => {
    const carrierShipment = makeCarrierShipment('carrier-1', ORDER_A)
    mockFindOne.mockResolvedValueOnce(carrierShipment)

    const enriched = await salesShipmentCarrierEnricher.enrichOne(record, context)

    expect(mockFindOne).toHaveBeenCalledWith(
      context.em,
      expect.anything(),
      expect.objectContaining({ orderId: ORDER_A, organizationId: 'org-1', tenantId: 'tenant-1', deletedAt: null }),
      expect.anything(),
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    expect(enriched).toEqual({ ...record, _carrier: expectedCarrier(carrierShipment) })
  })

  test('enrichOne leaves a record without an order id untouched and skips the lookup', async () => {
    const record = { id: 'ship-1' }

    const enriched = await salesShipmentCarrierEnricher.enrichOne(record, context)

    expect(enriched).toBe(record)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  test('enrichMany resolves both key shapes in one batched lookup', async () => {
    const carrierA = makeCarrierShipment('carrier-a', ORDER_A)
    const carrierB = makeCarrierShipment('carrier-b', ORDER_B)
    mockFind.mockResolvedValueOnce([carrierA, carrierB])
    const records = [
      { id: 'ship-1', order_id: ORDER_A },
      { id: 'ship-2', orderId: ORDER_B },
      { id: 'ship-3' },
    ]

    const enriched = await salesShipmentCarrierEnricher.enrichMany!(records, context)

    expect(mockFind).toHaveBeenCalledTimes(1)
    expect(mockFind).toHaveBeenCalledWith(
      context.em,
      expect.anything(),
      expect.objectContaining({ orderId: { $in: [ORDER_A, ORDER_B] } }),
      expect.anything(),
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    expect(enriched).toEqual([
      { id: 'ship-1', order_id: ORDER_A, _carrier: expectedCarrier(carrierA) },
      { id: 'ship-2', orderId: ORDER_B, _carrier: expectedCarrier(carrierB) },
      { id: 'ship-3' },
    ])
  })

  test('enrichMany picks the newest carrier shipment per order', async () => {
    const newest = makeCarrierShipment('carrier-new', ORDER_A)
    const older = makeCarrierShipment('carrier-old', ORDER_A)
    mockFind.mockResolvedValueOnce([newest, older])

    const [enriched] = await salesShipmentCarrierEnricher.enrichMany!([{ id: 'ship-1', order_id: ORDER_A }], context)

    expect(enriched).toEqual({ id: 'ship-1', order_id: ORDER_A, _carrier: expectedCarrier(newest) })
  })

  test('enrichMany returns records unchanged when none carries an order id', async () => {
    const records = [{ id: 'ship-1' }]

    const enriched = await salesShipmentCarrierEnricher.enrichMany!(records, context)

    expect(enriched).toBe(records)
    expect(mockFind).not.toHaveBeenCalled()
  })

  describe('empty tenant/org short-circuit (#14074)', () => {
    function createCache() {
      const store = new Map<string, unknown>()
      return {
        store,
        get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
        set: jest.fn(async (key: string, value: unknown) => {
          store.set(key, value)
        }),
      }
    }

    function createGuardedContext(options: {
      cache: { get: unknown; set: unknown } | null
      hasData?: boolean | (() => boolean)
      existenceError?: Error
    }) {
      const hasDataOption = options.hasData ?? true
      const execute = jest.fn(async () => {
        if (options.existenceError) throw options.existenceError
        return [{ has_data: typeof hasDataOption === 'function' ? hasDataOption() : hasDataOption }]
      })
      const ctx: EnricherContext = {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
        em: { getConnection: jest.fn(() => ({ execute })) },
        container: {
          resolve: (name: string) => {
            if (name === 'cache' && options.cache) return options.cache
            throw new Error(`Unexpected resolve: ${name}`)
          },
        },
      }
      return { ctx, execute }
    }

    test('short-circuits enrichMany and enrichOne without findWithDecryption when scope has no carrier shipments and reuses cached false', async () => {
      const cache = createCache()
      const { ctx, execute } = createGuardedContext({ cache, hasData: false })
      const records = [{ id: 'ship-1', order_id: ORDER_A }]

      const listResult = await salesShipmentCarrierEnricher.enrichMany!(records, ctx)

      expect(listResult).toBe(records)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledWith(
        expect.stringContaining('carrier_shipments'),
        ['org-1', 'tenant-1'],
      )
      expect(mockFind).not.toHaveBeenCalled()
      expect(cache.set).toHaveBeenCalledWith(
        'shipping_carriers:carrier-shipments:has-data:tenant-1:org-1',
        false,
        {
          ttl: 30_000,
          tags: ['tenant:tenant-1', 'organization:org-1'],
        },
      )

      // enrichOne hits cached `false` and skips EXISTS SQL too
      const singleRecord = { id: 'ship-2', orderId: ORDER_B }
      const singleResult = await salesShipmentCarrierEnricher.enrichOne(singleRecord, ctx)
      expect(singleResult).toBe(singleRecord)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(mockFindOne).not.toHaveBeenCalled()
    })

    test('passes through when scope has carrier shipments and caches the positive check', async () => {
      const cache = createCache()
      const { ctx, execute } = createGuardedContext({ cache, hasData: true })
      const carrierA = makeCarrierShipment('carrier-a', ORDER_A)
      mockFindOne.mockResolvedValueOnce(carrierA)
      mockFind.mockResolvedValueOnce([carrierA])

      const single = await salesShipmentCarrierEnricher.enrichOne({ id: 'ship-1', order_id: ORDER_A }, ctx)
      expect(single).toEqual({ id: 'ship-1', order_id: ORDER_A, _carrier: expectedCarrier(carrierA) })
      expect(execute).toHaveBeenCalledTimes(1)

      const list = await salesShipmentCarrierEnricher.enrichMany!([{ id: 'ship-1', order_id: ORDER_A }], ctx)
      expect(list).toEqual([{ id: 'ship-1', order_id: ORDER_A, _carrier: expectedCarrier(carrierA) }])
      expect(execute).toHaveBeenCalledTimes(1)
    })

    test('resumes normal enrichment after the 30 s TTL expires in CacheService', async () => {
      const cache = new CacheService({ strategy: 'memory' })
      let hasData = false
      const nowSpy = jest.spyOn(Date, 'now')
      const start = 1_700_000_000_000
      nowSpy.mockReturnValue(start)

      try {
        const { ctx, execute } = createGuardedContext({ cache, hasData: () => hasData })
        const carrierA = makeCarrierShipment('carrier-a', ORDER_A)
        mockFindOne.mockResolvedValueOnce(carrierA)

        const record = { id: 'ship-1', order_id: ORDER_A }
        const empty = await salesShipmentCarrierEnricher.enrichOne(record, ctx)
        expect(empty).toBe(record)
        expect(mockFindOne).not.toHaveBeenCalled()

        hasData = true
        nowSpy.mockReturnValue(start + 30_001)

        const populated = await salesShipmentCarrierEnricher.enrichOne(record, ctx)
        expect(populated).toEqual({ ...record, _carrier: expectedCarrier(carrierA) })
        expect(execute).toHaveBeenCalledTimes(2)
        expect(mockFindOne).toHaveBeenCalledTimes(1)
      } finally {
        nowSpy.mockRestore()
      }
    })

    test('fails open when cache is unavailable', async () => {
      const { ctx, execute } = createGuardedContext({ cache: null, hasData: false })
      const carrierA = makeCarrierShipment('carrier-a', ORDER_A)
      mockFindOne.mockResolvedValueOnce(carrierA)

      const result = await salesShipmentCarrierEnricher.enrichOne({ id: 'ship-1', order_id: ORDER_A }, ctx)

      expect(execute).not.toHaveBeenCalled()
      expect(result).toEqual({ id: 'ship-1', order_id: ORDER_A, _carrier: expectedCarrier(carrierA) })
    })

    test('fails open and reports telemetry error when cache.get throws', async () => {
      const cacheError = new Error('redis down')
      const { ctx, execute } = createGuardedContext({
        cache: { get: jest.fn().mockRejectedValue(cacheError), set: jest.fn() },
        hasData: false,
      })
      const carrierA = makeCarrierShipment('carrier-a', ORDER_A)
      mockFindOne.mockResolvedValueOnce(carrierA)

      const result = await salesShipmentCarrierEnricher.enrichOne({ id: 'ship-1', order_id: ORDER_A }, ctx)

      expect(execute).not.toHaveBeenCalled()
      expect(result).toEqual({ id: 'ship-1', order_id: ORDER_A, _carrier: expectedCarrier(carrierA) })
      expect(mockReportTelemetryError).toHaveBeenCalledWith(cacheError, {
        module: 'shipping_carriers',
        code: 'shipping_carriers.shipment_existence_cache_failed',
        attributes: { operation: 'get' },
      })
    })

    test('returns live result and reports telemetry error when cache.set throws', async () => {
      const cacheError = new Error('redis write failed')
      const { ctx, execute } = createGuardedContext({
        cache: { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockRejectedValue(cacheError) },
        hasData: false,
      })
      const record = { id: 'ship-1', order_id: ORDER_A }

      const result = await salesShipmentCarrierEnricher.enrichOne(record, ctx)

      expect(execute).toHaveBeenCalledTimes(1)
      expect(mockFindOne).not.toHaveBeenCalled()
      expect(result).toBe(record)
      expect(mockReportTelemetryError).toHaveBeenCalledWith(cacheError, {
        module: 'shipping_carriers',
        code: 'shipping_carriers.shipment_existence_cache_failed',
        attributes: { operation: 'set' },
      })
    })

    test('fails open and reports telemetry error when the existence SQL throws', async () => {
      const sqlError = new Error('db error')
      const cache = createCache()
      const { ctx } = createGuardedContext({ cache, existenceError: sqlError })
      const carrierA = makeCarrierShipment('carrier-a', ORDER_A)
      mockFindOne.mockResolvedValueOnce(carrierA)

      const result = await salesShipmentCarrierEnricher.enrichOne({ id: 'ship-1', order_id: ORDER_A }, ctx)

      expect(cache.set).not.toHaveBeenCalled()
      expect(result).toEqual({ id: 'ship-1', order_id: ORDER_A, _carrier: expectedCarrier(carrierA) })
      expect(mockReportTelemetryError).toHaveBeenCalledWith(sqlError, {
        module: 'shipping_carriers',
        code: 'shipping_carriers.shipment_existence_query_failed',
      })
    })
  })
})
