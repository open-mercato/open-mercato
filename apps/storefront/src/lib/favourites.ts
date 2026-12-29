import type { StorefrontProductDetail, StorefrontProductListItem } from './types'

export const FAVOURITES_COOKIE = 'storefront_favourites'
export const MAX_FAVOURITES = 60

const KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/

/** A product is saved under its handle, or under its id when it has none. */
export function favouriteKey(product: Pick<StorefrontProductListItem, 'handle' | 'id'>): string {
  return product.handle ?? product.id
}

export function isFavouriteKey(value: string): boolean {
  return KEY.test(value)
}

/** The cookie holds the keys newest first; anything malformed or beyond the cap is dropped. */
export function parseFavourites(raw: string | null | undefined): string[] {
  if (!raw) return []
  const keys = raw.split(',').map((entry) => entry.trim()).filter(isFavouriteKey)
  return Array.from(new Set(keys)).slice(0, MAX_FAVOURITES)
}

export function serialiseFavourites(keys: string[]): string {
  return parseFavourites(keys.join(',')).join(',')
}

export const FAVOURITES_MAX_AGE_SECONDS = 60 * 60 * 24 * 365

/** The browser writes this at once, so a save survives leaving the page before the server has answered. */
export function favouritesCookie(keys: string[], secure: boolean): string {
  const value = encodeURIComponent(serialiseFavourites(keys))
  return `${FAVOURITES_COOKIE}=${value}; path=/; max-age=${FAVOURITES_MAX_AGE_SECONDS}; samesite=lax${secure ? '; secure' : ''}`
}

export function toggleFavouriteKey(keys: string[], key: string): string[] {
  if (!isFavouriteKey(key)) return keys
  return keys.includes(key) ? keys.filter((entry) => entry !== key) : [key, ...keys].slice(0, MAX_FAVOURITES)
}

/** The product page payload carries everything a tile shows. */
export function toFavouriteTile(product: StorefrontProductDetail): StorefrontProductListItem {
  return {
    id: product.id,
    handle: product.handle,
    title: product.title,
    subtitle: product.subtitle,
    defaultMediaUrl: product.defaultMediaUrl,
    productType: product.productType,
    isConfigurable: product.isConfigurable,
    hasVariants: product.hasVariants,
    variantCount: product.variantCount,
    categories: product.categories.map((category) => ({ id: category.id, name: category.name, slug: category.slug })),
    tags: product.tags,
    price: product.price,
    priceRange: product.priceRange,
    availability: product.availability,
    badges: product.badges,
  }
}
