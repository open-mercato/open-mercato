import { CatalogProduct, CatalogProductPrice } from '../../data/entities'
import { buildOfferFilters, decorateOffersWithDetails, normalizeSearch } from '../offers/route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('catalog offers route helpers', () => {
  it('normalizes search input consistently', () => {
    expect(normalizeSearch('  Summer  ')).toBe('Summer')
    expect(normalizeSearch('')).toBeNull()
    expect(normalizeSearch(undefined)).toBeNull()
  })

  it('builds offer filters for combinations of query params', () => {
    const filters = buildOfferFilters({
      productId: 'prod-1',
      channelIds: '11111111-1111-4111-8111-111111111111,not-a-uuid',
      search: ' flash % ',
      isActive: 'true',
    } as any)

    expect(filters.product_id).toEqual({ $eq: 'prod-1' })
    expect(filters.channel_id).toEqual({ $in: ['11111111-1111-4111-8111-111111111111'] })
    expect(filters.$or).toEqual([
      { title: { $ilike: '%flash \\%%' } },
      { description: { $ilike: '%flash \\%%' } },
    ])
    expect(filters.is_active).toBe(true)
  })

  it('decorates offer items with product, prices and fallback channel price', async () => {
    const items: any[] = [
      { id: 'offer-1', productId: 'prod-1' },
      { id: 'offer-2', productId: 'prod-2' },
    ]
    const productRows = [
      { id: 'prod-1', title: 'Sneakers', defaultMediaId: 'media-1', defaultMediaUrl: 'cdn/setup/1.jpg', sku: 'SKU-1' },
      { id: 'prod-2', title: 'Hat', sku: null },
    ]
    const offerPriceRows = [
      {
        id: 'price-1',
        offer: 'offer-1',
        currencyCode: 'USD',
        unitPriceNet: 100,
        unitPriceGross: 120,
        priceKind: { id: 'kind-1', code: 'retail', title: 'Retail', displayMode: 'including-tax' },
        minQuantity: 1,
        maxQuantity: 5,
      },
      {
        id: 'price-2',
        offer: { id: 'offer-1' },
        currencyCode: 'USD',
        unitPriceNet: 95,
        unitPriceGross: 114,
        priceKind: { id: 'kind-3', code: 'promo', title: 'Promo', displayMode: 'excluding-tax' },
      },
      {
        id: 'price-3',
        offer: { id: 'offer-2' },
        currencyCode: 'USD',
        unitPriceNet: 80,
        unitPriceGross: 96,
        priceKind: { id: 'kind-2', code: 'wholesale', title: 'Wholesale', displayMode: 'excluding-tax' },
      },
    ]
    const fallbackPriceRows = [
      {
        id: 'fallback-1',
        product: { id: 'prod-1' },
        offer: null,
        channelId: 'channel-1',
        currencyCode: 'USD',
        unitPriceNet: 90,
        unitPriceGross: 108,
        priceKind: { displayMode: 'excluding-tax' },
      },
      {
        id: 'fallback-2',
        product: { id: 'prod-1' },
        offer: null,
        channelId: null,
        currencyCode: 'USD',
        unitPriceNet: 95,
        unitPriceGross: 114,
        priceKind: { displayMode: 'including-tax' },
      },
    ]
    const em = {
      find: jest.fn(async (entity, where) => {
        if (entity === CatalogProduct) {
          return productRows
        }
        if (entity === CatalogProductPrice) {
          if (where && 'offer' in where && where.offer !== null) {
            return offerPriceRows
          }
          const hasFallbackTargets = Boolean((where as any)?.$or || (where as any)?.$and)
          if (hasFallbackTargets) {
            return fallbackPriceRows
          }
        }
        return []
      }),
    }
    const loadOrganizationAcls = jest.fn(async () => new Map([
      ['org-1', { features: ['catalog.pricing.view'], isSuperAdmin: false }],
    ]))
    const ctx = {
      query: { channelId: 'channel-1' },
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationIds: null,
      container: {
        resolve: jest.fn((key: string) => (key === 'rbacService' ? { loadOrganizationAcls } : em)),
      },
    } as any

    await decorateOffersWithDetails(items, ctx)

    expect(items[0].product).toEqual({
      id: 'prod-1',
      title: 'Sneakers',
      defaultMediaId: 'media-1',
      defaultMediaUrl: 'cdn/setup/1.jpg',
      sku: 'SKU-1',
    })
    expect(items[0].prices).toHaveLength(2)
    expect(items[0].prices[0]).toEqual(
      expect.objectContaining({
        priceKindCode: 'retail',
        currencyCode: 'USD',
        unitPriceNet: 100,
        displayMode: 'including-tax',
      }),
    )
    expect(items[0].prices[1]).toEqual(
      expect.objectContaining({
        priceKindCode: 'promo',
        unitPriceNet: 95,
        displayMode: 'excluding-tax',
      }),
    )
    expect(items[0].productDefaultPrices).toEqual([
      expect.objectContaining({
        currencyCode: 'USD',
        unitPriceNet: 95,
        unitPriceGross: 114,
        displayMode: 'including-tax',
      }),
    ])
    expect(items[0].productChannelPrice).toEqual(expect.objectContaining({
      currencyCode: 'USD',
      unitPriceNet: 95,
      unitPriceGross: 114,
      displayMode: 'including-tax',
    }))
    expect(items[1].prices).toHaveLength(1)
    expect(items[1].productDefaultPrices).toEqual([])
    expect(items[1].productChannelPrice).toBeNull()
    expect(em.find).toHaveBeenCalledWith(
      CatalogProduct,
      expect.objectContaining({ id: { $in: ['prod-1', 'prod-2'] }, tenantId: 'tenant-1', organizationId: 'org-1' }),
      expect.any(Object),
    )
    expect(em.find).toHaveBeenCalledWith(
      CatalogProductPrice,
      expect.objectContaining({ offer: { $in: ['offer-1', 'offer-2'] }, tenantId: 'tenant-1', organizationId: 'org-1' }),
      expect.objectContaining({ populate: ['priceKind'] }),
    )
  })

  it('scopes every catalog read by tenant and organization', async () => {
    const items: any[] = [{ id: 'offer-1', productId: 'prod-1', channelId: 'channel-1', organizationId: 'org-a' }]
    const em = { find: jest.fn(async () => []) }
    const loadOrganizationAcls = jest.fn(async () => new Map([
      ['org-a', { features: ['catalog.pricing.view'], isSuperAdmin: false }],
      ['org-b', { features: ['catalog.products.view'], isSuperAdmin: false }],
    ]))
    const ctx = {
      query: { channelId: 'channel-1' },
      auth: { sub: 'user-1', tenantId: 'tenant-9', orgId: 'org-fallback' },
      selectedOrganizationId: null,
      organizationIds: ['org-a', 'org-b'],
      container: { resolve: jest.fn((key: string) => (key === 'rbacService' ? { loadOrganizationAcls } : em)) },
    } as any

    await decorateOffersWithDetails(items, ctx)

    expect(em.find).toHaveBeenCalled()
    for (const [entity, whereArg] of em.find.mock.calls) {
      const where = whereArg as Record<string, unknown>
      expect(where.tenantId).toBe('tenant-9')
      if (entity === CatalogProduct) {
        expect(where.organizationId).toEqual({ $in: ['org-a', 'org-b'] })
      } else {
        expect(where.organizationId).toEqual({ $in: ['org-a'] })
      }
    }
  })

  it('scopes offer pricing to pricing-allowed organizations in unrestricted all-organizations mode', async () => {
    const items: any[] = [
      { id: 'offer-hidden', productId: 'prod-hidden', channelId: 'channel-1', organizationId: 'org-hidden' },
      { id: 'offer-visible', productId: 'prod-visible', channelId: 'channel-1', organizationId: 'org-visible' },
    ]
    const visibleFallbackPrice = {
      id: 'price-visible',
      product: { id: 'prod-visible' },
      offer: null,
      channelId: null,
      currencyCode: 'EUR',
      unitPriceNet: '123.45',
      unitPriceGross: '123.45',
      priceKind: { id: 'kind-1', code: 'retail', displayMode: 'excluding-tax' },
    }
    const em = {
      find: jest.fn(async (entity, where) => {
        if (entity === CatalogProduct) {
          return [
            { id: 'prod-hidden', title: 'Hidden', sku: 'H-1' },
            { id: 'prod-visible', title: 'Visible', sku: 'V-1' },
          ]
        }
        if (entity === CatalogProductPrice && ((where as any)?.$or || (where as any)?.$and)) {
          return [visibleFallbackPrice]
        }
        return []
      }),
    }
    const loadOrganizationAcls = jest.fn(async () => new Map([
      ['org-hidden', { features: ['sales.channels.manage'], isSuperAdmin: false }],
      ['org-visible', { features: ['sales.channels.manage', 'catalog.pricing.view'], isSuperAdmin: false }],
    ]))
    const ctx = {
      query: {},
      auth: { sub: 'user-1', tenantId: 'tenant-9', orgId: 'org-hidden' },
      selectedOrganizationId: null,
      organizationIds: null,
      container: { resolve: jest.fn((key: string) => (key === 'rbacService' ? { loadOrganizationAcls } : em)) },
    } as any

    await decorateOffersWithDetails(items, ctx)

    expect(items[0].prices).toEqual([])
    expect(items[0].productDefaultPrices).toEqual([])
    expect(items[0].productChannelPrice).toBeNull()
    expect(items[1].productDefaultPrices).toEqual([
      expect.objectContaining({ unitPriceNet: '123.45', currencyCode: 'EUR' }),
    ])
    const productCall = em.find.mock.calls.find(([entity]) => entity === CatalogProduct)
    expect(productCall?.[1]).toEqual({ id: { $in: ['prod-hidden', 'prod-visible'] }, tenantId: 'tenant-9' })
    const priceCalls = em.find.mock.calls.filter(([entity]) => entity === CatalogProductPrice)
    expect(priceCalls.length).toBeGreaterThan(0)
    for (const [, whereArg] of priceCalls) {
      expect((whereArg as Record<string, unknown>).organizationId).toEqual({ $in: ['org-visible'] })
    }
  })

  it('fails closed without querying DB on explicit deny-all organizationIds=[]', async () => {
    const items: any[] = [{ id: 'offer-1', productId: 'prod-1', organizationId: 'org-1' }]
    const em = { find: jest.fn(async () => []) }
    const loadOrganizationAcls = jest.fn(async () => new Map([
      ['org-1', { features: ['catalog.pricing.view'], isSuperAdmin: false }],
    ]))
    const ctx = {
      query: {},
      auth: { sub: 'user-1', tenantId: 'tenant-9', orgId: 'org-1' },
      selectedOrganizationId: null,
      organizationIds: [],
      container: { resolve: jest.fn((key: string) => (key === 'rbacService' ? { loadOrganizationAcls } : em)) },
    } as any

    await decorateOffersWithDetails(items, ctx)

    expect(em.find).not.toHaveBeenCalled()
    expect(loadOrganizationAcls).not.toHaveBeenCalled()
    expect(items[0]).toMatchObject({
      product: null,
      prices: [],
      productChannelPrice: null,
      productDefaultPrices: [],
    })
  })

  it('omits offer prices when caller lacks catalog.pricing.view', async () => {
    const items: any[] = [{ id: 'offer-1', productId: 'prod-1', channelId: 'channel-1', organizationId: 'org-1' }]
    const em = {
      find: jest.fn(async (entity) => {
        if (entity === CatalogProduct) return [{ id: 'prod-1', title: 'Sneakers', sku: 'SKU-1' }]
        return []
      }),
    }
    const loadOrganizationAcls = jest.fn(async () => new Map([
      ['org-1', { features: ['sales.channels.manage'], isSuperAdmin: false }],
    ]))
    const ctx = {
      query: { channelId: 'channel-1' },
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationIds: null,
      container: { resolve: jest.fn((key: string) => (key === 'rbacService' ? { loadOrganizationAcls } : em)) },
    } as any

    await decorateOffersWithDetails(items, ctx)

    expect(items[0].product).toEqual(expect.objectContaining({ id: 'prod-1', title: 'Sneakers' }))
    expect(items[0].prices).toEqual([])
    expect(items[0].productChannelPrice).toBeNull()
    expect(items[0].productDefaultPrices).toEqual([])
    expect(em.find.mock.calls.some(([entity]) => entity === CatalogProductPrice)).toBe(false)
  })

  it('hard-fails when tenant scope is missing instead of issuing unscoped reads', async () => {
    const items: any[] = [{ id: 'offer-1', productId: 'prod-1' }]
    const em = { find: jest.fn(async () => []) }
    const ctx = {
      query: {},
      auth: { orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationIds: null,
      container: { resolve: jest.fn().mockReturnValue(em) },
    } as any

    await expect(decorateOffersWithDetails(items, ctx)).rejects.toMatchObject({ status: 403 })
    expect(em.find).not.toHaveBeenCalled()
  })
})
