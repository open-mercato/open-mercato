/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  Asn,
} from '../../data/entities'
import {
  buildDailyBuckets,
  buildExpiryLotRows,
  buildMonthlyMovementTrends,
  computeLowStockCounts,
  loadOperationalDashboard,
  mapDailyCountsToSparkline,
  resolveEffectiveProfilesByVariant,
  OperationalDashboardWarehouseNotFoundError,
  resolveLotAvailableQuantity,
  startOfUtcDay,
} from '../loadOperationalDashboard'

const findWithDecryptionMock = jest.mocked(findWithDecryption)
const findOneWithDecryptionMock = jest.mocked(findOneWithDecryption)

function makeProfile(overrides: Partial<ProductInventoryProfile> = {}): ProductInventoryProfile {
  return {
    catalogVariantId: '44444444-4444-4444-8444-444444444444',
    reorderPoint: '5',
    safetyStock: '2',
    ...overrides,
  } as ProductInventoryProfile
}

function makeBalance(overrides: Partial<InventoryBalance> & { warehouseId?: string } = {}): InventoryBalance {
  const warehouseId = overrides.warehouseId ?? '11111111-1111-4111-8111-111111111111'
  return {
    catalogVariantId: '44444444-4444-4444-8444-444444444444',
    quantityOnHand: '1',
    quantityReserved: '0',
    quantityAllocated: '0',
    warehouse: { id: warehouseId } as Warehouse,
    lot: null,
    ...overrides,
  } as InventoryBalance
}

function isExpiringSoonCountSql(sql: string): boolean {
  return (
    sql.includes('count(distinct l.id)') &&
    sql.includes('l.expires_at <= ?') &&
    !sql.includes('generate_series')
  )
}

describe('loadOperationalDashboard helpers', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockReset()
  })

  it('computeLowStockCounts counts variants below reorder and safety stock', () => {
    const profiles = [makeProfile()]
    const balances = [makeBalance()]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 1,
    })
  })

  it('computeLowStockCounts scopes counts to a selected warehouse', () => {
    const profiles = [makeProfile()]
    const balances = [
      makeBalance({ warehouseId: '11111111-1111-4111-8111-111111111111' }),
      makeBalance({ warehouseId: '22222222-2222-4222-8222-222222222222' }),
    ]

    expect(
      computeLowStockCounts(profiles, balances, '11111111-1111-4111-8111-111111111111'),
    ).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 1,
    })
  })

  it('computeLowStockCounts counts reorder critical at or below safety stock above the reorder point', () => {
    const profiles = [makeProfile({ reorderPoint: '2', safetyStock: '5' })]
    const balances = [
      makeBalance({ quantityOnHand: '3' }),
      makeBalance({ warehouseId: '22222222-2222-4222-8222-222222222222', quantityOnHand: '5' }),
      makeBalance({ warehouseId: '33333333-3333-4333-8333-333333333333', quantityOnHand: '6' }),
    ]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 0,
      reorderCriticalCount: 0,
    })
    expect(computeLowStockCounts(profiles, balances, '11111111-1111-4111-8111-111111111111')).toEqual({
      lowStockCount: 0,
      reorderCriticalCount: 1,
    })
    expect(computeLowStockCounts(profiles, balances, '22222222-2222-4222-8222-222222222222')).toEqual({
      lowStockCount: 0,
      reorderCriticalCount: 1,
    })
    expect(computeLowStockCounts(profiles, balances, '33333333-3333-4333-8333-333333333333')).toEqual({
      lowStockCount: 0,
      reorderCriticalCount: 0,
    })
  })

  it('computeLowStockCounts compares the total across warehouses when no warehouse is selected', () => {
    const lowWarehouseId = '11111111-1111-4111-8111-111111111111'
    const profiles = [makeProfile({ reorderPoint: '10', safetyStock: '5' })]
    const balances = [
      makeBalance({ warehouseId: lowWarehouseId, quantityOnHand: '2' }),
      makeBalance({ warehouseId: '22222222-2222-4222-8222-222222222222', quantityOnHand: '50' }),
    ]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 0,
      reorderCriticalCount: 0,
    })
    expect(computeLowStockCounts(profiles, balances, lowWarehouseId)).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 1,
    })
  })

  it('computeLowStockCounts counts a variant once when it is low in several warehouses', () => {
    const profiles = [
      makeProfile({ reorderPoint: '5', safetyStock: '3' }),
      makeProfile({ catalogVariantId: '66666666-6666-4666-8666-666666666666', reorderPoint: '5', safetyStock: '3' }),
    ]
    const balances = [
      makeBalance({ quantityOnHand: '1' }),
      makeBalance({ warehouseId: '22222222-2222-4222-8222-222222222222', quantityOnHand: '1' }),
      makeBalance({
        catalogVariantId: '66666666-6666-4666-8666-666666666666',
        warehouseId: '22222222-2222-4222-8222-222222222222',
        quantityOnHand: '4',
      }),
    ]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 2,
      reorderCriticalCount: 1,
    })
  })

  it('computeLowStockCounts does not count reorder critical without a safety stock', () => {
    const profiles = [makeProfile({ reorderPoint: '5', safetyStock: '0' })]
    const balances = [makeBalance({ quantityOnHand: '0' })]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 0,
    })
  })

  it('computeLowStockCounts skips warehouses where a variant has no balance rows', () => {
    const firstWarehouseId = '11111111-1111-4111-8111-111111111111'
    const secondWarehouseId = '22222222-2222-4222-8222-222222222222'
    const stockedVariantId = '44444444-4444-4444-8444-444444444444'
    const otherVariantId = '66666666-6666-4666-8666-666666666666'
    const profiles = [
      makeProfile({ catalogVariantId: stockedVariantId }),
      makeProfile({ catalogVariantId: otherVariantId }),
    ]
    const balances = [
      makeBalance({ catalogVariantId: stockedVariantId, warehouseId: firstWarehouseId, quantityOnHand: '10' }),
      makeBalance({ catalogVariantId: otherVariantId, warehouseId: secondWarehouseId, quantityOnHand: '10' }),
    ]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 0,
      reorderCriticalCount: 0,
    })
    expect(computeLowStockCounts(profiles, balances, secondWarehouseId)).toEqual({
      lowStockCount: 0,
      reorderCriticalCount: 0,
    })
  })

  it('computeLowStockCounts still counts a depleted balance row in its warehouse', () => {
    const warehouseId = '22222222-2222-4222-8222-222222222222'
    const profiles = [makeProfile()]
    const balances = [makeBalance({ warehouseId, quantityOnHand: '0' })]

    expect(computeLowStockCounts(profiles, balances, warehouseId)).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 1,
    })
  })

  it('computeLowStockCounts ignores staging and dock stock, like the low-stock balance filter', () => {
    const profiles = [makeProfile({ reorderPoint: '5', safetyStock: '0' })]
    const balances = [
      makeBalance({ quantityOnHand: '2', location: { type: 'bin' } as InventoryBalance['location'] }),
      makeBalance({ quantityOnHand: '30', location: { type: 'dock' } as InventoryBalance['location'] }),
      makeBalance({ quantityOnHand: '20', location: { type: 'staging' } as InventoryBalance['location'] }),
    ]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 0,
    })
  })

  it('computeLowStockCounts counts a variant whose only stock is on a dock', () => {
    const profiles = [makeProfile({ reorderPoint: '5', safetyStock: '1' })]
    const balances = [
      makeBalance({ quantityOnHand: '50', location: { type: 'dock' } as InventoryBalance['location'] }),
    ]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 1,
    })
  })

  it('computeLowStockCounts falls back to a product-level profile for its variants', () => {
    const productId = '55555555-5555-4555-8555-555555555555'
    const variantId = '44444444-4444-4444-8444-444444444444'
    const profiles = [
      makeProfile({ catalogProductId: productId, catalogVariantId: null, reorderPoint: '10', safetyStock: '5' }),
    ]
    const balances = [makeBalance({ catalogVariantId: variantId, quantityOnHand: '2' })]

    expect(computeLowStockCounts(profiles, balances)).toEqual({
      lowStockCount: 0,
      reorderCriticalCount: 0,
    })
    expect(
      computeLowStockCounts(profiles, balances, null, new Map([[productId, [variantId]]])),
    ).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 1,
    })
  })

  it('resolveEffectiveProfilesByVariant prefers a variant-level profile over the product-level one', () => {
    const productId = '55555555-5555-4555-8555-555555555555'
    const overriddenVariantId = '44444444-4444-4444-8444-444444444444'
    const fallbackVariantId = '66666666-6666-4666-8666-666666666666'
    const productProfile = makeProfile({
      catalogProductId: productId,
      catalogVariantId: null,
      reorderPoint: '10',
      safetyStock: '5',
    })
    const variantProfile = makeProfile({
      catalogProductId: productId,
      catalogVariantId: overriddenVariantId,
      reorderPoint: '1',
      safetyStock: '0',
    })

    const effective = resolveEffectiveProfilesByVariant(
      [productProfile, variantProfile],
      new Map([[productId, [overriddenVariantId, fallbackVariantId]]]),
    )

    expect(effective.get(overriddenVariantId)).toBe(variantProfile)
    expect(effective.get(fallbackVariantId)).toBe(productProfile)

    const balances = [
      makeBalance({ catalogVariantId: overriddenVariantId, quantityOnHand: '2' }),
      makeBalance({ catalogVariantId: fallbackVariantId, quantityOnHand: '7' }),
    ]
    expect(
      computeLowStockCounts(
        [productProfile, variantProfile],
        balances,
        null,
        new Map([[productId, [overriddenVariantId, fallbackVariantId]]]),
      ),
    ).toEqual({
      lowStockCount: 1,
      reorderCriticalCount: 0,
    })
  })

  it('mapDailyCountsToSparkline aligns SQL buckets with the dashboard trend window', () => {
    const now = new Date('2026-05-28T15:00:00.000Z')
    const dayBuckets = buildDailyBuckets(3, now)

    expect(
      mapDailyCountsToSparkline(dayBuckets, [
        { day: dayBuckets[1]!, count: 4 },
        { day: dayBuckets[2]!, count: 2 },
      ]),
    ).toEqual([0, 4, 2])
  })

  it('buildExpiryLotRows returns expiring-soon and past-due rows with available quantities', () => {
    const warehouseId = '11111111-1111-4111-8111-111111111111'
    const expiringLot = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      lotNumber: 'LOT-EXP',
      sku: 'SKU-EXP',
      expiresAt: new Date('2026-06-15T00:00:00.000Z'),
    } as InventoryLot
    const pastDueLot = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      lotNumber: 'LOT-PAST',
      sku: 'SKU-PAST',
      expiresAt: new Date('2026-05-01T00:00:00.000Z'),
    } as InventoryLot
    const balances = [
      makeBalance({
        warehouseId,
        lot: expiringLot,
        quantityOnHand: '4',
      }),
      makeBalance({
        warehouseId,
        lot: pastDueLot,
        quantityOnHand: '2',
      }),
    ]

    const rows = buildExpiryLotRows([expiringLot], [pastDueLot], balances, warehouseId)

    expect(rows).toEqual([
      expect.objectContaining({
        id: expiringLot.id,
        category: 'expiringSoon',
        availableQuantity: 4,
      }),
      expect.objectContaining({
        id: pastDueLot.id,
        category: 'pastDue',
        availableQuantity: 2,
      }),
    ])
    expect(resolveLotAvailableQuantity(expiringLot.id, balances, warehouseId)).toBe(4)
  })

  it('buildExpiryLotRows with warehouseId null aggregates available stock across warehouses', () => {
    const expiringLot = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      lotNumber: 'LOT-EXP',
      sku: 'SKU-EXP',
      expiresAt: new Date('2026-06-15T00:00:00.000Z'),
    } as InventoryLot
    const pastDueLot = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      lotNumber: 'LOT-PAST',
      sku: 'SKU-PAST',
      expiresAt: new Date('2026-05-01T00:00:00.000Z'),
    } as InventoryLot
    const balances = [
      makeBalance({
        warehouseId: '11111111-1111-4111-8111-111111111111',
        lot: expiringLot,
        quantityOnHand: '3',
      }),
      makeBalance({
        warehouseId: '22222222-2222-4222-8222-222222222222',
        lot: expiringLot,
        quantityOnHand: '2',
      }),
      makeBalance({
        warehouseId: '11111111-1111-4111-8111-111111111111',
        lot: pastDueLot,
        quantityOnHand: '1',
      }),
    ]

    const rows = buildExpiryLotRows([expiringLot], [pastDueLot], balances, null)

    expect(rows).toEqual([
      expect.objectContaining({
        id: expiringLot.id,
        category: 'expiringSoon',
        availableQuantity: 5,
      }),
      expect.objectContaining({
        id: pastDueLot.id,
        category: 'pastDue',
        availableQuantity: 1,
      }),
    ])
  })

  it('buildExpiryLotRows excludes expiring-soon lots with zero available quantity', () => {
    const warehouseId = '11111111-1111-4111-8111-111111111111'
    const expiringLotWithStock = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      lotNumber: 'LOT-EXP',
      sku: 'SKU-EXP',
      expiresAt: new Date('2026-06-15T00:00:00.000Z'),
    } as InventoryLot
    const expiringLotWithoutStock = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      lotNumber: 'LOT-EMPTY',
      sku: 'SKU-EMPTY',
      expiresAt: new Date('2026-06-20T00:00:00.000Z'),
    } as InventoryLot
    const balances = [
      makeBalance({
        warehouseId,
        lot: expiringLotWithStock,
        quantityOnHand: '4',
      }),
      makeBalance({
        warehouseId,
        lot: expiringLotWithoutStock,
        quantityOnHand: '0',
      }),
    ]

    const rows = buildExpiryLotRows(
      [expiringLotWithStock, expiringLotWithoutStock],
      [],
      balances,
      warehouseId,
    )

    expect(rows).toEqual([
      expect.objectContaining({
        id: expiringLotWithStock.id,
        category: 'expiringSoon',
        availableQuantity: 4,
      }),
    ])
  })

  it('loadOperationalDashboard rejects unknown warehouse ids in tenant scope', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)

    await expect(
      loadOperationalDashboard({ getConnection: jest.fn() } as never, {
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        warehouseId: '11111111-1111-4111-8111-111111111111',
      }),
    ).rejects.toBeInstanceOf(OperationalDashboardWarehouseNotFoundError)

    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      Warehouse,
      expect.objectContaining({ id: '11111111-1111-4111-8111-111111111111' }),
      undefined,
      expect.objectContaining({
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      }),
    )
  })

  it('loadOperationalDashboard returns KPI payload with null deltas except today moves', async () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    jest.useFakeTimers()
    jest.setSystemTime(now)

    const movement = {
      id: '99999999-9999-4999-8999-999999999999',
      type: 'receipt',
      quantity: '3',
      catalogVariantId: '44444444-4444-4444-8444-444444444444',
      referenceType: 'manual',
      referenceId: '88888888-8888-4888-8888-888888888888',
      reason: null,
      performedAt: now,
      warehouse: { id: '11111111-1111-4111-8111-111111111111', code: 'MAIN', name: 'Main' },
      locationFrom: null,
      locationTo: { code: 'A-01' },
    } as InventoryMovement

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryMovement) return [movement]
      return []
    })

    const execute = jest.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('as low_stock_count')) {
        return [{ low_stock_count: 1, reorder_critical_count: 1 }]
      }
      if (sql.includes('from wms_inventory_reservations') && !sql.includes('generate_series')) {
        return [{ count: 3 }]
      }
      if (sql.includes('performed_at >= ? and performed_at < ?')) {
        const start = params?.[2] as Date | undefined
        if (start?.toISOString() === '2026-05-28T00:00:00.000Z') return [{ count: 2 }]
        if (start?.toISOString() === '2026-05-27T00:00:00.000Z') return [{ count: 1 }]
      }
      if (sql.includes('count(distinct l.id)')) {
        return [{ count: 0 }]
      }
      if (sql.includes('quantity < 0') && sql.includes('as day')) {
        return [{ day: new Date('2026-05-28T00:00:00.000Z'), count: 4 }]
      }
      return []
    })

    const em = {
      getConnection: () => ({ execute }),
    } as never

    const payload = await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })

    expect(payload.kpis).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'lowStock',
          count: 1,
          deltaSinceYesterday: null,
          sparkline: [0, 0, 0, 0, 0, 0, 4],
        }),
        expect.objectContaining({
          id: 'reorderCritical',
          count: 1,
          deltaSinceYesterday: null,
          sparkline: [0, 0, 0, 0, 0, 0, 4],
        }),
        expect.objectContaining({ id: 'agingReservations', count: 3, deltaSinceYesterday: null }),
        expect.objectContaining({ id: 'pastDue', count: 0, deltaSinceYesterday: null }),
        expect.objectContaining({ id: 'todaysMoves', count: 2, deltaSinceYesterday: 1 }),
      ]),
    )
    expect(payload.recentActivity).toHaveLength(1)
    expect(payload.recentActivity[0]).toMatchObject({
      movementType: 'receipt',
      referenceLabel: null,
      reasonCode: null,
      source: null,
    })
    expect(payload.expiryLots).toEqual([])
    expect(payload.monthlyTrends).toHaveLength(6)
    expect(payload.monthlyTrends[0]).toEqual({
      month: 'Dec',
      monthStart: '2025-12-01T00:00:00.000Z',
      receive: 0,
      allocate: 0,
    })
    expect(payload.monthlyTrends[5]).toEqual({
      month: 'May',
      monthStart: '2026-05-01T00:00:00.000Z',
      receive: 0,
      allocate: 0,
    })

    const queriedEntities = findWithDecryptionMock.mock.calls.map((call) => call[1])
    expect(queriedEntities).toEqual([InventoryMovement])
    expect(queriedEntities).not.toContain(ProductInventoryProfile)
    expect(queriedEntities).not.toContain(InventoryBalance)
    expect(queriedEntities).not.toContain(InventoryReservation)

    const negativeAdjustDailyCalls = execute.mock.calls.filter(
      (call) => String(call[0]).includes('as day') && String(call[0]).includes('quantity < 0'),
    )
    expect(negativeAdjustDailyCalls).toHaveLength(1)

    jest.useRealTimers()
  })

  it('enriches ASN receive activity with reference label and reason code', async () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    jest.useFakeTimers()
    jest.setSystemTime(now)

    const asnId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01'
    const movement = {
      id: '99999999-9999-4999-8999-999999999999',
      type: 'receipt',
      quantity: '3',
      catalogVariantId: '44444444-4444-4444-8444-444444444444',
      referenceType: 'po',
      referenceId: 'e351bb6a-3d96-4a1b-8c2d-1234567890ab',
      reason: null,
      reasonCode: null,
      metadata: {
        source: 'asn_receive',
        asnId,
      },
      performedAt: now,
      warehouse: { id: '11111111-1111-4111-8111-111111111111', code: 'MAIN', name: 'Main' },
      locationFrom: null,
      locationTo: { code: 'STAGING-01' },
    } as InventoryMovement

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === ProductInventoryProfile) return []
      if (entity === InventoryBalance) return []
      if (entity === InventoryReservation) return [] as InventoryReservation[]
      if (entity === InventoryMovement) return [movement]
      if (entity === Asn) {
        return [
          {
            id: asnId,
            referenceNumber: 'ASN-1042',
          },
        ] as never
      }
      return []
    })

    const execute = jest.fn().mockResolvedValue([])
    const em = {
      getConnection: () => ({ execute }),
    } as never

    const payload = await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })

    expect(payload.recentActivity[0]).toMatchObject({
      movementType: 'receipt',
      referenceType: 'po',
      referenceId: 'e351bb6a-3d96-4a1b-8c2d-1234567890ab',
      referenceLabel: 'ASN-1042',
      reasonCode: 'asn_receive',
      source: 'asn_receive',
    })

    jest.useRealTimers()
  })

  it('loadOperationalDashboard aggregates low stock and aging reservations in SQL without hydrating balances, profiles, or reservations', async () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    jest.useFakeTimers()
    jest.setSystemTime(now)

    const warehouseId = '11111111-1111-4111-8111-111111111111'
    const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    findOneWithDecryptionMock.mockResolvedValue({ id: warehouseId } as Warehouse)
    findWithDecryptionMock.mockResolvedValue([])

    const execute = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('as low_stock_count')) {
        return [{ low_stock_count: 4, reorder_critical_count: 2 }]
      }
      if (sql.includes('from wms_inventory_reservations') && !sql.includes('generate_series')) {
        return [{ count: 7 }]
      }
      return []
    })
    const em = {
      getConnection: () => ({ execute }),
    } as never

    const payload = await loadOperationalDashboard(em, {
      organizationId: orgId,
      tenantId,
      warehouseId,
    })

    expect(payload.kpis).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'lowStock', count: 4 }),
        expect.objectContaining({ id: 'reorderCritical', count: 2 }),
        expect.objectContaining({ id: 'agingReservations', count: 7 }),
      ]),
    )

    const lowStockCall = execute.mock.calls.find((call) => String(call[0]).includes('as low_stock_count'))
    const lowStockSql = String(lowStockCall?.[0])
    expect(lowStockSql).toContain('from wms_inventory_balances b')
    expect(lowStockSql).toContain('left join wms_warehouse_locations l')
    expect(lowStockSql).toContain('l.deleted_at is not null')
    expect(lowStockSql).toContain('left join wms_warehouses w')
    expect(lowStockSql).toContain('w.is_active is false')
    expect(lowStockSql).toContain('w.deleted_at is not null')
    expect(lowStockSql).toContain('left join wms_inventory_lots lot')
    expect(lowStockSql).toContain("lot.status is distinct from 'available'")
    expect(lowStockSql).toContain('lot.deleted_at is not null')
    expect(lowStockSql).toContain('lot.expires_at <= ?')
    expect(lowStockSql).toContain('left join wms_product_inventory_profiles vp')
    expect(lowStockSql).toContain('left join catalog_product_variants v')
    expect(lowStockSql).toContain('left join wms_product_inventory_profiles pp')
    expect(lowStockSql).toContain('and b.warehouse_id = ?')
    expect(lowStockCall?.[1]).toEqual([
      'staging',
      'dock',
      now,
      orgId,
      tenantId,
      warehouseId,
      orgId,
      tenantId,
      orgId,
      tenantId,
      orgId,
      tenantId,
    ])

    const agingCall = execute.mock.calls.find(
      (call) =>
        String(call[0]).includes('from wms_inventory_reservations') &&
        !String(call[0]).includes('generate_series'),
    )
    const agingSql = String(agingCall?.[0])
    expect(agingSql).toContain("status = 'active'")
    expect(agingSql).toContain('created_at <= ?')
    expect(agingSql).toContain('and warehouse_id = ?')
    expect(agingCall?.[1]).toEqual([
      orgId,
      tenantId,
      new Date('2026-05-21T00:00:00.000Z'),
      warehouseId,
    ])

    const queriedEntities = findWithDecryptionMock.mock.calls.map((call) => call[1])
    expect(queriedEntities).not.toContain(ProductInventoryProfile)
    expect(queriedEntities).not.toContain(InventoryBalance)
    expect(queriedEntities).not.toContain(InventoryReservation)

    jest.useRealTimers()
  })

  it('loadOperationalDashboard counts every expiring-soon lot with available stock beyond the 100-row lot fetch', async () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    jest.useFakeTimers()
    jest.setSystemTime(now)

    const totalExpiringLots = 150
    const expiringLots = Array.from({ length: totalExpiringLots }, (_, index) => ({
      id: `lot-${index}`,
      lotNumber: `LOT-${index}`,
      sku: `SKU-${index}`,
      catalogVariantId: '44444444-4444-4444-8444-444444444444',
      status: 'available',
      expiresAt: new Date(now.getTime() + (index + 1) * 60 * 60 * 1000),
      updatedAt: now,
    })) as InventoryLot[]
    const balances = expiringLots.map((lot) =>
      makeBalance({ quantityOnHand: '5', lot: { id: lot.id } as InventoryLot }),
    )

    findWithDecryptionMock.mockImplementation(async (_em, entity, where, options) => {
      if (entity === InventoryBalance) return balances
      if (entity === InventoryLot) {
        const expiresAt = (where as { expiresAt?: Record<string, unknown> }).expiresAt
        if (!expiresAt || !('$gte' in expiresAt)) return []
        return expiringLots.slice(0, options?.limit ?? expiringLots.length)
      }
      return []
    })

    const execute = jest.fn().mockImplementation(async (sql: string) =>
      isExpiringSoonCountSql(sql) ? [{ count: totalExpiringLots }] : [],
    )
    const em = {
      getConnection: () => ({ execute }),
    } as never

    const payload = await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })

    expect(payload.kpis).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'expiringSoon', count: totalExpiringLots }),
      ]),
    )
    const countCall = execute.mock.calls.find((call) => isExpiringSoonCountSql(String(call[0])))
    expect(String(countCall?.[0])).toContain('quantity_allocated')
    expect(String(countCall?.[0])).toContain('b.organization_id = l.organization_id')
    expect(String(countCall?.[0])).toContain('b.tenant_id = l.tenant_id')
    expect(countCall?.[1]).toEqual([
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      new Date('2026-05-28T00:00:00.000Z'),
      new Date('2026-06-27T00:00:00.000Z'),
    ])

    jest.useRealTimers()
  })

  it('loadOperationalDashboard scopes the expiring-soon lot count to the selected warehouse', async () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    jest.useFakeTimers()
    jest.setSystemTime(now)

    const warehouseId = '11111111-1111-4111-8111-111111111111'
    findOneWithDecryptionMock.mockResolvedValue({ id: warehouseId } as Warehouse)
    findWithDecryptionMock.mockResolvedValue([])
    const execute = jest.fn().mockImplementation(async (sql: string) =>
      isExpiringSoonCountSql(sql) ? [{ count: 3 }] : [],
    )
    const em = {
      getConnection: () => ({ execute }),
    } as never

    const payload = await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      warehouseId,
    })

    expect(payload.kpis).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'expiringSoon', count: 3 })]),
    )
    const countCall = execute.mock.calls.find((call) => isExpiringSoonCountSql(String(call[0])))
    expect(String(countCall?.[0])).toContain('b.warehouse_id = ?')
    expect(countCall?.[1]).toEqual([
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      new Date('2026-05-28T00:00:00.000Z'),
      new Date('2026-06-27T00:00:00.000Z'),
      warehouseId,
    ])

    jest.useRealTimers()
  })

  it('buildMonthlyMovementTrends keys buckets by UTC year-month across a year boundary and emits ISO monthStart', () => {
    const now = new Date('2026-02-15T12:00:00.000Z')
    const trends = buildMonthlyMovementTrends(
      [
        // Same calendar month name as 2026-02 but prior year: must not collide into 2026-02.
        { month_start: new Date('2025-02-01T00:00:00.000Z'), type: 'receipt', count: 99 },
        { month_start: '2025-11-01T00:00:00.000Z', type: 'receipt', count: 4 },
        { month_start: '2025-11-01T00:00:00.000Z', type: 'return_receive', count: '2' },
        { month_start: new Date('2025-12-01T00:00:00.000Z'), type: 'pick', count: 5 },
        { month_start: new Date('2026-01-01T00:00:00.000Z'), type: 'pack', count: 3 },
        { month_start: '2026-02-01T00:00:00.000Z', type: 'receipt', count: 7 },
      ],
      now,
    )

    expect(trends).toEqual([
      { month: 'Sep', monthStart: '2025-09-01T00:00:00.000Z', receive: 0, allocate: 0 },
      { month: 'Oct', monthStart: '2025-10-01T00:00:00.000Z', receive: 0, allocate: 0 },
      { month: 'Nov', monthStart: '2025-11-01T00:00:00.000Z', receive: 6, allocate: 0 },
      { month: 'Dec', monthStart: '2025-12-01T00:00:00.000Z', receive: 0, allocate: 5 },
      { month: 'Jan', monthStart: '2026-01-01T00:00:00.000Z', receive: 0, allocate: 3 },
      { month: 'Feb', monthStart: '2026-02-01T00:00:00.000Z', receive: 7, allocate: 0 },
    ])
  })

  describe('loadOperationalDashboard expiry cards SQL queries', () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    const todayStart = new Date('2026-05-28T00:00:00.000Z')
    const expiringCutoff = new Date('2026-06-27T00:00:00.000Z')
    const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const tenantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const warehouseA = '11111111-1111-4111-8111-111111111111'

    beforeEach(() => {
      jest.useFakeTimers()
      jest.setSystemTime(now)
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('queries expiring-soon and past-due expiry card rows via SQL with positive summed availability, ordering, and limit', async () => {
      findOneWithDecryptionMock.mockResolvedValue({ id: warehouseA } as Warehouse)
      findWithDecryptionMock.mockResolvedValue([])

      const execute = jest.fn().mockImplementation(async (sql: string) => {
        if (sql.includes('as available_quantity') && sql.includes('l.expires_at >= ? and l.expires_at <= ?')) {
          return [
            {
              id: 'stocked-soon',
              lot_number: 'LOT-SOON',
              sku: 'SKU-1',
              catalog_variant_id: '44444444-4444-4444-8444-444444444444',
              expires_at: new Date('2026-06-01T00:00:00.000Z'),
              available_quantity: '4',
              status: 'available',
              updated_at: now,
            },
          ]
        }
        if (sql.includes('as available_quantity') && sql.includes('l.expires_at < ?')) {
          return [
            {
              id: 'stocked-past',
              lot_number: 'LOT-PAST',
              sku: 'SKU-2',
              catalog_variant_id: '55555555-5555-4555-8555-555555555555',
              expires_at: '2026-05-01T00:00:00.000Z',
              available_quantity: 2,
              status: 'available',
              updated_at: null,
            },
          ]
        }
        return []
      })
      const em = { getConnection: () => ({ execute }) } as never

      const payload = await loadOperationalDashboard(em, {
        organizationId: orgId,
        tenantId,
        warehouseId: warehouseA,
      })

      expect(payload.expiryLots).toEqual([
        {
          id: 'stocked-soon',
          lotNumber: 'LOT-SOON',
          sku: 'SKU-1',
          catalogVariantId: '44444444-4444-4444-8444-444444444444',
          expiresAt: '2026-06-01T00:00:00.000Z',
          availableQuantity: 4,
          status: 'available',
          updatedAt: now.toISOString(),
          category: 'expiringSoon',
        },
        {
          id: 'stocked-past',
          lotNumber: 'LOT-PAST',
          sku: 'SKU-2',
          catalogVariantId: '55555555-5555-4555-8555-555555555555',
          expiresAt: '2026-05-01T00:00:00.000Z',
          availableQuantity: 2,
          status: 'available',
          updatedAt: null,
          category: 'pastDue',
        },
      ])

      const expiringCall = execute.mock.calls.find(
        (call) =>
          String(call[0]).includes('as available_quantity') &&
          String(call[0]).includes('l.expires_at >= ? and l.expires_at <= ?'),
      )
      const pastDueCall = execute.mock.calls.find(
        (call) =>
          String(call[0]).includes('as available_quantity') &&
          String(call[0]).includes('l.expires_at < ?'),
      )

      for (const call of [expiringCall, pastDueCall]) {
        const sql = String(call?.[0])
        expect(sql).toContain('b.organization_id = l.organization_id')
        expect(sql).toContain('b.tenant_id = l.tenant_id')
        expect(sql).toContain("l.status = 'available'")
        expect(sql).toContain('greatest(')
        expect(sql).toContain('order by l.expires_at asc, l.id asc')
        expect(sql).toContain('limit ?')
        expect(sql).toContain('and b.warehouse_id = ?')
      }
      expect(expiringCall?.[1]).toEqual([orgId, tenantId, todayStart, expiringCutoff, warehouseA, 5])
      expect(pastDueCall?.[1]).toEqual([orgId, tenantId, todayStart, warehouseA, 5])
    })

    it('omits warehouse filter on expiry card SQL queries when warehouseId is not set', async () => {
      findWithDecryptionMock.mockResolvedValue([])
      const execute = jest.fn().mockResolvedValue([])
      const em = { getConnection: () => ({ execute }) } as never

      await loadOperationalDashboard(em, {
        organizationId: orgId,
        tenantId,
      })

      const expiryCardCalls = execute.mock.calls.filter((call) =>
        String(call[0]).includes('as available_quantity'),
      )
      expect(expiryCardCalls).toHaveLength(2)
      for (const call of expiryCardCalls) {
        expect(String(call[0])).not.toContain('b.warehouse_id = ?')
      }
      expect(expiryCardCalls[0]?.[1]).toEqual([orgId, tenantId, todayStart, expiringCutoff, 5])
      expect(expiryCardCalls[1]?.[1]).toEqual([orgId, tenantId, todayStart, 5])
    })
  })

  it('startOfUtcDay normalizes timestamps to UTC midnight', () => {
    expect(startOfUtcDay(new Date('2026-05-28T23:59:59.000Z')).toISOString()).toBe(
      '2026-05-28T00:00:00.000Z',
    )
  })

  it('scopes both Past Due balance joins to the lot organization and tenant', async () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    jest.useFakeTimers()
    jest.setSystemTime(now)

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === ProductInventoryProfile) return []
      if (entity === InventoryBalance) return []
      if (entity === InventoryReservation) return [] as InventoryReservation[]
      if (entity === InventoryMovement) return [] as InventoryMovement[]
      return []
    })

    const execute = jest.fn().mockResolvedValue([])
    const em = {
      getConnection: () => ({ execute }),
    } as never

    await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })

    const queries = execute.mock.calls.map((call) => String(call[0]))
    const pastDueKpiSql = queries.find((sql) =>
      sql.includes('count(distinct l.id)') && sql.includes('l.expires_at < ?'),
    )
    expect(pastDueKpiSql).toContain('b.organization_id = l.organization_id')
    expect(pastDueKpiSql).toContain('b.tenant_id = l.tenant_id')

    const pastDueSparklineSql = queries.find((sql) =>
      sql.includes('expires_at < bucket.day') && sql.includes('generate_series'),
    )

    expect(pastDueSparklineSql).toBeDefined()
    expect(pastDueSparklineSql).toContain('join wms_inventory_balances b')
    expect(pastDueSparklineSql).toContain('b.organization_id = l.organization_id')
    expect(pastDueSparklineSql).toContain('b.tenant_id = l.tenant_id')
    expect(pastDueSparklineSql).toContain('quantity_allocated')
    expect(pastDueSparklineSql).not.toContain('b.warehouse_id = ?')

    jest.useRealTimers()
  })

  it('loadExpiringSoonDailyCounts requires available stock like the expiring-soon KPI', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    const execute = jest.fn().mockResolvedValue([])
    const em = {
      getConnection: () => ({ execute }),
    } as never

    await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })

    const expiringSoonSparklineSql = execute.mock.calls
      .map((call) => String(call[0]))
      .find((sql) => sql.includes('expires_at >= bucket.day') && sql.includes('generate_series'))

    expect(expiringSoonSparklineSql).toBeDefined()
    expect(expiringSoonSparklineSql).toContain('join wms_inventory_balances b')
    expect(expiringSoonSparklineSql).toContain('quantity_allocated')
    expect(expiringSoonSparklineSql).toContain('b.organization_id = l.organization_id')
    expect(expiringSoonSparklineSql).toContain('b.tenant_id = l.tenant_id')
    expect(expiringSoonSparklineSql).not.toContain('b.warehouse_id = ?')
  })

  it('loadExpiringSoonDailyCounts requires available stock in the selected warehouse', async () => {
    const warehouseId = '11111111-1111-4111-8111-111111111111'
    findOneWithDecryptionMock.mockResolvedValue({ id: warehouseId } as Warehouse)
    findWithDecryptionMock.mockResolvedValue([])
    const execute = jest.fn().mockResolvedValue([])
    const em = {
      getConnection: () => ({ execute }),
    } as never

    await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      warehouseId,
    })

    const expiringSoonSparklineCall = execute.mock.calls.find(
      (call) => String(call[0]).includes('expires_at >= bucket.day') && String(call[0]).includes('generate_series'),
    )

    expect(String(expiringSoonSparklineCall?.[0])).toContain('quantity_allocated')
    expect(String(expiringSoonSparklineCall?.[0])).toContain('b.organization_id = l.organization_id')
    expect(String(expiringSoonSparklineCall?.[0])).toContain('b.tenant_id = l.tenant_id')
    expect(String(expiringSoonSparklineCall?.[0])).toContain('b.warehouse_id = ?')
    expect(expiringSoonSparklineCall?.[1]).toEqual([
      expect.any(Date),
      expect.any(Date),
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      warehouseId,
    ])
  })

  it('uses explicit UTC truncation and fixed 24-hour intervals across all dashboard trend and sparkline queries', async () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    jest.useFakeTimers()
    jest.setSystemTime(now)

    findWithDecryptionMock.mockResolvedValue([])
    const execute = jest.fn().mockResolvedValue([])
    const em = {
      getConnection: () => ({ execute }),
    } as never

    await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })

    const queries = execute.mock.calls.map((call) => String(call[0]))
    const monthlySql = queries.find((sql) => sql.includes('as month_start'))
    expect(monthlySql).toContain("date_trunc('month', performed_at, 'UTC')")

    const movementDailySqls = queries.filter((sql) => sql.includes('as day') && sql.includes('wms_inventory_movements'))
    expect(movementDailySqls).toHaveLength(2)
    expect(movementDailySqls.filter((sql) => sql.includes('quantity < 0'))).toHaveLength(1)
    for (const sql of movementDailySqls) {
      expect(sql).toContain("date_trunc('day', performed_at, 'UTC')")
    }

    const seriesSqls = queries.filter((sql) => sql.includes('generate_series'))
    expect(seriesSqls).toHaveLength(3)
    for (const sql of seriesSqls) {
      expect(sql).toContain("interval '24 hours'")
      expect(sql).not.toMatch(/interval '\d+ days?'/i)
    }

    jest.useRealTimers()
  })
})
