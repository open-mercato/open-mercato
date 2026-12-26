import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CatalogProductPrice } from '@open-mercato/core/modules/catalog/data/entities'
import { filterRowsForVariant, type PriceRow } from '@open-mercato/core/modules/catalog/lib/pricing'
import { DefaultCatalogPricingService } from '@open-mercato/core/modules/catalog/services/catalogPricingService'
import {
  DefaultCatalogBuyerPricingService,
  type BuyerPricingContext,
} from '@open-mercato/core/modules/catalog/services/catalogBuyerPricingService'
import { SalesTaxRate } from '@open-mercato/core/modules/sales/data/entities'
import { salesCatalogCommerceLookup } from '@open-mercato/core/modules/sales/services/salesCatalogCommerceLookup'
import { ecommerceStoreSettingsSchema } from '../../data/validators'
import { resolveStorefrontPrices } from '../storefrontPricing'
import type { BuyerContext, StoreContext } from '../types'

/**
 * Step 8.11 (3.4 Part A) guard test: proves `storefrontPricing.ts`'s own batched resolution and
 * `catalogBuyerPricingService.resolveLinePrice`'s per-line resolution agree on the SAME unit price
 * for the SAME `CatalogProductPrice` rows, even though `storefrontPricing.ts` deliberately does NOT
 * repoint onto the buyer-pricing service (see that file's header comment and
 * `.ai/runs/2026-10-14-ecommerce-release-4-write-side/NOTIFY.md`'s 2026-10-15T00:30:00Z entry for why).
 * If this test ever fails on a genuine amount mismatch (not a fixture/harness bug), the two pricing
 * paths have silently drifted and the exemption's "verified-equivalent" premise no longer holds.
 */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/catalog/lib/omnibusPresentedEntry', () => ({
  ...jest.requireActual('@open-mercato/core/modules/catalog/lib/omnibusPresentedEntry'),
  resolveOmnibusPresentedEntries: jest.fn(async () => new Map()),
}))

const mockedFind = findWithDecryption as jest.Mock

const TENANT_ID = 'tenant-1'
const ORGANIZATION_ID = 'org-1'
const CHANNEL_ID = 'channel-1'

type RowInput = {
  id: string
  productId: string
  variantId?: string | null
  isPromotion?: boolean
  net?: string | null
  gross?: string | null
  taxRate?: string | null
  minQuantity?: number
  customerGroupId?: string | null
}

function buildRow(input: RowInput): PriceRow {
  return {
    id: input.id,
    product: { id: input.productId },
    variant: input.variantId ? { id: input.variantId } : null,
    offer: null,
    priceKind: input.isPromotion
      ? { id: 'pk-promo', code: 'promotion', isPromotion: true }
      : { id: 'pk-regular', code: 'regular', isPromotion: false },
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    currencyCode: 'EUR',
    kind: input.isPromotion ? 'promotion' : 'regular',
    minQuantity: input.minQuantity ?? 1,
    maxQuantity: null,
    unitPriceNet: input.net === undefined ? null : input.net,
    unitPriceGross: input.gross === undefined ? null : input.gross,
    taxRate: input.taxRate ?? null,
    taxAmount: null,
    channelId: null,
    userId: null,
    userGroupId: null,
    customerId: null,
    customerGroupId: input.customerGroupId ?? null,
    metadata: null,
    startsAt: null,
    endsAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  } as unknown as PriceRow
}

function installPriceRows(rows: PriceRow[], taxRates: Array<Record<string, unknown>> = []) {
  mockedFind.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    // Mirrors a real Postgres fetch for a `product OR variant` clause: every variant's row also
    // carries the parent product id, so the DB returns every sibling variant's rows too. Returning
    // the full fixture regardless of `where` exercises each service's OWN in-memory narrowing
    // (`matchesContext`/`filterRowsForVariant`) rather than relying on the mock to narrow for it.
    if (entity === CatalogProductPrice) return rows
    if (entity === SalesTaxRate) {
      const tenantId = where.tenantId as string
      const organizationId = where.organizationId as string
      return taxRates.filter((rate) => rate.tenantId === tenantId && rate.organizationId === organizationId)
    }
    return []
  })
}

function makeBuyer(overrides: Partial<BuyerContext> = {}): BuyerContext {
  return {
    customerUserId: null,
    customerId: null,
    companyId: null,
    customerIds: [],
    customerGroupIds: [],
    isAuthenticated: false,
    taxMode: 'net',
    priceKindId: null,
    allowPurchaseOnAccount: false,
    approvalRequiredAbove: null,
    assortmentScope: null,
    assortmentScopeHash: 'none',
    priceScopeKey: 'key',
    customerOverlayId: null,
    ...overrides,
  }
}

function makeStoreContext(buyer: Partial<BuyerContext> = {}): StoreContext {
  return {
    store: {
      id: 'store-1',
      code: 'main',
      name: 'Main',
      slug: 'main',
      status: 'active',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      defaultCurrencyCode: 'EUR',
      settings: ecommerceStoreSettingsSchema.parse({}),
    },
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    channel: {
      channelBindingId: 'binding-1',
      salesChannelId: CHANNEL_ID,
      priceKindId: null,
      priceSortFallback: 'approximate',
    },
    buyer: makeBuyer(buyer),
    effectiveLocale: 'en',
    requestedLocale: null,
    currencyCode: 'EUR',
    digest: 'digest',
  }
}

function makeContainer(extraServices: Record<string, unknown> = {}) {
  const services: Record<string, unknown> = {
    em: {},
    catalogPricingService: new DefaultCatalogPricingService(null),
    catalogOmnibusService: undefined,
    ...extraServices,
  }
  return {
    resolve: (name: string) => {
      if (!(name in services)) throw new Error(`not registered: ${name}`)
      return services[name]
    },
  }
}

function buyerPricingService(): DefaultCatalogBuyerPricingService {
  return new DefaultCatalogBuyerPricingService(new DefaultCatalogPricingService(null), salesCatalogCommerceLookup)
}

function buyerContext(overrides: Partial<BuyerPricingContext> = {}): BuyerPricingContext {
  return {
    channelId: null,
    customerId: null,
    customerIds: [],
    customerGroupId: null,
    customerGroupIds: [],
    currencyCode: 'EUR',
    quantity: 1,
    date: new Date('2026-01-15T00:00:00Z'),
    ...overrides,
  }
}

const em = { getMetadata: () => ({ has: () => true }) } as unknown as EntityManager
const scope = { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID }

beforeEach(() => {
  mockedFind.mockReset()
})

describe('storefrontPricing vs catalogBuyerPricingService equivalence guard (3.4 Part A)', () => {
  it('(a) resolves a base/regular price row to the same net unit price on both paths', async () => {
    const rows = [buildRow({ id: 'row-regular', productId: 'product-1', net: '42.5000' })]
    installPriceRows(rows)

    const storefront = await resolveStorefrontPrices(makeContainer(), makeStoreContext(), [
      { productId: 'product-1', variantIds: [] },
    ])
    const buyerResult = await buyerPricingService().resolveLinePrice(em, rows, buyerContext(), scope)

    expect(storefront.get('product-1')?.price?.amount).toBe(42.5)
    expect(storefront.get('product-1')?.price?.amount).toBe(buyerResult.amountNet)
  })

  it('(b) resolves a sale-kind (promotional) row over a regular row identically on both paths', async () => {
    const rows = [
      buildRow({ id: 'row-regular', productId: 'product-1', net: '50.0000' }),
      buildRow({ id: 'row-promo', productId: 'product-1', net: '35.0000', isPromotion: true }),
    ]
    installPriceRows(rows)

    const storefront = await resolveStorefrontPrices(makeContainer(), makeStoreContext(), [
      { productId: 'product-1', variantIds: [] },
    ])
    const buyerResult = await buyerPricingService().resolveLinePrice(em, rows, buyerContext(), scope)

    expect(buyerResult.priceRow?.id).toBe('row-promo')
    expect(storefront.get('product-1')?.price?.amount).toBe(35)
    expect(storefront.get('product-1')?.price?.amount).toBe(buyerResult.amountNet)
  })

  it('(c) collapses quantity-tier rows into the same tier bands on both paths', async () => {
    const rows = [
      buildRow({ id: 'tier-1', productId: 'product-1', net: '10.0000', minQuantity: 1 }),
      buildRow({ id: 'tier-5', productId: 'product-1', net: '9.0000', minQuantity: 5 }),
      buildRow({ id: 'tier-10', productId: 'product-1', net: '8.0000', minQuantity: 10 }),
    ]
    installPriceRows(rows)

    const storefront = await resolveStorefrontPrices(
      makeContainer(),
      makeStoreContext(),
      [{ productId: 'product-1', variantIds: [] }],
      { detail: true },
    )
    const buyerResult = await buyerPricingService().resolveLinePrice(em, rows, buyerContext(), scope)

    const storefrontTiers = (storefront.get('product-1')?.priceTiers ?? []).map((tier) => ({
      minQuantity: tier.minQuantity,
      maxQuantity: tier.maxQuantity,
      amount: tier.amount,
    }))
    const buyerTiers = buyerResult.tiers.map((tier) => ({
      minQuantity: tier.minQuantity,
      maxQuantity: tier.maxQuantity,
      amount: tier.amountNet,
    }))
    expect(storefrontTiers).toEqual(buyerTiers)
    expect(storefrontTiers).toEqual([
      { minQuantity: 1, maxQuantity: 4, amount: 10 },
      { minQuantity: 5, maxQuantity: 9, amount: 9 },
      { minQuantity: 10, maxQuantity: null, amount: 8 },
    ])
  })

  it('(d) applies a customer-group-specific row only for a matching group, identically on both paths', async () => {
    const rows = [
      buildRow({ id: 'row-default', productId: 'product-1', net: '20.0000' }),
      buildRow({ id: 'row-group', productId: 'product-1', net: '15.0000', customerGroupId: 'group-a' }),
    ]
    installPriceRows(rows)

    const storefrontForGroup = await resolveStorefrontPrices(
      makeContainer(),
      makeStoreContext({ customerGroupIds: ['group-a'] }),
      [{ productId: 'product-1', variantIds: [] }],
    )
    const buyerForGroup = await buyerPricingService().resolveLinePrice(
      em,
      rows,
      buyerContext({ customerGroupIds: ['group-a'] }),
      scope,
    )
    expect(buyerForGroup.priceRow?.id).toBe('row-group')
    expect(storefrontForGroup.get('product-1')?.price?.amount).toBe(15)
    expect(storefrontForGroup.get('product-1')?.price?.amount).toBe(buyerForGroup.amountNet)

    const storefrontDefault = await resolveStorefrontPrices(makeContainer(), makeStoreContext(), [
      { productId: 'product-1', variantIds: [] },
    ])
    const buyerDefault = await buyerPricingService().resolveLinePrice(em, rows, buyerContext(), scope)
    expect(buyerDefault.priceRow?.id).toBe('row-default')
    expect(storefrontDefault.get('product-1')?.price?.amount).toBe(20)
    expect(storefrontDefault.get('product-1')?.price?.amount).toBe(buyerDefault.amountNet)
  })

  it('(e) F14: two variants of one product each resolve their OWN price, never a sibling\'s, on both paths', async () => {
    const rows = [
      buildRow({ id: 'row-variant-a', productId: 'product-1', variantId: 'variant-a', net: '11.0000' }),
      buildRow({ id: 'row-variant-b', productId: 'product-1', variantId: 'variant-b', net: '22.0000' }),
    ]
    installPriceRows(rows)

    const storefront = await resolveStorefrontPrices(makeContainer(), makeStoreContext(), [
      { productId: 'product-1', variantIds: ['variant-a', 'variant-b'] },
    ])
    const variantPrices = storefront.get('product-1')?.variantPrices
    const buyerForA = await buyerPricingService().resolveLinePrice(
      em,
      filterRowsForVariant(rows, 'variant-a'),
      buyerContext(),
      scope,
    )
    const buyerForB = await buyerPricingService().resolveLinePrice(
      em,
      filterRowsForVariant(rows, 'variant-b'),
      buyerContext(),
      scope,
    )

    expect(variantPrices?.get('variant-a')?.amount).toBe(11)
    expect(variantPrices?.get('variant-b')?.amount).toBe(22)
    expect(variantPrices?.get('variant-a')?.amount).toBe(buyerForA.amountNet)
    expect(variantPrices?.get('variant-b')?.amount).toBe(buyerForB.amountNet)
  })

  it('(e) a variant-level row overrides a product-level row for the matching variant only, on both paths', async () => {
    const rows = [
      buildRow({ id: 'row-product-level', productId: 'product-1', net: '30.0000' }),
      buildRow({ id: 'row-variant-a', productId: 'product-1', variantId: 'variant-a', net: '25.0000' }),
    ]
    installPriceRows(rows)

    const storefront = await resolveStorefrontPrices(makeContainer(), makeStoreContext(), [
      { productId: 'product-1', variantIds: ['variant-a', 'variant-b'] },
    ])
    const variantPrices = storefront.get('product-1')?.variantPrices
    const buyerForA = await buyerPricingService().resolveLinePrice(
      em,
      filterRowsForVariant(rows, 'variant-a'),
      buyerContext(),
      scope,
    )
    const buyerForB = await buyerPricingService().resolveLinePrice(
      em,
      filterRowsForVariant(rows, 'variant-b'),
      buyerContext(),
      scope,
    )

    expect(variantPrices?.get('variant-a')?.amount).toBe(25)
    expect(variantPrices?.get('variant-b')?.amount).toBe(30)
    expect(variantPrices?.get('variant-a')?.amount).toBe(buyerForA.amountNet)
    expect(variantPrices?.get('variant-b')?.amount).toBe(buyerForB.amountNet)
  })

  it('(f) derives the gross side of a net-only row from its own tax rate identically on both paths', async () => {
    const rows = [buildRow({ id: 'row-net-only', productId: 'product-1', net: '22.0900', taxRate: '5.5000' })]
    installPriceRows(rows)

    const storefront = await resolveStorefrontPrices(makeContainer(), makeStoreContext({ taxMode: 'gross' }), [
      { productId: 'product-1', variantIds: [] },
    ])
    const buyerResult = await buyerPricingService().resolveLinePrice(em, rows, buyerContext(), scope)

    expect(buyerResult.amountGross).toBe(23.305)
    expect(storefront.get('product-1')?.price?.amount).toBe(buyerResult.amountGross)
  })

  it('(g) derives the gross side from the fallback sales tax rate identically on both paths', async () => {
    const rows = [buildRow({ id: 'row-net-only', productId: 'product-1', net: '1.0300' })]
    installPriceRows(rows, [
      {
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        code: 'reduced',
        rate: '5.5000',
        channelId: null,
        customerGroupId: null,
        isDefault: true,
        priority: 0,
        startsAt: null,
        endsAt: null,
      },
    ])

    const storefront = await resolveStorefrontPrices(makeContainer(), makeStoreContext({ taxMode: 'gross' }), [
      { productId: 'product-1', variantIds: [] },
    ])
    const buyerResult = await buyerPricingService().resolveLinePrice(em, rows, buyerContext(), scope)

    expect(buyerResult.amountGross).toBe(1.0867)
    expect(storefront.get('product-1')?.price?.amount).toBe(buyerResult.amountGross)
  })

  it('(h) derives the net side of a gross-only row identically on both paths', async () => {
    const rows = [buildRow({ id: 'row-gross-only', productId: 'product-1', gross: '23.3050', taxRate: '5.5000' })]
    installPriceRows(rows)

    const storefront = await resolveStorefrontPrices(makeContainer(), makeStoreContext(), [
      { productId: 'product-1', variantIds: [] },
    ])
    const buyerResult = await buyerPricingService().resolveLinePrice(em, rows, buyerContext(), scope)

    expect(buyerResult.amountNet).toBe(22.09)
    expect(storefront.get('product-1')?.price?.amount).toBe(buyerResult.amountNet)
  })
})

describe('buyer price derivation characterization on both production paths (#11103)', () => {
  type Mode = 'net' | 'gross'

  async function priceBothPaths(
    rows: PriceRow[],
    mode: Mode,
    options: {
      taxRates?: Array<Record<string, unknown>>
      buyer?: Partial<BuyerPricingContext>
      groups?: string[]
      services?: Record<string, unknown>
    } = {},
  ) {
    installPriceRows(rows, options.taxRates ?? [])
    const groups = options.groups ?? []
    const storefront = await resolveStorefrontPrices(
      makeContainer(options.services),
      makeStoreContext({ taxMode: mode, customerGroupIds: groups }),
      [{ productId: 'product-1', variantIds: [] }],
    )
    const line = await buyerPricingService().resolveLinePrice(
      em,
      rows,
      buyerContext({ channelId: CHANNEL_ID, customerGroupIds: groups, ...options.buyer }),
      scope,
    )
    return { storefront: storefront.get('product-1')?.price ?? null, line }
  }

  function taxRate(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      code: 'standard',
      rate: '23',
      channelId: null,
      customerGroupId: null,
      isDefault: false,
      priority: 0,
      startsAt: null,
      endsAt: null,
      ...overrides,
    }
  }

  it('derives gross from net identically', async () => {
    const rows = [buildRow({ id: 'net-only', productId: 'product-1', net: '100.00', taxRate: '23' })]
    const { storefront, line } = await priceBothPaths(rows, 'gross')
    expect(line.amountGrossExact).toBe('123')
    expect(line.amountNetExact).toBe('100')
    expect(line.taxRatePercent).toBe(23)
    expect(storefront?.amount).toBe(123)
  })

  it('derives net from gross identically', async () => {
    const rows = [buildRow({ id: 'gross-only', productId: 'product-1', gross: '10.50', taxRate: '5' })]
    const { storefront, line } = await priceBothPaths(rows, 'net')
    expect(line.amountNetExact).toBe('10')
    expect(line.amountGrossExact).toBe('10.5')
    expect(storefront?.amount).toBe(10)
  })

  it('rounds the 1.031 at 5% midpoint half up to 1.0826 on both paths', async () => {
    const rows = [buildRow({ id: 'midpoint', productId: 'product-1', net: '1.031', taxRate: '5' })]
    const { storefront, line } = await priceBothPaths(rows, 'gross')
    expect(line.amountGrossExact).toBe('1.0826')
    expect(storefront?.amount).toBe(1.0826)
  })

  it('keeps an already-supplied side instead of deriving it', async () => {
    const rows = [buildRow({ id: 'both', productId: 'product-1', net: '100', gross: '125', taxRate: '23' })]
    const { storefront, line } = await priceBothPaths(rows, 'gross')
    expect(line.amountGrossExact).toBe('125')
    expect(line.amountNetExact).toBe('100')
    expect(line.taxRatePercent).toBe(23)
    expect(storefront?.amount).toBe(125)
  })

  it('derives from an explicit zero amount and an explicit zero rate', async () => {
    const zeroAmount = await priceBothPaths(
      [buildRow({ id: 'zero-net', productId: 'product-1', net: '0', taxRate: '23' })],
      'gross',
    )
    expect(zeroAmount.line.amountGrossExact).toBe('0')
    expect(zeroAmount.storefront?.amount).toBe(0)

    const zeroRate = await priceBothPaths(
      [buildRow({ id: 'zero-rate', productId: 'product-1', net: '10.25', taxRate: '0' })],
      'gross',
    )
    expect(zeroRate.line.amountGrossExact).toBe('10.25')
    expect(zeroRate.line.taxRatePercent).toBe(0)
    expect(zeroRate.storefront?.amount).toBe(10.25)
  })

  it('leaves the missing side unresolved when no rate applies', async () => {
    const rows = [buildRow({ id: 'no-rate', productId: 'product-1', net: '10' })]
    const { storefront, line } = await priceBothPaths(rows, 'gross')
    expect(line.amountNetExact).toBe('10')
    expect(line.amountGrossExact).toBeNull()
    expect(line.taxRatePercent).toBeNull()
    expect(storefront).toBeNull()
  })

  it('rounds a derived side to the configured currency precision above four places on both paths', async () => {
    const rows = [buildRow({ id: 'fine', productId: 'product-1', net: '1.0000001', taxRate: '10' })]
    const sameDefault = await priceBothPaths(rows, 'gross')
    expect(sameDefault.line.amountGrossExact).toBe('1.1')
    expect(sameDefault.storefront?.amount).toBe(1.1)

    const getDecimalPlaces = jest.fn(async () => 8)
    const configured = await priceBothPaths(rows, 'gross', {
      buyer: { currencyDecimalPlaces: 8 },
      services: { currencyPrecisionService: { getDecimalPlaces } },
    })
    expect(configured.line.amountGrossExact).toBe('1.10000011')
    expect(configured.storefront?.amount).toBe(1.10000011)
    expect(getDecimalPlaces).toHaveBeenCalledTimes(1)
    expect(getDecimalPlaces).toHaveBeenCalledWith({
      code: 'EUR',
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    })
  })

  it('selects the same fallback rate for grouped, channel-specific, default and priority candidates', async () => {
    const rows = [buildRow({ id: 'fallback', productId: 'product-1', net: '100' })]
    const taxRates = [
      taxRate({ code: 'ungrouped', rate: '23', isDefault: true }),
      taxRate({ code: 'channel', rate: '20', channelId: CHANNEL_ID }),
      taxRate({ code: 'group-b', rate: '8', customerGroupId: 'group-b', priority: 1 }),
      taxRate({ code: 'group-b-low', rate: '7', customerGroupId: 'group-b' }),
      taxRate({ code: 'group-c', rate: '5', customerGroupId: 'group-c' }),
    ]
    const grouped = await priceBothPaths(rows, 'gross', { taxRates, groups: ['group-a', 'group-b', 'group-c'] })
    expect(grouped.line.taxRatePercent).toBe(8)
    expect(grouped.line.amountGrossExact).toBe('108')
    expect(grouped.storefront?.amount).toBe(108)

    const ungrouped = await priceBothPaths(rows, 'gross', { taxRates })
    expect(ungrouped.line.taxRatePercent).toBe(20)
    expect(ungrouped.storefront?.amount).toBe(120)
  })

  it('refuses non-positive tax factors and out-of-range results consistently on both paths (#11352, #11353)', async () => {
    const nonPositive = await priceBothPaths(
      [buildRow({ id: 'minus-150', productId: 'product-1', net: '10', taxRate: '-150' })],
      'gross',
    )
    expect(nonPositive.storefront).toBeNull()
    expect(nonPositive.line.priceRow).toBeNull()
    expect(nonPositive.line.amountNetExact).toBeNull()
    expect(nonPositive.line.amountGrossExact).toBeNull()
    expect(nonPositive.line.taxRatePercent).toBeNull()

    const zeroFactor = await priceBothPaths(
      [buildRow({ id: 'minus-100', productId: 'product-1', gross: '10', taxRate: '-100' })],
      'net',
    )
    expect(zeroFactor.storefront).toBeNull()
    expect(zeroFactor.line.priceRow).toBeNull()
    expect(zeroFactor.line.amountNetExact).toBeNull()
    expect(zeroFactor.line.amountGrossExact).toBeNull()
    expect(zeroFactor.line.taxRatePercent).toBeNull()

    const overflow = await priceBothPaths(
      [buildRow({ id: 'overflow', productId: 'product-1', net: '9'.repeat(300), taxRate: '23' })],
      'gross',
    )
    expect(overflow.storefront).toBeNull()
    expect(overflow.line.priceRow).toBeNull()
    expect(overflow.line.amountNetExact).toBeNull()
    expect(overflow.line.amountGrossExact).toBeNull()
    expect(overflow.line.taxRatePercent).toBeNull()
  })
})
