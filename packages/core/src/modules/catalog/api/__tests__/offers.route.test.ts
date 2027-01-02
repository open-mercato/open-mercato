import { CatalogOffer, CatalogProduct, CatalogProductPrice, CatalogProductVariant } from '../../data/entities'
import {
  buildOfferFilters,
  decorateOffersWithDetails,
  ensureOfferUpdateTargetInScope,
  normalizeSearch,
} from '../offers/route'
import { offerUpdateSchema } from '../../data/validators'
import { parseScopedCommandInput } from '../utils'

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
          if (where && 'offer' in where && where.offer === null && 'product' in where) {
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

  describe('split fallback price lookups (issue #13707)', () => {
    const loadOrganizationAcls = jest.fn(async () => new Map([
      ['org-1', { features: ['catalog.pricing.view'], isSuperAdmin: false }],
    ]))
    const createCtx = (em: { find: jest.Mock }) => ({
      query: {},
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
      selectedOrganizationId: 'org-1',
      organizationIds: null,
      container: {
        resolve: jest.fn((key: string) => (key === 'rbacService' ? { loadOrganizationAcls } : em)),
      },
    }) as any

    it('queries only product fallback prices when there are no default variants', async () => {
      const items: any[] = [{ id: 'offer-1', productId: 'prod-1', channelId: 'channel-1' }]
      const productFallback = {
        id: 'fb-prod-1',
        product: { id: 'prod-1' },
        variant: null,
        offer: null,
        channelId: 'channel-1',
        currencyCode: 'USD',
        unitPriceNet: 50,
        unitPriceGross: 60,
        priceKind: { id: 'kind-1', code: 'regular', title: 'Regular', displayMode: 'excluding-tax' },
      }
      const em = {
        find: jest.fn(async (entity, where) => {
          if (entity === CatalogProductPrice && where?.offer === null && where?.product) {
            return [productFallback]
          }
          return []
        }),
      }

      await decorateOffersWithDetails(items, createCtx(em))

      const fallbackCalls = em.find.mock.calls.filter(
        ([entity, where]) => entity === CatalogProductPrice && (where as Record<string, unknown>)?.offer === null,
      )
      expect(fallbackCalls).toHaveLength(1)
      expect(fallbackCalls[0][1]).toEqual({
        offer: null,
        product: { $in: ['prod-1'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        $or: [{ channelId: { $in: ['channel-1'] } }, { channelId: null }],
      })
      expect(fallbackCalls[0][1]).not.toHaveProperty('$and')
      expect(items[0].productDefaultPrices).toHaveLength(1)
      expect(items[0].productChannelPrice).toEqual(expect.objectContaining({ unitPriceNet: 50 }))
    })

    it('splits product and variant fallback queries, preserves filters, and resolves variant-only rows', async () => {
      const items: any[] = [{ id: 'offer-1', productId: 'prod-1', channelId: 'channel-1' }]
      const variantOnlyFallback = {
        id: 'fb-var-1',
        product: null,
        variant: { id: 'var-1' },
        offer: null,
        channelId: 'channel-1',
        currencyCode: 'USD',
        unitPriceNet: 40,
        unitPriceGross: 48,
        priceKind: { id: 'kind-1', code: 'regular', title: 'Regular', displayMode: 'excluding-tax' },
      }
      const em = {
        find: jest.fn(async (entity, where) => {
          if (entity === CatalogProductVariant) {
            return [{ id: 'var-1', product: { id: 'prod-1' } }]
          }
          if (entity === CatalogProductPrice && where?.offer === null && where?.variant) {
            return [variantOnlyFallback]
          }
          return []
        }),
      }

      await decorateOffersWithDetails(items, createCtx(em))

      const fallbackCalls = em.find.mock.calls.filter(
        ([entity, where]) => entity === CatalogProductPrice && (where as Record<string, unknown>)?.offer === null,
      )
      expect(fallbackCalls).toHaveLength(2)
      expect(fallbackCalls[0][1]).toEqual({
        offer: null,
        product: { $in: ['prod-1'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        $or: [{ channelId: { $in: ['channel-1'] } }, { channelId: null }],
      })
      expect(fallbackCalls[1][1]).toEqual({
        offer: null,
        variant: { $in: ['var-1'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        $and: [
          { $or: [{ channelId: { $in: ['channel-1'] } }, { channelId: null }] },
          { $or: [{ product: null }, { product: { $nin: ['prod-1'] } }] },
        ],
      })
      expect(items[0].productDefaultPrices).toEqual([
        expect.objectContaining({ unitPriceNet: 40, unitPriceGross: 48 }),
      ])
      expect(items[0].productChannelPrice).toEqual(expect.objectContaining({ unitPriceNet: 40 }))
    })

    it('deduplicates overlapping fallback rows returned by both product and variant queries', async () => {
      const items: any[] = [{ id: 'offer-1', productId: 'prod-1' }]
      const productOnlyFallback = {
        id: 'fb-prod-only',
        product: { id: 'prod-1' },
        variant: null,
        offer: null,
        channelId: null,
        currencyCode: 'USD',
        unitPriceNet: 70,
        unitPriceGross: 84,
        priceKind: { id: 'kind-1', code: 'retail', title: 'Retail', displayMode: 'excluding-tax' },
      }
      const overlappingVariantFallback = {
        id: 'fb-both',
        product: { id: 'prod-1' },
        variant: { id: 'var-1' },
        offer: null,
        channelId: null,
        currencyCode: 'USD',
        unitPriceNet: 55,
        unitPriceGross: 66,
        priceKind: { id: 'kind-1', code: 'retail', title: 'Retail', displayMode: 'excluding-tax' },
      }
      const secondVariantFallback = {
        id: 'fb-var-only',
        product: null,
        variant: { id: 'var-1' },
        offer: null,
        channelId: null,
        currencyCode: 'USD',
        unitPriceNet: 45,
        unitPriceGross: 54,
        priceKind: { id: 'kind-2', code: 'promo', title: 'Promo', displayMode: 'excluding-tax' },
      }
      const em = {
        find: jest.fn(async (entity, where) => {
          if (entity === CatalogProductVariant) {
            return [{ id: 'var-1', product: { id: 'prod-1' } }]
          }
          if (entity === CatalogProductPrice && where?.offer === null) {
            if (where.product) return [productOnlyFallback, overlappingVariantFallback]
            if (where.variant) return [overlappingVariantFallback, secondVariantFallback]
          }
          return []
        }),
      }

      await decorateOffersWithDetails(items, createCtx(em))

      const fallbackCalls = em.find.mock.calls.filter(
        ([entity, where]) => entity === CatalogProductPrice && (where as Record<string, unknown>)?.offer === null,
      )
      expect(fallbackCalls).toHaveLength(2)
      expect(fallbackCalls[0][1]).toEqual({
        offer: null,
        product: { $in: ['prod-1'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        channelId: null,
      })
      expect(fallbackCalls[1][1]).toEqual({
        offer: null,
        variant: { $in: ['var-1'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        channelId: null,
        $or: [{ product: null }, { product: { $nin: ['prod-1'] } }],
      })
      // Variant-level rows (priority 3) supersede product-level (priority 1), and overlapping row appears once.
      expect(items[0].productDefaultPrices).toEqual([
        expect.objectContaining({ priceKindCode: 'retail', unitPriceNet: 55 }),
        expect.objectContaining({ priceKindCode: 'promo', unitPriceNet: 45 }),
      ])
      expect(items[0].productChannelPrice).toEqual(
        expect.objectContaining({ priceKindCode: 'retail', unitPriceNet: 55 }),
      )
    })

    it('deduplicates repeated productIds across offers before querying fallback prices', async () => {
      const items: any[] = [
        { id: 'offer-1', productId: 'prod-1', channelId: 'channel-1' },
        { id: 'offer-2', productId: 'prod-1', channelId: 'channel-2' },
      ]
      const em = {
        find: jest.fn(async (entity) => {
          if (entity === CatalogProductVariant) {
            return [{ id: 'var-1', product: { id: 'prod-1' } }]
          }
          return []
        }),
      }

      await decorateOffersWithDetails(items, createCtx(em))

      const fallbackCalls = em.find.mock.calls.filter(
        ([entity, where]) => entity === CatalogProductPrice && (where as Record<string, unknown>)?.offer === null,
      )
      expect(fallbackCalls).toHaveLength(2)
      expect(fallbackCalls[0][1]).toEqual({
        offer: null,
        product: { $in: ['prod-1'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        $or: [{ channelId: { $in: ['channel-1', 'channel-2'] } }, { channelId: null }],
      })
      expect(fallbackCalls[1][1]).toEqual({
        offer: null,
        variant: { $in: ['var-1'] },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        $and: [
          { $or: [{ channelId: { $in: ['channel-1', 'channel-2'] } }, { channelId: null }] },
          { $or: [{ product: null }, { product: { $nin: ['prod-1'] } }] },
        ],
      })
    })

    it('skips fallback queries when items have no productIds', async () => {
      const items: any[] = [{ id: 'offer-1' }]
      const em = { find: jest.fn(async () => []) }

      await decorateOffersWithDetails(items, createCtx(em))

      const fallbackCalls = em.find.mock.calls.filter(
        ([entity, where]) => entity === CatalogProductPrice && (where as Record<string, unknown>)?.offer === null,
      )
      expect(fallbackCalls).toHaveLength(0)
    })
  })

  describe('all-organizations offer update scoping (#14718)', () => {
    const OFFER_ID = '11111111-1111-4111-8111-111111111111'
    const MEDIA_ID = '22222222-2222-4222-8222-222222222222'
    const TENANT_ID = '33333333-3333-4333-8333-333333333333'
    const ORG_A = '44444444-4444-4444-8444-444444444444'
    const ORG_B = '55555555-5555-4555-8555-555555555555'
    const ORG_OUTSIDE = '66666666-6666-4666-8666-666666666666'
    const translate = (_key: string, fallback?: string) => fallback ?? _key

    it('parses offer updates without organizationId under All organizations', () => {
      const ctx = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: null, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: null, filterIds: null },
      } as any

      const parsed = parseScopedCommandInput(
        offerUpdateSchema,
        { id: OFFER_ID, defaultMediaId: MEDIA_ID },
        ctx,
        translate,
        { requireOrganization: false },
      )

      expect(parsed).toEqual({ id: OFFER_ID, defaultMediaId: MEDIA_ID })
    })

    it('accepts an authorized payload organizationId and rejects an unauthorized one under All organizations', () => {
      const ctx = {
        auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: null, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [ORG_A, ORG_B], filterIds: [ORG_A, ORG_B] },
      } as any

      const allowed = parseScopedCommandInput(
        offerUpdateSchema,
        { id: OFFER_ID, organizationId: ORG_B, title: 'Updated' },
        ctx,
        translate,
        { requireOrganization: false },
      )
      expect(allowed).toEqual({ id: OFFER_ID, title: 'Updated' })

      expect(() =>
        parseScopedCommandInput(
          offerUpdateSchema,
          { id: OFFER_ID, organizationId: ORG_OUTSIDE, title: 'Forbidden' },
          ctx,
          translate,
          { requireOrganization: false },
        ),
      ).toThrow(expect.objectContaining({ status: 403 }))
    })

    it('skips lookup for single-org context, superadmins, and unrestricted tenant admins', async () => {
      const em = { findOne: jest.fn() }
      const container = { resolve: jest.fn(() => em) }

      await ensureOfferUpdateTargetInScope(
        OFFER_ID,
        { auth: { tenantId: TENANT_ID, orgId: ORG_A }, selectedOrganizationId: ORG_A, container } as any,
        translate,
      )
      await ensureOfferUpdateTargetInScope(
        OFFER_ID,
        { auth: { tenantId: TENANT_ID, orgId: null, isSuperAdmin: true }, selectedOrganizationId: null, container } as any,
        translate,
      )
      await ensureOfferUpdateTargetInScope(
        OFFER_ID,
        {
          auth: { tenantId: TENANT_ID, orgId: null, isSuperAdmin: false },
          selectedOrganizationId: null,
          organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: null, filterIds: null },
          container,
        } as any,
        translate,
      )

      expect(em.findOne).not.toHaveBeenCalled()
    })

    it('rejects non-superadmin requests without current org and without organizationScope', async () => {
      const em = { findOne: jest.fn() }
      const ctx = {
        auth: { tenantId: TENANT_ID, orgId: null, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: null,
        container: { resolve: jest.fn(() => em) },
      } as any

      await expect(ensureOfferUpdateTargetInScope(OFFER_ID, ctx, translate)).rejects.toMatchObject({
        status: 400,
      })
      expect(em.findOne).not.toHaveBeenCalled()
    })

    it('allows a restricted multi-org actor to update an offer in an allowed org and returns 404 for a foreign org without lock header', async () => {
      const em = {
        findOne: jest.fn()
          .mockResolvedValueOnce({ id: OFFER_ID, organizationId: ORG_B })
          .mockResolvedValueOnce({ id: OFFER_ID, organizationId: ORG_OUTSIDE })
          .mockResolvedValueOnce(null),
      }
      const ctx = {
        auth: { tenantId: TENANT_ID, orgId: null, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [ORG_A, ORG_B], filterIds: [ORG_A, ORG_B] },
        container: { resolve: jest.fn(() => em) },
      } as any

      await expect(ensureOfferUpdateTargetInScope(OFFER_ID, ctx, translate)).resolves.toBeUndefined()
      await expect(ensureOfferUpdateTargetInScope(OFFER_ID, ctx, translate)).rejects.toMatchObject({
        status: 404,
      })
      // Missing rows fall through so the command can run concurrent-delete conflict handling.
      await expect(ensureOfferUpdateTargetInScope(OFFER_ID, ctx, translate)).resolves.toBeUndefined()
      expect(em.findOne).toHaveBeenCalledWith(
        CatalogOffer,
        { id: OFFER_ID, tenantId: TENANT_ID, deletedAt: null },
        { fields: ['id', 'organizationId'] },
      )
    })

    it('matches record-gone 409 (echoing expectedUpdatedAt) when a lock header targets a foreign org offer', async () => {
      const probeIso = '2020-01-01T00:00:00.000Z'
      const em = {
        findOne: jest.fn().mockResolvedValueOnce({ id: OFFER_ID, organizationId: ORG_OUTSIDE }),
      }
      const ctx = {
        auth: { tenantId: TENANT_ID, orgId: null, isSuperAdmin: false },
        selectedOrganizationId: null,
        organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [ORG_A, ORG_B], filterIds: [ORG_A, ORG_B] },
        request: new Request('http://localhost/api/catalog/offers', {
          method: 'PUT',
          headers: { 'x-om-ext-optimistic-lock-expected-updated-at': probeIso },
        }),
        container: { resolve: jest.fn(() => em) },
      } as any

      await expect(ensureOfferUpdateTargetInScope(OFFER_ID, ctx, translate)).rejects.toMatchObject({
        status: 409,
        body: {
          code: 'optimistic_lock_conflict',
          currentUpdatedAt: probeIso,
          expectedUpdatedAt: probeIso,
        },
      })
    })

    it('fails closed without querying DB on empty allowedIds or missing tenantId', async () => {
      const em = { findOne: jest.fn() }
      const container = { resolve: jest.fn(() => em) }

      await expect(
        ensureOfferUpdateTargetInScope(
          OFFER_ID,
          {
            auth: { tenantId: TENANT_ID, orgId: null, isSuperAdmin: false },
            selectedOrganizationId: null,
            organizationScope: { tenantId: TENANT_ID, selectedId: null, allowedIds: [], filterIds: [] },
            container,
          } as any,
          translate,
        ),
      ).rejects.toMatchObject({ status: 403 })

      await expect(
        ensureOfferUpdateTargetInScope(
          OFFER_ID,
          {
            auth: { tenantId: null, orgId: null, isSuperAdmin: false },
            selectedOrganizationId: null,
            organizationScope: { tenantId: null, selectedId: null, allowedIds: [ORG_A], filterIds: [ORG_A] },
            container,
          } as any,
          translate,
        ),
      ).rejects.toMatchObject({ status: 403 })

      expect(em.findOne).not.toHaveBeenCalled()
    })
  })
})
