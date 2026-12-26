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

    const profile = makeProfile()
    const balance = makeBalance()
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
      if (entity === ProductInventoryProfile) return [profile]
      if (entity === InventoryBalance) return [balance]
      if (entity === InventoryReservation) return [] as InventoryReservation[]
      if (entity === InventoryMovement) return [movement]
      return []
    })

    const execute = jest
      .fn()
      .mockResolvedValueOnce([{ count: 2 }])
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([{ count: 0 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([])

    const em = {
      getConnection: () => ({ execute }),
    } as never

    const payload = await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    })

    expect(payload.kpis).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'lowStock', count: 1, deltaSinceYesterday: null }),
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
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      ProductInventoryProfile,
      expect.objectContaining({
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
      undefined,
      expect.objectContaining({
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
    )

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

  it('loadOperationalDashboard counts low stock for variants covered by a product-level profile', async () => {
    const productId = '55555555-5555-4555-8555-555555555555'
    const variantId = '44444444-4444-4444-8444-444444444444'
    const profile = makeProfile({
      catalogProductId: productId,
      catalogVariantId: null,
      reorderPoint: '10',
      safetyStock: '5',
    })
    const balance = makeBalance({ catalogVariantId: variantId, quantityOnHand: '2' })

    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === ProductInventoryProfile) return [profile]
      if (entity === InventoryBalance) return [balance]
      return []
    })

    const execute = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('select id, product_id from catalog_product_variants')) {
        return [{ id: variantId, product_id: productId }]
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
        expect.objectContaining({ id: 'lowStock', count: 1 }),
        expect.objectContaining({ id: 'reorderCritical', count: 1 }),
      ]),
    )
    const variantLookup = execute.mock.calls.find((call) =>
      String(call[0]).includes('select id, product_id from catalog_product_variants'),
    )
    expect(variantLookup?.[1]).toEqual([
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      productId,
    ])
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

  it('loadOperationalDashboard lists expiry cards for a warehouse whose stocked lots expire after 100 zero-stock ones', async () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    jest.useFakeTimers()
    jest.setSystemTime(now)

    const warehouseId = '11111111-1111-4111-8111-111111111111'
    const makeLot = (id: string, expiresAt: Date) =>
      ({
        id,
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        lotNumber: id.toUpperCase(),
        sku: 'SKU-1',
        catalogVariantId: '44444444-4444-4444-8444-444444444444',
        status: 'available',
        expiresAt,
        updatedAt: now,
      }) as InventoryLot
    const zeroStockExpiringLots = Array.from({ length: 100 }, (_, index) =>
      makeLot(`empty-soon-${index}`, new Date(now.getTime() + (index + 1) * 60 * 1000)),
    )
    const zeroStockPastDueLots = Array.from({ length: 100 }, (_, index) =>
      makeLot(`empty-past-${index}`, new Date('2026-04-01T00:00:00.000Z')),
    )
    const stockedExpiringLot = makeLot('stocked-soon', new Date('2026-06-01T00:00:00.000Z'))
    const stockedPastDueLot = makeLot('stocked-past', new Date('2026-05-01T00:00:00.000Z'))
    const zeroStockBalances = [...zeroStockExpiringLots, ...zeroStockPastDueLots].map((lot) =>
      makeBalance({ warehouseId, lot, quantityOnHand: '3', quantityReserved: '3' }),
    )
    const balances = [
      ...zeroStockBalances,
      makeBalance({ warehouseId, quantityOnHand: '4', lot: stockedExpiringLot }),
      makeBalance({ warehouseId, quantityOnHand: '2', lot: stockedPastDueLot }),
    ]

    findOneWithDecryptionMock.mockResolvedValue({ id: warehouseId } as Warehouse)
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === InventoryBalance) return balances
      return []
    })
    const execute = jest.fn().mockResolvedValue([])
    const em = {
      getConnection: () => ({ execute }),
    } as never

    const payload = await loadOperationalDashboard(em, {
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      warehouseId,
    })

    expect(payload.expiryLots).toEqual([
      expect.objectContaining({ id: 'stocked-soon', category: 'expiringSoon', availableQuantity: 4 }),
      expect.objectContaining({ id: 'stocked-past', category: 'pastDue', availableQuantity: 2 }),
    ])

    jest.useRealTimers()
  })

  describe('loadOperationalDashboard expiry cards', () => {
    const now = new Date('2026-05-28T12:00:00.000Z')
    const todayStart = new Date('2026-05-28T00:00:00.000Z')
    const warehouseA = '11111111-1111-4111-8111-111111111111'
    const warehouseB = '22222222-2222-4222-8222-222222222222'

    const makeLot = (id: string, expiresAt: Date | null, overrides: Partial<InventoryLot> = {}) =>
      ({
        id,
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        lotNumber: id.toUpperCase(),
        sku: 'SKU-1',
        catalogVariantId: '44444444-4444-4444-8444-444444444444',
        status: 'available',
        expiresAt,
        updatedAt: now,
        ...overrides,
      }) as InventoryLot

    async function loadExpiryLots(balances: InventoryBalance[], warehouseId?: string) {
      findOneWithDecryptionMock.mockResolvedValue({ id: warehouseId } as Warehouse)
      findWithDecryptionMock.mockImplementation(async (_em, entity) => {
        if (entity === InventoryBalance) return balances
        return []
      })
      const execute = jest.fn().mockResolvedValue([])
      const em = { getConnection: () => ({ execute }) } as never
      const payload = await loadOperationalDashboard(em, {
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        tenantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        warehouseId,
      })
      return payload.expiryLots.map(({ id, category, availableQuantity }) => ({ id, category, availableQuantity }))
    }

    beforeEach(() => {
      jest.useFakeTimers()
      jest.setSystemTime(now)
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('excludes lots without positive available stock, unavailable lots and deleted lots', async () => {
      const soon = new Date('2026-06-01T00:00:00.000Z')
      const rows = await loadExpiryLots(
        [
          makeBalance({ lot: makeLot('fully-reserved', soon), quantityOnHand: '5', quantityReserved: '5' }),
          makeBalance({ lot: makeLot('fully-allocated', soon), quantityOnHand: '5', quantityAllocated: '5' }),
          makeBalance({ lot: makeLot('on-hold', soon, { status: 'hold' }), quantityOnHand: '5' }),
          makeBalance({ lot: makeLot('quarantined', soon, { status: 'quarantine' }), quantityOnHand: '5' }),
          makeBalance({ lot: makeLot('deleted', soon, { deletedAt: now }), quantityOnHand: '5' }),
          makeBalance({ lot: makeLot('no-expiry', null), quantityOnHand: '5' }),
          makeBalance({ lot: makeLot('partly-reserved', soon), quantityOnHand: '5', quantityReserved: '2' }),
        ],
        warehouseA,
      )

      expect(rows).toEqual([{ id: 'partly-reserved', category: 'expiringSoon', availableQuantity: 3 }])
    })

    it('excludes cross-tenant and cross-organization lots attached to a scoped balance', async () => {
      const ownLot = makeLot('own-lot', new Date('2026-06-05T00:00:00.000Z'))
      const otherTenantLot = makeLot('other-tenant-lot', new Date('2026-05-01T00:00:00.000Z'), {
        tenantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      })
      const otherOrgLot = makeLot('other-org-lot', new Date('2026-06-02T00:00:00.000Z'), {
        organizationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      })

      const rows = await loadExpiryLots(
        [
          makeBalance({ warehouseId: warehouseA, lot: ownLot, quantityOnHand: '4' }),
          makeBalance({ warehouseId: warehouseA, lot: otherTenantLot, quantityOnHand: '10' }),
          makeBalance({ warehouseId: warehouseA, lot: otherOrgLot, quantityOnHand: '10' }),
        ],
        warehouseA,
      )

      expect(rows).toEqual([{ id: 'own-lot', category: 'expiringSoon', availableQuantity: 4 }])
    })

    it('splits lots between expiring soon and past due on the UTC day and window boundaries', async () => {
      const cutoff = new Date(todayStart.getTime() + 30 * 24 * 60 * 60 * 1000)
      const rows = await loadExpiryLots(
        [
          makeBalance({ lot: makeLot('today-start', todayStart) }),
          makeBalance({ lot: makeLot('window-end', cutoff) }),
          makeBalance({ lot: makeLot('after-window', new Date(cutoff.getTime() + 1000)) }),
          makeBalance({ lot: makeLot('just-past-due', new Date(todayStart.getTime() - 1000)) }),
        ],
        warehouseA,
      )

      expect(rows).toEqual([
        { id: 'today-start', category: 'expiringSoon', availableQuantity: 1 },
        { id: 'window-end', category: 'expiringSoon', availableQuantity: 1 },
        { id: 'just-past-due', category: 'pastDue', availableQuantity: 1 },
      ])
    })

    it('orders cards by expiry then id and caps each card at five lots', async () => {
      const sameDay = new Date('2026-06-02T00:00:00.000Z')
      const rows = await loadExpiryLots(
        [
          makeBalance({ lot: makeLot('lot-g', new Date('2026-06-05T00:00:00.000Z')) }),
          makeBalance({ lot: makeLot('lot-c', sameDay) }),
          makeBalance({ lot: makeLot('lot-a', sameDay) }),
          makeBalance({ lot: makeLot('lot-f', new Date('2026-06-04T00:00:00.000Z')) }),
          makeBalance({ lot: makeLot('lot-b', sameDay) }),
          makeBalance({ lot: makeLot('lot-z', new Date('2026-06-01T00:00:00.000Z')) }),
          makeBalance({ lot: makeLot('lot-e', new Date('2026-06-03T00:00:00.000Z')) }),
        ],
        warehouseA,
      )

      expect(rows.map(({ id }) => id)).toEqual(['lot-z', 'lot-a', 'lot-b', 'lot-c', 'lot-e'])
    })

    it('sums a lot across bins of the selected warehouse only and across warehouses without a filter', async () => {
      const soon = new Date('2026-06-01T00:00:00.000Z')
      const sharedLot = makeLot('shared', soon)
      const otherWarehouseLot = makeLot('other-warehouse-only', new Date('2026-05-30T00:00:00.000Z'))
      const balances = [
        makeBalance({ warehouseId: warehouseA, lot: sharedLot, quantityOnHand: '1' }),
        makeBalance({ warehouseId: warehouseA, lot: sharedLot, quantityOnHand: '2', quantityReserved: '3' }),
        makeBalance({ warehouseId: warehouseA, lot: sharedLot, quantityOnHand: '4' }),
        makeBalance({ warehouseId: warehouseB, lot: sharedLot, quantityOnHand: '6' }),
        makeBalance({ warehouseId: warehouseB, lot: otherWarehouseLot, quantityOnHand: '2' }),
      ]

      await expect(loadExpiryLots(balances.filter((balance) => balance.warehouse.id === warehouseA), warehouseA))
        .resolves.toEqual([{ id: 'shared', category: 'expiringSoon', availableQuantity: 5 }])
      await expect(loadExpiryLots(balances)).resolves.toEqual([
        { id: 'other-warehouse-only', category: 'expiringSoon', availableQuantity: 2 },
        { id: 'shared', category: 'expiringSoon', availableQuantity: 11 },
      ])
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
    expect(movementDailySqls).toHaveLength(3)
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
