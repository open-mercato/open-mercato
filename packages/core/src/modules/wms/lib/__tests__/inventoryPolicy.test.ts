/** @jest-environment node */

import {
  evaluateLowStock,
  isBalanceLocationReservable,
  isLotEligible,
  isReservableLocationType,
  resolveReservationStrategyFromProfile,
  sortBucketsForStrategy,
  type InventoryStrategyBucket,
} from '../inventoryPolicy'

function makeBucket(
  overrides: Partial<InventoryStrategyBucket> & Pick<InventoryStrategyBucket, 'warehouseId' | 'locationId' | 'catalogVariantId'>,
): InventoryStrategyBucket {
  return {
    warehouseId: overrides.warehouseId,
    locationId: overrides.locationId,
    catalogVariantId: overrides.catalogVariantId,
    createdAt: overrides.createdAt ?? new Date('2026-01-01T00:00:00.000Z'),
    lotId: overrides.lotId ?? null,
    lotExpiresAt: overrides.lotExpiresAt ?? null,
    serialNumber: overrides.serialNumber ?? null,
  }
}

describe('wms inventory policy helpers', () => {
  it('sorts buckets by receipt age for FIFO and reverse age for LIFO', () => {
    const older = makeBucket({
      warehouseId: 'warehouse-1',
      locationId: 'location-1',
      catalogVariantId: 'variant-1',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    })
    const newer = makeBucket({
      warehouseId: 'warehouse-1',
      locationId: 'location-2',
      catalogVariantId: 'variant-1',
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
    })

    const receiptMap = new Map<string, Date>([
      ['warehouse-1::location-1::variant-1::::', new Date('2026-01-03T00:00:00.000Z')],
      ['warehouse-1::location-2::variant-1::::', new Date('2026-01-04T00:00:00.000Z')],
    ])

    expect(sortBucketsForStrategy([newer, older], 'fifo', receiptMap)).toEqual([older, newer])
    expect(sortBucketsForStrategy([older, newer], 'lifo', receiptMap)).toEqual([newer, older])
  })

  it('sorts FEFO buckets by earliest expiration regardless of receipt date', () => {
    const longExpiry = makeBucket({
      warehouseId: 'warehouse-1',
      locationId: 'location-1',
      catalogVariantId: 'variant-1',
      lotId: 'lot-1',
      lotExpiresAt: new Date('2026-03-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    })
    const shortExpiry = makeBucket({
      warehouseId: 'warehouse-1',
      locationId: 'location-2',
      catalogVariantId: 'variant-1',
      lotId: 'lot-2',
      lotExpiresAt: new Date('2026-02-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-05T00:00:00.000Z'),
    })

    const receiptMap = new Map<string, Date>([
      ['warehouse-1::location-1::variant-1::lot-1::', new Date('2026-01-02T00:00:00.000Z')],
      ['warehouse-1::location-2::variant-1::lot-2::', new Date('2026-01-01T00:00:00.000Z')],
    ])

    expect(sortBucketsForStrategy([longExpiry, shortExpiry], 'fefo', receiptMap)).toEqual([
      shortExpiry,
      longExpiry,
    ])
  })

  it.each([null, new Date('2027-01-01')])('uses receipt order for FEFO ties with expiry %s', (lotExpiresAt) => {
    const common = { warehouseId: 'warehouse', catalogVariantId: 'variant', lotExpiresAt }
    const march = makeBucket({ ...common, locationId: 'first', createdAt: new Date('2026-01-01') })
    const february = makeBucket({ ...common, locationId: 'second', createdAt: new Date('2026-01-02') })
    const receiptMap = new Map([
      ['warehouse::first::variant::::', new Date('2026-03-01')],
      ['warehouse::second::variant::::', new Date('2026-02-01')],
    ])

    expect(sortBucketsForStrategy([march, february], 'fefo', receiptMap)).toEqual([february, march])
  })

  it('forces FEFO when expiration tracking is enabled and otherwise respects explicit strategy', () => {
    expect(
      resolveReservationStrategyFromProfile(
        { trackExpiration: true, defaultStrategy: 'lifo' },
        'fifo',
      ),
    ).toBe('fefo')

    expect(
      resolveReservationStrategyFromProfile(
        { trackExpiration: false, defaultStrategy: 'lifo' },
        'fifo',
      ),
    ).toBe('fifo')

    expect(resolveReservationStrategyFromProfile(null, undefined)).toBe('fifo')
  })

  it('evaluates lot eligibility for reservation buckets', () => {
    const now = new Date('2026-06-13T12:00:00.000Z')
    expect(isLotEligible(null, now)).toBe(true)
    expect(isLotEligible({ status: 'available', expiresAt: new Date('2026-07-01T00:00:00.000Z') }, now)).toBe(true)
    expect(isLotEligible({ status: 'hold', expiresAt: null }, now)).toBe(false)
    expect(isLotEligible({ status: 'quarantine', expiresAt: null }, now)).toBe(false)
    expect(isLotEligible({ status: 'expired', expiresAt: null }, now)).toBe(false)
    expect(isLotEligible({ status: 'available', expiresAt: new Date('2026-06-01T00:00:00.000Z') }, now)).toBe(false)
  })

  it('refuses a soft-deleted lot like the read path does', () => {
    const now = new Date('2026-06-15T00:00:00.000Z')
    expect(isLotEligible({ status: 'available', expiresAt: null, deletedAt: new Date('2026-06-10T00:00:00.000Z') }, now)).toBe(false)
    expect(isLotEligible({ status: 'available', expiresAt: null, deletedAt: null }, now)).toBe(true)
  })

  it('treats staging and dock location types as non-reservable', () => {
    expect(isReservableLocationType('bin')).toBe(true)
    expect(isReservableLocationType('slot')).toBe(true)
    expect(isReservableLocationType('staging')).toBe(false)
    expect(isReservableLocationType('dock')).toBe(false)
    expect(isReservableLocationType(null)).toBe(true)
    expect(isReservableLocationType(undefined)).toBe(true)

    expect(isBalanceLocationReservable({ location: { id: 'loc-1', type: 'bin' } })).toBe(true)
    expect(isBalanceLocationReservable({ location: { id: 'loc-2', type: 'staging' } })).toBe(false)
    expect(isBalanceLocationReservable({ location: { id: 'loc-3', type: 'dock' } })).toBe(false)
    expect(isBalanceLocationReservable({ location: 'loc-string-only' })).toBe(true)
    expect(isBalanceLocationReservable({})).toBe(true)
  })

  it('evaluates low-stock threshold state across reorder and safety bands', () => {
    expect(
      evaluateLowStock(
        {
          reorderPoint: '10',
          safetyStock: '4',
        },
        11,
      ),
    ).toBeNull()

    expect(
      evaluateLowStock(
        {
          reorderPoint: '10',
          safetyStock: '4',
        },
        6,
      ),
    ).toEqual({
      state: 'below_reorder_point',
      reorderPoint: '10',
      safetyStock: '4',
      availableQuantity: '6',
    })

    expect(
      evaluateLowStock(
        {
          reorderPoint: '10',
          safetyStock: '4',
        },
        4,
      ),
    ).toEqual({
      state: 'below_safety_stock',
      reorderPoint: '10',
      safetyStock: '4',
      availableQuantity: '4',
    })
  })
})
