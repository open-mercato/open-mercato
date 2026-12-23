export const CATALOG_PRODUCT_ENTITY_ID = 'catalog:catalog_product'
export const CATALOG_PRODUCT_VARIANT_ENTITY_ID = 'catalog:catalog_product_variant'
export const CATALOG_PRODUCT_CATEGORY_ENTITY_ID = 'catalog:catalog_product_category'
export const CATALOG_OFFER_ENTITY_ID = 'catalog:catalog_offer'

export const CATALOG_PRODUCTS_URL = '/backend/catalog/products'
export const CATALOG_SERVICES_URL = '/backend/catalog/services'
export const CATALOG_CATEGORIES_URL = '/backend/catalog/categories'

type RecordLike = Record<string, unknown>

export function normalizeRecordText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

function firstText(row: RecordLike, ...keys: string[]): string | null {
  for (const key of keys) {
    const text = normalizeRecordText(row[key])
    if (text) return text
  }
  return null
}

export function buildProductHref(productId: string | null | undefined): string | null {
  if (!productId) return null
  return `${CATALOG_PRODUCTS_URL}/${encodeURIComponent(productId)}`
}

export function buildServiceHref(serviceId: string | null | undefined): string | null {
  if (!serviceId) return null
  return `${CATALOG_SERVICES_URL}/${encodeURIComponent(serviceId)}/edit`
}

export function buildVariantHref(
  productId: string | null | undefined,
  variantId: string | null | undefined,
): string | null {
  if (!productId || !variantId) return null
  return `${CATALOG_PRODUCTS_URL}/${encodeURIComponent(productId)}/variants/${encodeURIComponent(variantId)}`
}

export function buildCategoryHref(categoryId: string | null | undefined): string | null {
  if (!categoryId) return null
  return `${CATALOG_CATEGORIES_URL}/${encodeURIComponent(categoryId)}/edit`
}

export function buildOfferHref(productId: string | null | undefined): string | null {
  return buildProductHref(productId)
}

export function buildProductCitationLabel(row: RecordLike): string | null {
  return firstText(row, 'title') ?? firstText(row, 'sku') ?? firstText(row, 'handle')
}

export function buildVariantCitationLabel(row: RecordLike): string | null {
  return firstText(row, 'name') ?? firstText(row, 'sku')
}

export function buildCategoryCitationLabel(row: RecordLike): string | null {
  return firstText(row, 'name') ?? firstText(row, 'slug')
}

export function formatOfferTitle(title: string, channelName: string | null | undefined): string {
  return channelName ? `${title} · ${channelName}` : title
}

export function buildOfferCitationLabel(row: RecordLike, channelName?: string | null): string | null {
  const title = firstText(row, 'title')
  if (!title) return null
  return formatOfferTitle(title, channelName ?? firstText(row, 'channel_name', 'channelName'))
}
