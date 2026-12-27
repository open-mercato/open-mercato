import { resolveMediaUrl, type StorefrontEnvironment } from './api-core'
import type { StorefrontSuggestions } from './types'

export const SUGGESTION_MIN_LENGTH = 2
export const SUGGESTION_MAX_LENGTH = 100
export const SUGGESTION_LIMIT = 5

export type SearchSuggestion = {
  id: string
  kind: 'category' | 'product'
  label: string
  href: string
  imageUrl: string | null
  price: string | null
}

export type SearchSuggestionPayload = { items: SearchSuggestion[] }

export const EMPTY_SUGGESTIONS: SearchSuggestionPayload = { items: [] }

export function normalizeSuggestionQuery(raw: string | null): string | null {
  const query = raw?.trim() ?? ''
  if (query.length < SUGGESTION_MIN_LENGTH || query.length > SUGGESTION_MAX_LENGTH) return null
  return query
}

/** Categories first, then products; a category without a slug has no page to open and is dropped. */
export function toSuggestionPayload(suggestions: StorefrontSuggestions, environment: StorefrontEnvironment): SearchSuggestionPayload {
  const categories: SearchSuggestion[] = suggestions.categories
    .filter((category) => category.slug)
    .map((category) => ({
      id: `category-${category.id}`,
      kind: 'category',
      label: category.name,
      href: `/categories/${encodeURIComponent(category.slug ?? '')}`,
      imageUrl: null,
      price: null,
    }))
  const products: SearchSuggestion[] = suggestions.products.map((product) => ({
    id: `product-${product.id}`,
    kind: 'product',
    label: product.title,
    href: `/products/${encodeURIComponent(product.handle ?? product.id)}`,
    imageUrl: resolveMediaUrl(product.defaultMediaUrl, environment, 160),
    price: product.formattedPrice,
  }))
  return { items: [...categories, ...products] }
}
