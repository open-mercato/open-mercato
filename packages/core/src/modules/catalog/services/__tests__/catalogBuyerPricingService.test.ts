import type { EntityManager } from '@mikro-orm/postgresql'
import { salesCatalogCommerceLookup } from '@open-mercato/core/modules/sales/services/salesCatalogCommerceLookup'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import * as enabledModulesRegistry from '@open-mercato/shared/security/enabledModulesRegistry'
import { DefaultCatalogPricingService } from '../catalogPricingService'
import { DefaultCatalogBuyerPricingService, type BuyerPricingContext } from '../catalogBuyerPricingService'
import type { PriceRow } from '../../lib/pricing'

type MockTaxRate = {
  id: string
  tenantId: string
  organizationId: string
  rate: string
  customerGroupId: string | null
  channelId: string | null
  productCategoryId: string | null
  priority: number
  isDefault: boolean
  code: string
  startsAt: Date | null
  endsAt: Date | null
  deletedAt: null
}

const mockTaxRateStore: MockTaxRate[] = []
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/telemetry/runtime')>('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
    const tenantId = where.tenantId as string
    const organizationId = where.organizationId as string
    return mockTaxRateStore.filter((rate) => rate.tenantId === tenantId && rate.organizationId === organizationId)
  }),
}))

const findMock = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

const TENANT = 'tenant-1'
const ORG = 'org-1'
const em = { getMetadata: () => ({ has: () => true }) } as unknown as EntityManager
const scope = { tenantId: TENANT, organizationId: ORG }

function baseRow(overrides: Partial<PriceRow> = {}): PriceRow {
  return {
    id: overrides.id ?? 'price-id',
    organizationId: ORG,
    tenantId: TENANT,
    currencyCode: 'USD',
    priceKind: { id: 'pk-regular', code: 'regular', isPromotion: false } as any,
    kind: 'regular',
    minQuantity: 1,
    unitPriceNet: '10.00',
    unitPriceGross: null,
    createdAt: new Date('2024-01-01T00:00:00Z'),
    updatedAt: new Date('2024-01-01T00:00:00Z'),
    ...overrides,
  } as PriceRow
}

function baseContext(overrides: Partial<BuyerPricingContext> = {}): BuyerPricingContext {
  return {
    channelId: null,
    customerId: null,
    customerIds: [],
    customerGroupId: null,
    customerGroupIds: [],
    currencyCode: 'USD',
    quantity: 1,
    date: new Date('2024-02-01T00:00:00Z'),
    ...overrides,
  }
}

function addTaxRate(overrides: Partial<MockTaxRate> = {}): MockTaxRate {
  const rate: MockTaxRate = {
    id: overrides.id ?? `rate-${mockTaxRateStore.length + 1}`,
    tenantId: TENANT,
    organizationId: ORG,
    rate: '23.0000',
    customerGroupId: null,
    channelId: null,
    productCategoryId: null,
    priority: 0,
    isDefault: true,
    code: 'standard',
    startsAt: null,
    endsAt: null,
    deletedAt: null,
    ...overrides,
  }
  mockTaxRateStore.push(rate)
  return rate
}

function buildService(withLookup = true): DefaultCatalogBuyerPricingService {
  return new DefaultCatalogBuyerPricingService(
    new DefaultCatalogPricingService(null),
    withLookup ? salesCatalogCommerceLookup : undefined,
  )
}

beforeEach(() => {
  mockTaxRateStore.length = 0
  findMock.mockClear()
})

describe('DefaultCatalogBuyerPricingService.resolveLinePrice', () => {
  it.each(['explicit', 'fallback'])('refuses an overflowing price with an %s tax rate', async (taxSource) => {
    mockReportError.mockClear()
    if (taxSource === 'fallback') addTaxRate({ rate: '23' })
    const rows = [baseRow({
      unitPriceNet: '9'.repeat(300),
      unitPriceGross: null,
      taxRate: taxSource === 'explicit' ? '23' : null,
    })]

    const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

    expect(result).toMatchObject({
      priceRow: null,
      amountNet: null,
      amountGross: null,
      amountNetExact: null,
      amountGrossExact: null,
      taxRatePercent: null,
      priceIsPromotional: false,
      currentTier: null,
      nextTier: null,
      tiers: [],
    })
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'catalog',
      code: 'catalog.buyer_price_out_of_range',
    })
  })

  it('keeps the winning price when a different quantity tier overflows', async () => {
    mockReportError.mockClear()
    const rows = [
      baseRow({ id: 'tier-1', minQuantity: 1, unitPriceNet: '10', unitPriceGross: null, taxRate: '23' }),
      baseRow({ id: 'tier-5', minQuantity: 5, unitPriceNet: '9'.repeat(300), unitPriceGross: null, taxRate: '23' }),
    ]

    const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

    expect(result.priceRow?.id).toBe('tier-1')
    expect(result.amountGrossExact).toBe('12.3')
    expect(result.tiers).toEqual([])
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })

  it('keeps a large price whose derived side remains within the decimal range', async () => {
    const net = `1${'0'.repeat(299)}`
    const rows = [baseRow({ unitPriceNet: net, unitPriceGross: null, taxRate: '23' })]

    const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

    expect(result.priceRow?.id).toBe('price-id')
    expect(result.amountNetExact).toBe(net)
    expect(result.amountGrossExact).toBe(`123${'0'.repeat(297)}`)
  })

  it('propagates unrelated price resolution errors', async () => {
    const failure = new Error('[internal] pricing backend unavailable')
    const pricingService = new DefaultCatalogPricingService(null)
    jest.spyOn(pricingService, 'resolvePrice').mockRejectedValueOnce(failure)
    const service = new DefaultCatalogBuyerPricingService(pricingService, salesCatalogCommerceLookup)

    await expect(service.resolveLinePrice(em, [baseRow()], baseContext(), scope)).rejects.toBe(failure)
  })

  it('selects the winning price row and derives the missing side from the resolved tax rate', async () => {
    addTaxRate({ rate: '20.0000' })
    const rows = [baseRow({ id: 'regular', unitPriceNet: '10.00', unitPriceGross: null })]

    const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

    expect(result.priceRow?.id).toBe('regular')
    expect(result.amountNet).toBe(10)
    expect(result.amountGross).toBe(12)
    expect(result.taxRatePercent).toBe(20)
    expect(result.priceIsPromotional).toBe(false)
  })

  it('keeps every digit of the stored price and derives the other side exactly', async () => {
    const rows = [baseRow({
      id: 'exact',
      currencyCode: 'ETH',
      unitPriceNet: '1.000000000000000001',
      unitPriceGross: null,
      taxRate: '23',
    } as any)]

    const result = await buildService().resolveLinePrice(
      em,
      rows,
      baseContext({ currencyCode: 'ETH', currencyDecimalPlaces: 18 }),
      scope,
    )

    expect(result.amountNetExact).toBe('1.000000000000000001')
    expect(result.amountGrossExact).toBe('1.230000000000000001')
    expect(result.amountNet).toBe(1)
  })

  it('falls back to the ISO minor units, so an unconfigured crypto code rounds at four decimals', async () => {
    const rows = [baseRow({ id: 'unknown', currencyCode: 'ETH', unitPriceNet: '1.123456', unitPriceGross: null, taxRate: '23' } as any)]

    const result = await buildService().resolveLinePrice(em, rows, baseContext({ currencyCode: 'ETH' }), scope)

    expect(result.amountGrossExact).toBe('1.3819')
  })

  it('rounds a derived fiat side to four decimals as before', async () => {
    const rows = [baseRow({ id: 'fiat', unitPriceNet: '10.00', unitPriceGross: null, taxRate: '23' } as any)]

    const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

    expect(result.amountNetExact).toBe('10')
    expect(result.amountGrossExact).toBe('12.3')
  })

  it('returns only the known side without querying tax rates when the sales module is disabled', async () => {
    addTaxRate({ rate: '20.0000' })
    const rows = [baseRow({ id: 'gross-only', unitPriceNet: null, unitPriceGross: '12.00' })]

    const result = await buildService(false).resolveLinePrice(em, rows, baseContext(), scope)

    expect(result.priceRow?.id).toBe('gross-only')
    expect(result.amountNet).toBeNull()
    expect(result.amountGross).toBe(12)
    expect(result.taxRatePercent).toBeNull()
    expect(findMock).not.toHaveBeenCalled()
  })

  it('skips the tax-rate fallback when the module registry reports sales as disabled', async () => {
    jest.spyOn(enabledModulesRegistry, 'hasEnabledModulesRegistry').mockReturnValue(true)
    jest.spyOn(enabledModulesRegistry, 'isModuleEnabled').mockReturnValue(false)
    try {
      addTaxRate({ rate: '20.0000' })
      const rows = [baseRow({ id: 'gross-only', unitPriceNet: null, unitPriceGross: '12.00' })]

      const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

      expect(result.amountNet).toBeNull()
      expect(result.taxRatePercent).toBeNull()
      expect(findMock).not.toHaveBeenCalled()
    } finally {
      jest.restoreAllMocks()
    }
  })

  it('uses the row-carried tax rate instead of querying for a fallback when present', async () => {
    const rows = [baseRow({ id: 'with-rate', unitPriceNet: '10.00', unitPriceGross: null, taxRate: '15.0000' } as any)]

    const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

    expect(result.amountGross).toBe(11.5)
    expect(result.taxRatePercent).toBe(15)
    expect(findMock).not.toHaveBeenCalled()
  })

  describe.each(['-1', '-100', '-150'])('negative tax rate %s', (taxRate) => {
    it.each([
      { unitPriceNet: '10', unitPriceGross: null },
      { unitPriceNet: null, unitPriceGross: '12' },
      { unitPriceNet: '10', unitPriceGross: '12' },
    ])('refuses a row carrying the rate with prices %j', async (amounts) => {
      const rows = [baseRow({ ...amounts, taxRate })]

      const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

      expect(result.priceRow).toBeNull()
      expect(result.amountNetExact).toBeNull()
      expect(result.amountGrossExact).toBeNull()
      expect(result.taxRatePercent).toBeNull()
      expect(result.priceIsPromotional).toBe(false)
      expect(result.tiers).toEqual([])
      expect(findMock).not.toHaveBeenCalled()
    })

    it.each([
      { unitPriceNet: '10', unitPriceGross: null },
      { unitPriceNet: null, unitPriceGross: '12' },
    ])('refuses a negative fallback rate with prices %j', async (amounts) => {
      addTaxRate({ rate: taxRate })
      const rows = [baseRow(amounts)]

      const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

      expect(result.priceRow).toBeNull()
      expect(result.amountNetExact).toBeNull()
      expect(result.amountGrossExact).toBeNull()
      expect(result.taxRatePercent).toBeNull()
      expect(result.tiers).toEqual([])
    })
  })

  it('does not advertise quantity tiers when a tier has an invalid tax rate', async () => {
    const rows = [
      baseRow({ id: 'tier-1', minQuantity: 1, unitPriceNet: '10', taxRate: '0' }),
      baseRow({ id: 'tier-5', minQuantity: 5, unitPriceNet: '9', taxRate: '-100' }),
      baseRow({ id: 'tier-10', minQuantity: 10, unitPriceNet: '8', taxRate: '20' }),
    ]

    const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

    expect(result.priceRow?.id).toBe('tier-1')
    expect(result.amountNetExact).toBe('10')
    expect(result.amountGrossExact).toBe('10')
    expect(result.tiers).toEqual([])
    expect(result.currentTier).toBeNull()
    expect(result.nextTier).toBeNull()
  })

  it('prefers the active customer-group tax rate over the ungrouped default', async () => {
    addTaxRate({ rate: '23.0000', customerGroupId: null })
    addTaxRate({ rate: '5.0000', customerGroupId: 'group-a' })
    const rows = [baseRow({ unitPriceNet: '100.00', unitPriceGross: null })]

    const result = await buildService().resolveLinePrice(
      em,
      rows,
      baseContext({ customerGroupIds: ['group-a'] }),
      scope,
    )

    expect(result.taxRatePercent).toBe(5)
    expect(result.amountGross).toBe(105)
  })

  it('flags priceIsPromotional when the winning row is a promotional price kind', async () => {
    addTaxRate({ rate: '0.0000' })
    const rows = [
      baseRow({ id: 'regular', unitPriceNet: '10.00', unitPriceGross: null }),
      baseRow({
        id: 'promo',
        unitPriceNet: '8.00',
        unitPriceGross: null,
        priceKind: { id: 'pk-promo', code: 'promotion', isPromotion: true } as any,
        kind: 'promotion',
      }),
    ]

    const result = await buildService().resolveLinePrice(em, rows, baseContext(), scope)

    expect(result.priceRow?.id).toBe('promo')
    expect(result.priceIsPromotional).toBe(true)
  })

  it('returns a null price and no tiers when no row matches', async () => {
    const result = await buildService().resolveLinePrice(em, [], baseContext(), scope)

    expect(result.priceRow).toBeNull()
    expect(result.amountNet).toBeNull()
    expect(result.amountGross).toBeNull()
    expect(result.priceIsPromotional).toBe(false)
    expect(result.tiers).toEqual([])
    expect(result.currentTier).toBeNull()
    expect(result.nextTier).toBeNull()
  })

  it('collapses quantity tiers and resolves the current and next tier for the requested quantity', async () => {
    addTaxRate({ rate: '0.0000' })
    const rows = [
      baseRow({ id: 'tier-1', minQuantity: 1, unitPriceNet: '10.00', unitPriceGross: null }),
      baseRow({ id: 'tier-5', minQuantity: 5, unitPriceNet: '9.00', unitPriceGross: null }),
      baseRow({ id: 'tier-10', minQuantity: 10, unitPriceNet: '8.00', unitPriceGross: null }),
    ]

    const atFive = await buildService().resolveLinePrice(em, rows, baseContext({ quantity: 5 }), scope)
    expect(atFive.tiers).toEqual([
      { minQuantity: 1, maxQuantity: 4, amountNet: 10, amountGross: 10, amountNetExact: '10', amountGrossExact: '10' },
      { minQuantity: 5, maxQuantity: 9, amountNet: 9, amountGross: 9, amountNetExact: '9', amountGrossExact: '9' },
      { minQuantity: 10, maxQuantity: null, amountNet: 8, amountGross: 8, amountNetExact: '8', amountGrossExact: '8' },
    ])
    expect(atFive.currentTier).toEqual({ minQuantity: 5, maxQuantity: 9, amountNet: 9, amountGross: 9, amountNetExact: '9', amountGrossExact: '9' })
    expect(atFive.nextTier).toEqual({ minQuantity: 10, maxQuantity: null, amountNet: 8, amountGross: 8, amountNetExact: '8', amountGrossExact: '8' })

    const atTwelve = await buildService().resolveLinePrice(em, rows, baseContext({ quantity: 12 }), scope)
    expect(atTwelve.currentTier).toEqual({ minQuantity: 10, maxQuantity: null, amountNet: 8, amountGross: 8, amountNetExact: '8', amountGrossExact: '8' })
    expect(atTwelve.nextTier).toBeNull()
  })

  it('returns no tiers when every quantity resolves to the same price', async () => {
    addTaxRate({ rate: '0.0000' })
    const rows = [baseRow({ id: 'flat', minQuantity: 1, unitPriceNet: '10.00', unitPriceGross: null })]

    const result = await buildService().resolveLinePrice(em, rows, baseContext({ quantity: 3 }), scope)

    expect(result.tiers).toEqual([])
    expect(result.currentTier).toBeNull()
    expect(result.nextTier).toBeNull()
  })

  it('reports the authored priceBasis for net-only, gross-only, and two-sided price rows', async () => {
    addTaxRate({ rate: '5.0000' })
    const netOnly = await buildService().resolveLinePrice(
      em,
      [
        baseRow({
          id: 'net-only',
          unitPriceNet: '1.031',
          unitPriceGross: null,
          taxRate: null,
          priceKind: { id: 'pk-gross', code: 'regular', isPromotion: false, displayMode: 'including-tax' } as never,
        }),
      ],
      baseContext(),
      scope,
    )
    expect(netOnly.priceBasis).toBe('net')
    expect(netOnly.amountNetExact).toBe('1.031')
    expect(netOnly.amountGrossExact).toBe('1.0826')

    const grossOnly = await buildService().resolveLinePrice(
      em,
      [
        baseRow({
          id: 'gross-only',
          unitPriceNet: null,
          unitPriceGross: '20',
          taxRate: '23',
          priceKind: { id: 'pk-net', code: 'wholesale', isPromotion: false, displayMode: 'excluding-tax' } as never,
        }),
      ],
      baseContext(),
      scope,
    )
    expect(grossOnly.priceBasis).toBe('gross')

    const twoSidedGrossKind = await buildService().resolveLinePrice(
      em,
      [
        baseRow({
          id: 'two-sided-gross',
          unitPriceNet: '16.2602',
          unitPriceGross: '20',
          taxRate: '23',
          priceKind: { id: 'pk-gross', code: 'regular', isPromotion: false, displayMode: 'including-tax' } as never,
        }),
      ],
      baseContext(),
      scope,
    )
    expect(twoSidedGrossKind.priceBasis).toBe('gross')

    const twoSidedNetKind = await buildService().resolveLinePrice(
      em,
      [
        baseRow({
          id: 'two-sided-net',
          unitPriceNet: '16.26',
          unitPriceGross: '19.9998',
          taxRate: '23',
          priceKind: { id: 'pk-net', code: 'wholesale', isPromotion: false, displayMode: 'excluding-tax' } as never,
        }),
      ],
      baseContext(),
      scope,
    )
    expect(twoSidedNetKind.priceBasis).toBe('net')

    const zeroNetOnly = await buildService().resolveLinePrice(
      em,
      [baseRow({ id: 'zero-net', unitPriceNet: '0', unitPriceGross: null, taxRate: '5' })],
      baseContext(),
      scope,
    )
    expect(zeroNetOnly.priceBasis).toBe('net')

    const unpopulatedKind = await buildService().resolveLinePrice(
      em,
      [baseRow({ id: 'unpopulated', unitPriceNet: '10', unitPriceGross: '12', priceKind: 'pk-id' as never })],
      baseContext(),
      scope,
    )
    expect(unpopulatedKind.priceBasis).toBeNull()

    const noRow = await buildService().resolveLinePrice(em, [], baseContext(), scope)
    expect(noRow.priceBasis).toBeNull()
  })
})
