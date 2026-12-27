import type { StorefrontContext, StorefrontPrice, StorefrontProductList, StorefrontProductListItem } from '@/lib/types'

export function buildPrice(overrides: Partial<StorefrontPrice> = {}): StorefrontPrice {
  return {
    currencyCode: 'PLN',
    displayMode: 'gross',
    amount: 129,
    formatted: '129,00 zł',
    isPromotion: false,
    originalAmount: null,
    formattedOriginal: null,
    lowestPriorAmount: null,
    formattedLowestPrior: null,
    ...overrides,
  }
}

export function buildProduct(overrides: Partial<StorefrontProductListItem> = {}): StorefrontProductListItem {
  return {
    id: 'product-1',
    handle: 'guji-hambela',
    title: 'Guji Hambela',
    subtitle: 'Ethiopia, jasmine and peach',
    defaultMediaUrl: '/media/guji.jpg',
    productType: 'simple',
    isConfigurable: false,
    hasVariants: false,
    variantCount: 1,
    categories: [],
    tags: [],
    price: buildPrice(),
    priceRange: null,
    availability: { state: 'in_stock', canFulfil: true, leadTimeDays: null, releaseAt: null },
    badges: [],
    ...overrides,
  }
}

export function buildProductList(overrides: Partial<StorefrontProductList> = {}): StorefrontProductList {
  const items = overrides.items ?? [buildProduct()]
  return {
    items,
    total: items.length,
    page: 1,
    pageSize: 24,
    totalPages: 1,
    facets: { categories: [], tags: [], priceRange: null, options: [], productTypes: [], availability: [], availabilityScope: 'page', total: items.length },
    effectiveLocale: 'en',
    requestedLocale: null,
    currencyCode: 'PLN',
    taxMode: 'gross',
    availableSorts: ['featured', 'newest'],
    appliedSort: 'featured',
    priceSort: { cap: 1000, fallback: 'featured', capExceeded: false },
    sortApproximate: false,
    sortUnavailable: false,
    ...overrides,
  }
}

export function buildContext(overrides: Partial<StorefrontContext['store']['settings']> = {}): StorefrontContext {
  return {
    store: {
      id: 'store-1',
      code: 'ziarno',
      name: 'Ziarno',
      slug: 'ziarno',
      status: 'active',
      defaultLocale: 'en',
      supportedLocales: ['en', 'pl'],
      defaultCurrencyCode: 'PLN',
      settings: { contact: { email: 'hello@ziarno.test', phone: '+48 12 000 00 00', address: 'Kraków' }, ...overrides },
    },
    effectiveLocale: 'en',
    requestedLocale: null,
    supportedLocales: ['en', 'pl'],
    currencyCode: 'PLN',
    buyer: { isAuthenticated: false, taxMode: 'gross', displayName: null, companyName: null, allowPurchaseOnAccount: false },
  }
}

export function buildVariant(overrides: Partial<import('@/lib/types').StorefrontVariant> = {}): import('@/lib/types').StorefrontVariant {
  return {
    id: '6f1b1f58-52a8-4b57-9d0e-000000000a01',
    name: '250 g, Whole bean',
    sku: 'GUJI-250-WHO',
    optionValues: { size: '250', grind: 'whole' },
    isDefault: true,
    price: buildPrice(),
    priceTiers: [],
    availability: { state: 'in_stock', canFulfil: true, leadTimeDays: null, releaseAt: null },
    weightValue: 250,
    weightUnit: 'g',
    ...overrides,
  }
}

export function buildProductDetail(overrides: Partial<import('@/lib/types').StorefrontProductDetail> = {}): import('@/lib/types').StorefrontProductDetail {
  const { categories: _categories, ...item } = buildProduct({ id: '6f1b1f58-52a8-4b57-9d0e-000000000101' })
  const soldOut = { state: 'out_of_stock' as const, canFulfil: false, leadTimeDays: null, releaseAt: null }
  const variants = [
    buildVariant(),
    buildVariant({ id: '6f1b1f58-52a8-4b57-9d0e-000000000a02', name: '250 g, Espresso', optionValues: { size: '250', grind: 'espresso' }, isDefault: false, availability: soldOut }),
    buildVariant({ id: '6f1b1f58-52a8-4b57-9d0e-000000000a03', name: '1 kg, Whole bean', optionValues: { size: '1000', grind: 'whole' }, isDefault: false, price: buildPrice({ amount: 420, formatted: '420,00 zł' }) }),
    buildVariant({ id: '6f1b1f58-52a8-4b57-9d0e-000000000a04', name: '1 kg, Espresso', optionValues: { size: '1000', grind: 'espresso' }, isDefault: false, price: buildPrice({ amount: 420, formatted: '420,00 zł' }) }),
  ]
  return {
    ...item,
    description: '<p>Washed and roasted light.</p>',
    sku: 'GUJI',
    media: [{ id: 'm1', url: '/media/guji.jpg', alt: null, sortOrder: 0 }],
    weightValue: null,
    weightUnit: null,
    categories: [{ id: 'c1', name: 'Coffee', slug: 'coffee', ancestorIds: [] }],
    breadcrumb: [{ id: 'c1', name: 'Coffee', slug: 'coffee' }],
    optionSchema: {
      options: [
        { code: 'size', label: 'Size', inputType: 'select', choices: [{ code: '250', label: '250 g' }, { code: '1000', label: '1 kg' }] },
        { code: 'grind', label: 'Grind', inputType: 'select', choices: [{ code: 'whole', label: 'Whole bean' }, { code: 'espresso', label: 'Espresso' }] },
      ],
    },
    variants,
    selectedVariantId: variants[0].id,
    priceTiers: [],
    quantityRules: { minOrderQuantity: null, maxOrderQuantity: null, quantityIncrement: null },
    relatedProducts: [],
    seo: { title: null, description: null, canonicalUrl: null },
    ...overrides,
  }
}
