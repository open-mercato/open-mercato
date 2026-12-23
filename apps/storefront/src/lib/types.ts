export type StorefrontAvailabilityState =
  | 'in_stock'
  | 'low_stock'
  | 'out_of_stock'
  | 'backorder'
  | 'preorder'
  | 'not_tracked'

export type StorefrontSort =
  | 'relevance'
  | 'price_asc'
  | 'price_desc'
  | 'title_asc'
  | 'title_desc'
  | 'newest'
  | 'featured'

export type StorefrontPrice = {
  currencyCode: string
  displayMode: 'gross' | 'net'
  amount: number
  formatted: string
  isPromotion: boolean
  originalAmount: number | null
  formattedOriginal: string | null
  lowestPriorAmount: number | null
  formattedLowestPrior: string | null
}

export type StorefrontPriceRange = {
  min: number
  max: number
  formattedMin: string
  formattedMax: string
}

export type StorefrontAvailability = {
  state: StorefrontAvailabilityState
  canFulfil: boolean
  leadTimeDays: number | null
  releaseAt: string | null
}

export type StorefrontProductListItem = {
  id: string
  handle: string | null
  title: string
  subtitle: string | null
  defaultMediaUrl: string | null
  productType: string
  isConfigurable: boolean
  hasVariants: boolean
  variantCount: number
  categories: Array<{ id: string; name: string; slug: string | null }>
  tags: string[]
  price: StorefrontPrice | null
  priceRange: StorefrontPriceRange | null
  availability: StorefrontAvailability
  badges: string[]
}

export type StorefrontFacetValue = { code: string; label: string; count: number }

export type StorefrontFacets = {
  categories: Array<{ id: string; name: string; slug: string | null; depth: number; parentId: string | null; count: number }>
  tags: Array<{ slug: string; label: string; count: number }>
  priceRange: { min: number; max: number; currencyCode: string } | null
  options: Array<{ code: string; label: string; values: StorefrontFacetValue[] }>
  productTypes: Array<{ type: string; label: string; count: number }>
  availability: Array<{ state: StorefrontAvailabilityState; count: number }>
  availabilityScope: 'page'
  total: number
}

export type StorefrontProductList = {
  items: StorefrontProductListItem[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  facets: StorefrontFacets
  effectiveLocale: string
  requestedLocale: string | null
  currencyCode: string
  taxMode: 'gross' | 'net'
  availableSorts: StorefrontSort[]
  appliedSort: StorefrontSort
  priceSort: { cap: number; fallback: string; capExceeded: boolean }
  sortApproximate: boolean
  sortUnavailable: boolean
}

export type StorefrontCategoryNode = {
  id: string
  name: string
  slug: string | null
  description: string | null
  depth: number
  parentId: string | null
  productCount: number | null
  hasChildren: boolean
  children: StorefrontCategoryNode[]
}

export type StorefrontCategoryTree = { tree: StorefrontCategoryNode[]; effectiveLocale: string }

export type StorefrontSeo = { title: string | null; description: string | null; canonicalUrl: string | null }

export type StorefrontCategoryLanding = {
  category: {
    id: string
    name: string
    slug: string | null
    description: string | null
    depth: number
    parentId: string | null
    ancestorIds: string[]
    breadcrumb: Array<{ id: string; name: string; slug: string | null }>
    children: Array<{ id: string; name: string; slug: string | null; productCount: number | null }>
    productCount: number | null
    seo: StorefrontSeo
  }
  products: StorefrontProductList
  effectiveLocale: string
}

export type StorefrontBranding = {
  logoUrl?: string | null
  faviconUrl?: string | null
  primaryColor?: string | null
  primaryForeground?: string | null
  accentColor?: string | null
  accentForeground?: string | null
  backgroundColor?: string | null
  foregroundColor?: string | null
  borderRadius?: string | null
  fontFamilyBase?: string | null
  fontFamilyHeading?: string | null
}

/** Static page of the shop (privacy policy, terms). Not served yet: `/pages` answers 404 until the API ships it. */
export type StorefrontPageRef = {
  slug: string
  locale: string
  title: string
  updatedAt: string
}

export type StorefrontPageBody = { format: 'html'; value: string } | { format: 'blocks'; value: unknown[] } | { format: string; value: unknown }

export type StorefrontPage = StorefrontPageRef & {
  body: StorefrontPageBody
  seo?: { title?: string | null; description?: string | null; canonical?: string | null; noindex?: boolean } | null
  publishedAt?: string | null
  versionRef?: string | null
  requestedLocale?: string
  effectiveLocale?: string
}

export type StorefrontPageList = { items: StorefrontPageRef[]; nextCursor: string | null; effectiveLocale: string }

export type StorefrontContext = {
  store: {
    id: string
    code: string
    name: string
    slug: string
    status: 'active'
    defaultLocale: string
    supportedLocales: string[]
    defaultCurrencyCode: string
    settings: {
      branding?: StorefrontBranding
      contact?: { email?: string | null; phone?: string | null; address?: string | null; social?: Record<string, string> }
      display?: { priceDisplayModeDefault?: 'gross' | 'net'; enableSearch?: boolean }
      seo?: { titleTemplate?: string | null; defaultTitle?: string | null; defaultDescription?: string | null }
    }
  }
  effectiveLocale: string
  requestedLocale: string | null
  supportedLocales: string[]
  currencyCode: string
  /** Not served yet: what the shop can do beyond the catalogue; a missing entry means "cannot". */
  capabilities?: { stockNotifications?: boolean }
  buyer: {
    isAuthenticated: boolean
    taxMode: 'gross' | 'net'
    displayName: string | null
    companyName: string | null
    allowPurchaseOnAccount: boolean
  }
}

export type StorefrontPriceTier = { minQuantity: number; maxQuantity: number | null; amount: number; formatted: string }

export type StorefrontOptionDefinition = {
  code: string
  label: string
  description?: string | null
  inputType: string
  isRequired?: boolean
  isMultiple?: boolean
  choices?: Array<{ code: string; label?: string | null }>
}

export type StorefrontVariant = {
  id: string
  name: string | null
  sku: string | null
  optionValues: Record<string, string>
  isDefault: boolean
  price: StorefrontPrice | null
  priceTiers: StorefrontPriceTier[]
  availability: StorefrontAvailability
  weightValue: number | null
  weightUnit: string | null
}

export type StorefrontQuantityRules = {
  minOrderQuantity: number | null
  maxOrderQuantity: number | null
  quantityIncrement: number | null
}

export type StorefrontReview = { id: string; author: string; rating: number; createdAt: string; body: string }

export type StorefrontSafetyContact = { name: string; address: string; contact: string }

/**
 * Product page data the storefront API does not serve yet. Every field is optional and
 * the page leaves the matching part out while it is missing.
 */
export type StorefrontProductExtras = {
  brand?: { name: string } | null
  rating?: { average: number; count: number } | null
  reviews?: StorefrontReview[]
  /** Short feature labels shown on the first photo, such as a material. */
  highlights?: string[]
  attributes?: Array<{ code: string; label: string; value: string }>
  safety?: { manufacturer?: StorefrontSafetyContact | null; responsiblePerson?: StorefrontSafetyContact | null; warnings?: string | null } | null
}

export type StorefrontMedia = { id: string; url: string; alt: string | null; sortOrder: number; kind?: 'image' | 'video'; posterUrl?: string | null }

export type StorefrontProductDetail = Omit<StorefrontProductListItem, 'categories'> & StorefrontProductExtras & {
  description: string | null
  sku: string | null
  media: StorefrontMedia[]
  weightValue: number | null
  weightUnit: string | null
  categories: Array<{ id: string; name: string; slug: string | null; ancestorIds: string[] }>
  breadcrumb: Array<{ id: string; name: string; slug: string | null }>
  optionSchema: { options: StorefrontOptionDefinition[] } | null
  variants: StorefrontVariant[]
  selectedVariantId: string | null
  priceTiers: StorefrontPriceTier[]
  quantityRules: StorefrontQuantityRules
  relatedProducts: StorefrontProductListItem[]
  seo: StorefrontSeo
}

export type StorefrontSuggestions = {
  products: Array<{ id: string; handle: string | null; title: string; defaultMediaUrl: string | null; formattedPrice: string | null }>
  categories: Array<{ id: string; name: string; slug: string | null }>
  suggestions: string[]
  effectiveLocale: string
}

export type CartLine = {
  id: string
  productId: string
  variantId: string | null
  sku: string | null
  name: string
  optionValues: Record<string, string> | null
  quantity: string
  unitPriceNet: string | null
  unitPriceGross: string | null
  lineTotals: { netAmount: number; grossAmount: number; taxAmount: number; discountAmount: number }
  origin: 'customer' | 'promotion'
  availabilityState: StorefrontAvailability
}

export type CartTotals = {
  subtotalNetAmount: number
  subtotalGrossAmount: number
  discountTotalAmount: number
  taxTotalAmount: number
  grandTotalNetAmount: number
  grandTotalGrossAmount: number
}

export type CartPromotion = {
  promotionId: string
  promotionName: string
  code: string | null
  scope: 'order' | 'line'
  cartLineId: string | null
  amountNet: string | null
  amountGross: string | null
}

export type CartWarning = { code: string; lineId?: string; message: string }

export type CartView = {
  token?: string
  updatedAt: string
  status: 'active' | 'locked' | 'converted' | 'abandoned' | 'expired' | 'merged'
  currencyCode: string
  locale: string
  taxMode: 'gross' | 'net'
  lines: CartLine[]
  totals: CartTotals
  promotions: CartPromotion[]
  itemCount: number
  lineCount: number
}

export type CartEnvelope = { cart: CartView; warnings?: CartWarning[] }

export type CartRejection = { outcome: { status: 'rejected'; reason: string; nearestValid?: string } }
