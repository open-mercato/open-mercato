/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { E } from '#generated/entities.ids.generated'
import {
  InventoryBalance,
  InventoryReservation,
  ProductInventoryProfile,
  SalesOrderWarehouseAssignment,
  Warehouse,
} from '@open-mercato/core/modules/wms/data/entities'
import { enrichers as catalogEnrichers } from '@open-mercato/core/modules/wms/data/enrichers'
import { enrichers as salesEnrichers } from '../enrichers'

const enrichers = [...catalogEnrichers, ...salesEnrichers]

const findWithDecryptionMock = jest.mocked(findWithDecryption)
const findOneWithDecryptionMock = jest.mocked(findOneWithDecryption)

type QueryStub = {
  query: jest.Mock<Promise<{ items: unknown[]; page: number; pageSize: number; total: number }>, [string, Record<string, unknown>]>
}

describe('wms sales order enrichers', () => {
  const salesOrderInventoryEnricher = enrichers.find((enricher) => enricher.id === 'wms.sales-order-inventory')

  const createQueryEngine = (
    handler: (entityId: string) => unknown[],
  ): QueryStub => ({
    query: jest.fn(async (entityId: string) => {
      const items = handler(entityId)
      return { items, page: 1, pageSize: items.length, total: items.length }
    }),
  })

  const createContext = (
    enabled: boolean,
    queryEngine: QueryStub = createQueryEngine(() => []),
    inboundSummaryRow: { open_asn_count: number; next_expected_at: Date | string | null } = {
      open_asn_count: 0,
      next_expected_at: null,
    },
  ) => {
    const execute = jest.fn(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('from wms_asns')) {
        return [inboundSummaryRow]
      }
      return []
    })
    const forkedEm = {
      execute: jest.fn(async () => []),
      persist: jest.fn(),
      create: jest.fn((_, data: unknown) => data),
      flush: jest.fn().mockResolvedValue(undefined),
      getConnection: jest.fn(() => ({ execute })),
    }
    return {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-1',
      em: {
        fork: () => forkedEm,
        persist: jest.fn(),
        create: jest.fn((_, data: unknown) => data),
        flush: jest.fn().mockResolvedValue(undefined),
        getConnection: jest.fn(() => ({ execute })),
      },
      container: {
        resolve: (name: string) => {
          if (name === 'featureTogglesService') {
            return {
              getBoolConfig: jest.fn().mockResolvedValue({ ok: true, value: enabled }),
              invalidateIsEnabledCacheByKey: jest.fn().mockResolvedValue(undefined),
            }
          }
          if (name === 'em') {
            return {
              fork: () => forkedEm,
              persist: jest.fn(),
              create: jest.fn((_, data: unknown) => data),
              flush: jest.fn().mockResolvedValue(undefined),
              getConnection: jest.fn(() => ({ execute })),
            }
          }
          if (name === 'queryEngine') {
            return queryEngine
          }
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
      __inboundSummaryExecute: execute,
    }
  }

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockResolvedValue(null)
  })

  it('skips enrichment when the sales inventory integration toggle is disabled', async () => {
    expect(salesOrderInventoryEnricher?.enrichMany).toBeDefined()

    const records = [{ id: 'order-1' }]
    const result = await salesOrderInventoryEnricher!.enrichMany!(records, createContext(false))

    expect(result).toEqual(records)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('adds additive _wms sales order inventory data when the toggle is enabled', async () => {
    const queryEngine = createQueryEngine((entityId) => {
      if (entityId === E.sales.sales_order_line) {
        return [
          {
            id: 'line-1',
            order_id: 'order-1',
            product_variant_id: 'variant-1',
            quantity: '2',
            line_number: 1,
          },
          {
            id: 'line-2',
            order_id: 'order-1',
            product_variant_id: 'variant-2',
            quantity: '4',
            line_number: 2,
          },
        ]
      }
      if (entityId === E.catalog.catalog_product_variant) {
        return [
          { id: 'variant-1', name: 'Red - L', sku: 'RED-L' },
          { id: 'variant-2', name: 'Blue - S', sku: 'BLUE-S' },
        ]
      }
      return []
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) {
        return [
          {
            id: 'reservation-1',
            sourceId: 'order-1',
            catalogVariantId: 'variant-1',
            quantity: '2',
            status: 'active',
            warehouse: { id: 'warehouse-1' },
          } as InventoryReservation,
          {
            id: 'reservation-2',
            sourceId: 'order-1',
            catalogVariantId: 'variant-2',
            quantity: '1',
            status: 'active',
            warehouse: { id: 'warehouse-1' },
          } as InventoryReservation,
          {
            id: 'reservation-released',
            sourceId: 'order-1',
            catalogVariantId: 'variant-2',
            quantity: '9',
            status: 'released',
            warehouse: { id: 'warehouse-2' },
          } as InventoryReservation,
        ]
      }

      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '3',
            quantityAllocated: '1',
          } as InventoryBalance,
          {
            catalogVariantId: 'variant-2',
            quantityOnHand: '5',
            quantityReserved: '0',
            quantityAllocated: '0',
          } as InventoryBalance,
        ]
      }

      if (entity === SalesOrderWarehouseAssignment) {
        return []
      }

      if (entity === Warehouse) {
        return [{ id: 'warehouse-1', name: 'Main DC', code: 'MAIN' } as Warehouse]
      }

      return []
    })

    const result = await salesOrderInventoryEnricher!.enrichMany!(
      [{ id: 'order-1', orderNumber: 'SO-1' }],
      createContext(true, queryEngine),
    )

    expect(queryEngine.query).toHaveBeenCalledWith(
      E.sales.sales_order_line,
      expect.objectContaining({ filters: { order_id: { $in: ['order-1'] } } }),
    )
    expect(result).toEqual([
      {
        id: 'order-1',
        orderNumber: 'SO-1',
        _wms: {
          assignedWarehouseId: 'warehouse-1',
          assignedWarehouseName: 'Main DC',
          isExplicitlyAssigned: false,
          stockSummary: [
            { catalogVariantId: 'variant-1', available: '6', reserved: '3' },
            { catalogVariantId: 'variant-2', available: '5', reserved: '0' },
          ],
          reservationSummary: {
            status: 'partially_reserved',
            reservationIds: ['reservation-1', 'reservation-2'],
            reservations: [
              {
                id: 'reservation-1',
                reservationLabel: 'Red - L (RED-L) · Main DC · 2',
                catalogVariantId: 'variant-1',
                warehouseId: 'warehouse-1',
                warehouseName: 'Main DC',
                quantity: '2',
                variantName: 'Red - L',
                variantSku: 'RED-L',
              },
              {
                id: 'reservation-2',
                reservationLabel: 'Blue - S (BLUE-S) · Main DC · 1',
                catalogVariantId: 'variant-2',
                warehouseId: 'warehouse-1',
                warehouseName: 'Main DC',
                quantity: '1',
                variantName: 'Blue - S',
                variantSku: 'BLUE-S',
              },
            ],
          },
          inboundSummary: {
            openAsnCount: 0,
            nextExpectedAt: null,
          },
        },
      },
    ])
  })

  it.each([
    { heldB: 0, expected: 'partially_reserved' },
    { heldB: 1, expected: 'fully_reserved' },
  ])('does not use excess allocations for A to cover B with $heldB held', async ({ heldB, expected }) => {
    const queryEngine = createQueryEngine((entity) => entity === E.sales.sales_order_line
      ? [['A', '0.25'], ['B', '1'], ['A', '0.75']].map(([variant, quantity]) => ({
        order_id: 'order-1', kind: 'product', product_variant_id: variant, quantity,
      }))
      : [])
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity !== InventoryReservation) return []
      return [
        { id: 'one', sourceId: 'order-1', catalogVariantId: 'A', quantity: '2', status: 'active', metadata: { allocationState: 'allocated' } },
        { id: 'other', sourceId: 'order-1', catalogVariantId: 'other', quantity: '50', status: 'active' },
        ...(heldB ? [{ id: 'two', sourceId: 'order-1', catalogVariantId: 'B', quantity: String(heldB), status: 'active' }] : []),
      ] as InventoryReservation[]
    })
    const [order] = await salesOrderInventoryEnricher!.enrichMany!([{ id: 'order-1' }], createContext(true, queryEngine))
    expect(order._wms.reservationSummary.status).toBe(expected)
    expect(order._wms.stockSummary).toEqual([
      { catalogVariantId: 'A', reserved: '0', available: '0', excess: '1' },
      { catalogVariantId: 'B', reserved: '0', available: '0' },
      { catalogVariantId: 'other', reserved: '0', available: '0', excess: '50' },
    ])
  })

  it('displays a remaining allocation after its order line was removed without crediting it to a new line', async () => {
    const queryEngine = createQueryEngine((entity) => entity === E.sales.sales_order_line
      ? [{ order_id: 'order-1', kind: 'product', product_variant_id: 'B', quantity: '2' }]
      : [])
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) {
        return [{ id: 'one', sourceId: 'order-1', catalogVariantId: 'A', quantity: '2', status: 'active' }] as InventoryReservation[]
      }
      if (entity === InventoryBalance) {
        return [{ catalogVariantId: 'A', quantityOnHand: '5', quantityAllocated: '2', quantityReserved: '0' }] as InventoryBalance[]
      }
      return []
    })
    const [order] = await salesOrderInventoryEnricher!.enrichMany!([{ id: 'order-1' }], createContext(true, queryEngine))
    expect(order._wms.reservationSummary.status).toBe('unreserved')
    expect(order._wms.stockSummary).toContainEqual({ catalogVariantId: 'A', available: '3', reserved: '0', excess: '2' })
  })

  it.each([
    { unit: 'pc', held: '2', expected: 'partially_reserved', mismatch: false },
    { unit: 'pc', held: '24', expected: 'fully_reserved', mismatch: false },
    { unit: 'box', held: '2', expected: 'fully_reserved', mismatch: false },
    { unit: 'kg', held: '24', expected: 'unreserved', mismatch: true },
  ])('compares $held held in $unit to two boxes using the saved conversion', async ({ unit, held, expected, mismatch }) => {
    const queryEngine = createQueryEngine((entity) => entity === E.sales.sales_order_line ? [
      { order_id: 'order-1', kind: 'product', product_variant_id: 'variant', quantity: '2', quantity_unit: 'box', normalized_quantity: '24', normalized_unit: 'pc' },
    ] : [])
    const context = createContext(true, queryEngine)
    const profileRead = context.em.fork().execute
    profileRead.mockResolvedValue([{ id: 'variant', default_uom: unit }] as never)
    findWithDecryptionMock.mockImplementation(async (_em, entity) => entity === InventoryReservation
      ? [{ id: 'one', sourceId: 'order-1', catalogVariantId: 'variant', quantity: held, status: 'active' }] as InventoryReservation[]
      : [])
    const [order] = await salesOrderInventoryEnricher!.enrichMany!([{ id: 'order-1' }], context)
    expect(order._wms.reservationSummary.status).toBe(expected)
    expect(order._wms.stockSummary[0].unitMismatch === true).toBe(mismatch)
    expect(order._wms.stockSummary[0]).not.toHaveProperty('excess')
    expect(profileRead).toHaveBeenCalledWith(expect.stringContaining('wms_product_inventory_profiles'), ['tenant-1', 'org-1', 'variant'])
  })

  it('excludes staging, dock, ineligible lots and inactive warehouses from Available', async () => {
    const queryEngine = createQueryEngine((entityId) => {
      if (entityId === E.sales.sales_order_line) {
        return [
          {
            id: 'line-1',
            order_id: 'order-1',
            product_variant_id: 'variant-1',
            quantity: '2',
            line_number: 1,
          },
        ]
      }
      return []
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) return []
      if (entity === SalesOrderWarehouseAssignment) return []
      if (entity === Warehouse) {
        return [{ id: 'warehouse-1', name: 'Main DC', code: 'MAIN' } as Warehouse]
      }
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '0',
            quantityAllocated: '0',
            location: { id: 'loc-bin', type: 'bin' },
          } as InventoryBalance,
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '7',
            quantityReserved: '0',
            quantityAllocated: '0',
            location: { id: 'loc-staging', type: 'staging' },
          } as InventoryBalance,
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '3',
            quantityReserved: '0',
            quantityAllocated: '0',
            location: { id: 'loc-dock', type: 'dock' },
          } as InventoryBalance,
          ...[
            { lot: { status: 'quarantine' } },
            { lot: { status: 'hold' } },
            { lot: { status: 'available', expiresAt: new Date('2001-01-01') } },
            { lot: { status: 'available', deletedAt: new Date() } },
            { warehouse: { isActive: false } },
            { location: { type: 'bin', deletedAt: new Date() } },
          ].map((details) => ({
            catalogVariantId: 'variant-1', quantityOnHand: '9', quantityReserved: '0', quantityAllocated: '0', ...details,
          } as InventoryBalance)),
        ]
      }
      return []
    })

    const result = await salesOrderInventoryEnricher!.enrichMany!(
      [{ id: 'order-1', orderNumber: 'SO-1' }],
      createContext(true, queryEngine),
    )

    const balanceCall = findWithDecryptionMock.mock.calls.find((call) => call[1] === InventoryBalance)
    expect(balanceCall?.[3]).toEqual({ populate: ['location', 'warehouse', 'lot'] })
    expect(result[0]?._wms?.stockSummary).toEqual([
      { catalogVariantId: 'variant-1', available: '10', reserved: '0' },
    ])
  })

  it('excludes ineligible lots and inactive warehouses from catalog Available but keeps them on hand', async () => {
    const catalogEnricher = enrichers.find((enricher) => enricher.id === 'wms.catalog-variant-inventory')
    findWithDecryptionMock.mockImplementation(async (_em, entity) =>
      entity === InventoryBalance
        ? [
            { quantityOnHand: '10', quantityReserved: '0', lot: { status: 'available', expiresAt: new Date('2999-01-01') } },
            { quantityOnHand: '3', quantityReserved: '1', lot: { status: 'quarantine' } },
            { quantityOnHand: '4', quantityReserved: '0', lot: { status: 'hold' } },
            { quantityOnHand: '5', quantityReserved: '0', lot: { status: 'available', expiresAt: new Date('2000-01-01') } },
            { quantityOnHand: '6', quantityReserved: '0', lot: null, warehouse: { isActive: false } },
            { quantityOnHand: '7', quantityReserved: '0', lot: null },
          ].map((row) => ({ catalogVariantId: 'variant-1', quantityAllocated: '0', ...row }) as unknown as InventoryBalance)
        : [],
    )

    const result = await catalogEnricher!.enrichMany!([{ id: 'variant-1' }], createContext(true))

    expect(result[0]).toMatchObject({
      _wms: { stockSummary: [{ onHand: '35', reserved: '1', available: '17' }] },
    })
  })

  it('prefers explicit warehouse assignment over reservation-derived warehouse', async () => {
    const queryEngine = createQueryEngine((entityId) => {
      if (entityId === E.sales.sales_order_line) {
        return [
          {
            id: 'line-1',
            order_id: 'order-1',
            product_variant_id: 'variant-1',
            quantity: '2',
            line_number: 1,
          },
        ]
      }
      return []
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === SalesOrderWarehouseAssignment) {
        return [
          {
            id: 'assignment-1',
            salesOrderId: 'order-1',
            warehouse: { id: 'warehouse-explicit' },
          } as SalesOrderWarehouseAssignment,
        ]
      }

      if (entity === InventoryReservation) {
        return [
          {
            id: 'reservation-1',
            sourceId: 'order-1',
            catalogVariantId: 'variant-1',
            quantity: '2',
            status: 'active',
            warehouse: { id: 'warehouse-reserved' },
          } as InventoryReservation,
        ]
      }

      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '2',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-explicit' },
          } as InventoryBalance,
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '100',
            quantityReserved: '15',
            quantityAllocated: '0',
            warehouse: { id: 'warehouse-other' },
          } as InventoryBalance,
        ]
      }

      if (entity === Warehouse) {
        return [
          { id: 'warehouse-explicit', name: 'East DC', code: 'EAST' } as Warehouse,
          { id: 'warehouse-reserved', name: 'West DC', code: 'WEST' } as Warehouse,
        ]
      }

      return []
    })

    const result = await salesOrderInventoryEnricher!.enrichMany!(
      [{ id: 'order-1' }],
      createContext(true, queryEngine),
    )

    expect(result[0]).toEqual({
      id: 'order-1',
      _wms: {
        assignedWarehouseId: 'warehouse-explicit',
        assignedWarehouseName: 'East DC',
        isExplicitlyAssigned: true,
        stockSummary: [{ catalogVariantId: 'variant-1', available: '8', reserved: '2' }],
        reservationSummary: {
          status: 'fully_reserved',
          reservationIds: ['reservation-1'],
          reservations: [
            {
              id: 'reservation-1',
              reservationLabel: 'West DC · 2',
              catalogVariantId: 'variant-1',
              warehouseId: 'warehouse-reserved',
              warehouseName: 'West DC',
              quantity: '2',
              variantName: null,
              variantSku: null,
            },
          ],
        },
        inboundSummary: {
          openAsnCount: 0,
          nextExpectedAt: null,
        },
      },
    })
  })

  it('falls back assignedWarehouseId to primary warehouse when no active reservations exist', async () => {
    const queryEngine = createQueryEngine((entityId) => {
      if (entityId === E.sales.sales_order_line) {
        return [
          {
            id: 'line-1',
            order_id: 'order-1',
            product_variant_id: 'variant-1',
            quantity: '2',
            line_number: 1,
          },
        ]
      }
      return []
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) {
        return []
      }

      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '0',
            quantityAllocated: '0',
          } as InventoryBalance,
        ]
      }

      return []
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === SalesOrderWarehouseAssignment) {
        return []
      }

      if (entity === InventoryReservation) {
        return []
      }

      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '0',
            quantityAllocated: '0',
          } as InventoryBalance,
        ]
      }

      if (entity === Warehouse) {
        return [{ id: 'warehouse-primary', name: 'Primary DC' } as Warehouse]
      }

      return []
    })

    findOneWithDecryptionMock.mockResolvedValue({ id: 'warehouse-primary' } as Warehouse)

    const result = await salesOrderInventoryEnricher!.enrichMany!(
      [{ id: 'order-1', orderNumber: 'SO-1' }],
      createContext(true, queryEngine),
    )

    expect(findOneWithDecryptionMock).toHaveBeenCalled()
    expect(result).toEqual([
      {
        id: 'order-1',
        orderNumber: 'SO-1',
        _wms: {
          assignedWarehouseId: 'warehouse-primary',
          assignedWarehouseName: 'Primary DC',
          isExplicitlyAssigned: false,
          stockSummary: [{ catalogVariantId: 'variant-1', available: '10', reserved: '0' }],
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
  })

  it('adds additive inboundSummary from open ASN aggregate (no full ASN load)', async () => {
    const queryEngine = createQueryEngine((entityId) => {
      if (entityId === E.sales.sales_order_line) {
        return [
          {
            id: 'line-1',
            order_id: 'order-1',
            product_variant_id: 'variant-1',
            quantity: '1',
            line_number: 1,
          },
        ]
      }
      return []
    })
    const expectedAt = new Date('2026-04-18T12:00:00.000Z')
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation || entity === InventoryBalance || entity === SalesOrderWarehouseAssignment) {
        return []
      }
      return []
    })

    const context = createContext(true, queryEngine, {
      open_asn_count: 2,
      next_expected_at: expectedAt,
    })
    const result = await salesOrderInventoryEnricher!.enrichMany!([{ id: 'order-1' }], context)

    expect(result[0]?._wms?.inboundSummary).toEqual({
      openAsnCount: 2,
      nextExpectedAt: expectedAt.toISOString(),
    })
    expect(context.__inboundSummaryExecute).toHaveBeenCalledWith(
      expect.stringMatching(/count\(\*\)::int as open_asn_count[\s\S]*min\(expected_at\)/),
      ['org-1', 'tenant-1'],
    )
  })

  it('keeps stock and reservation summaries when inboundSummary ASN SQL fails', async () => {
    const queryEngine = createQueryEngine((entityId) => {
      if (entityId === E.sales.sales_order_line) {
        return [
          {
            id: 'line-1',
            order_id: 'order-1',
            product_variant_id: 'variant-1',
            quantity: '2',
            line_number: 1,
          },
        ]
      }
      return []
    })
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryReservation) {
        return [
          {
            id: 'res-1',
            sourceId: 'order-1',
            catalogVariantId: 'variant-1',
            quantity: '1',
            status: 'active',
            warehouse: { id: 'wh-1' },
          } as InventoryReservation,
        ]
      }
      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '10',
            quantityReserved: '1',
            quantityAllocated: '0',
          } as InventoryBalance,
        ]
      }
      if (entity === SalesOrderWarehouseAssignment) return []
      if (entity === Warehouse) {
        return [{ id: 'wh-1', name: 'Main' } as Warehouse]
      }
      return []
    })

    const context = createContext(true, queryEngine)
    context.__inboundSummaryExecute.mockRejectedValueOnce(new Error('relation "wms_asns" does not exist'))

    const result = await salesOrderInventoryEnricher!.enrichMany!([{ id: 'order-1' }], context)

    expect(result[0]?._wms?.stockSummary).toEqual([
      { catalogVariantId: 'variant-1', available: '9', reserved: '1' },
    ])
    expect(result[0]?._wms?.reservationSummary).toMatchObject({
      reservationIds: ['res-1'],
      reservations: [
        expect.objectContaining({
          id: 'res-1',
          reservationLabel: 'Main · 1',
          catalogVariantId: 'variant-1',
          warehouseId: 'wh-1',
          warehouseName: 'Main',
          quantity: '1',
        }),
      ],
    })
    expect(result[0]?._wms?.inboundSummary).toEqual({
      openAsnCount: 0,
      nextExpectedAt: null,
    })
  })

  it('adds direct WMS inventory data to catalog variants', async () => {
    const catalogVariantInventoryEnricher = enrichers.find(
      (enricher) => enricher.id === 'wms.catalog-variant-inventory',
    )

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === ProductInventoryProfile) {
        return [
          {
            id: 'profile-variant-1',
            catalogProductId: 'product-1',
            catalogVariantId: 'variant-1',
            defaultUom: 'pc',
            defaultStrategy: 'fifo',
            trackLot: true,
            trackSerial: false,
            trackExpiration: false,
            reorderPoint: '10',
            safetyStock: '4',
          } as ProductInventoryProfile,
        ]
      }

      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '9',
            quantityReserved: '2',
            quantityAllocated: '1',
          } as InventoryBalance,
        ]
      }

      return []
    })

    const result = await catalogVariantInventoryEnricher!.enrichMany!(
      [{ id: 'variant-1', product_id: 'product-1', sku: 'SKU-1' }],
      createContext(true),
    )

    expect(result).toEqual([
      {
        id: 'variant-1',
        product_id: 'product-1',
        sku: 'SKU-1',
        _wms: {
          inventoryProfile: {
            profileId: 'profile-variant-1',
            catalogProductId: 'product-1',
            catalogVariantId: 'variant-1',
            defaultUom: 'pc',
            defaultStrategy: 'fifo',
            trackLot: true,
            trackSerial: false,
            trackExpiration: false,
            reorderPoint: '10',
            safetyStock: '4',
          },
          stockSummary: [
            {
              catalogVariantId: 'variant-1',
              onHand: '9',
              reserved: '2',
              allocated: '1',
              available: '6',
            },
          ],
          reorderStatus: {
            state: 'below_reorder_point',
            available: '6',
            reorderPoint: '10',
            safetyStock: '4',
          },
        },
      },
    ])
  })

  it('adds aggregated WMS inventory data to catalog products', async () => {
    const catalogProductInventoryEnricher = enrichers.find(
      (enricher) => enricher.id === 'wms.catalog-product-inventory',
    )

    const queryEngine = createQueryEngine((entityId) => {
      if (entityId === E.catalog.catalog_product_variant) {
        return [
          { id: 'variant-1', product_id: 'product-1' },
          { id: 'variant-2', product_id: 'product-1' },
        ]
      }
      return []
    })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === ProductInventoryProfile) {
        return [
          {
            id: 'profile-product-1',
            catalogProductId: 'product-1',
            catalogVariantId: null,
            defaultUom: 'pc',
            defaultStrategy: 'fifo',
            trackLot: false,
            trackSerial: false,
            trackExpiration: false,
            reorderPoint: '12',
            safetyStock: '5',
          } as ProductInventoryProfile,
        ]
      }

      if (entity === InventoryBalance) {
        return [
          {
            catalogVariantId: 'variant-1',
            quantityOnHand: '3',
            quantityReserved: '1',
            quantityAllocated: '0',
          } as InventoryBalance,
          {
            catalogVariantId: 'variant-2',
            quantityOnHand: '4',
            quantityReserved: '0',
            quantityAllocated: '1',
          } as InventoryBalance,
        ]
      }

      return []
    })

    const result = await catalogProductInventoryEnricher!.enrichMany!(
      [{ id: 'product-1', title: 'Aurora Jacket' }],
      createContext(true, queryEngine),
    )

    expect(queryEngine.query).toHaveBeenCalledWith(
      E.catalog.catalog_product_variant,
      expect.objectContaining({ filters: { product_id: { $in: ['product-1'] } } }),
    )
    expect(result).toEqual([
      {
        id: 'product-1',
        title: 'Aurora Jacket',
        _wms: {
          inventoryProfile: {
            profileId: 'profile-product-1',
            catalogProductId: 'product-1',
            catalogVariantId: null,
            defaultUom: 'pc',
            defaultStrategy: 'fifo',
            trackLot: false,
            trackSerial: false,
            trackExpiration: false,
            reorderPoint: '12',
            safetyStock: '5',
          },
          stockSummary: [
            {
              catalogVariantId: 'variant-1',
              onHand: '3',
              reserved: '1',
              allocated: '0',
              available: '2',
            },
            {
              catalogVariantId: 'variant-2',
              onHand: '4',
              reserved: '0',
              allocated: '1',
              available: '3',
            },
          ],
          reorderStatus: {
            state: 'below_safety_stock',
            available: '5',
            reorderPoint: '12',
            safetyStock: '5',
          },
        },
      },
    ])
  })
})
