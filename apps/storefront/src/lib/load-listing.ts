import { getCategoryLanding, getProductList } from './api'
import { EMPTY_LISTING, LISTING_PAGE_SIZE, countActiveFilters, toApiQuery, type ListingState } from './listing'
import type { StorefrontCategoryLanding, StorefrontProductList, StorefrontProductListItem } from './types'

const MORE_PRODUCTS_COUNT = 4

export function loadProductListing(state: ListingState): Promise<StorefrontProductList> {
  return getProductList(toApiQuery(state, state.page, LISTING_PAGE_SIZE))
}

export function loadCategoryListing(slug: string, state: ListingState): Promise<StorefrontCategoryLanding> {
  return getCategoryLanding(slug, toApiQuery(state, state.page, LISTING_PAGE_SIZE))
}

const SUGGESTED_PRODUCTS_COUNT = 8

/** Products for a screen that has nothing of its own to show; a failed request leaves the screen without them. */
export async function loadSuggestedProducts(count = SUGGESTED_PRODUCTS_COUNT): Promise<StorefrontProductListItem[]> {
  return getProductList(toApiQuery(EMPTY_LISTING, 1, count)).then((list) => list.items, () => [])
}

/** Products to offer when a list came back empty. `scoped` lists (one category) can be empty while the shop is not. */
export async function loadMoreProducts(list: StorefrontProductList, state: ListingState, scoped = false): Promise<StorefrontProductListItem[]> {
  if (list.total > 0 || (!scoped && countActiveFilters(state) === 0 && !state.search)) return []
  const fallback = await getProductList(toApiQuery(EMPTY_LISTING, 1, MORE_PRODUCTS_COUNT))
  return fallback.items
}
