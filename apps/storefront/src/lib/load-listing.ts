import { getCategoryLanding, getProductList } from './api'
import { EMPTY_LISTING, countActiveFilters, mergeListingPages, planListingPages, toApiQuery, type ListingState } from './listing'
import type { StorefrontCategoryLanding, StorefrontProductList, StorefrontProductListItem } from './types'

const MORE_PRODUCTS_COUNT = 4

function withCategory(query: URLSearchParams, categorySlug: string | null): URLSearchParams {
  if (categorySlug) query.set('categorySlug', categorySlug)
  return query
}

async function loadRemainingPages(state: ListingState, categorySlug: string | null, pages: number[], pageSize: number) {
  return Promise.all(pages.map((page) => getProductList(withCategory(toApiQuery(state, page, pageSize), categorySlug))))
}

export async function loadProductListing(state: ListingState): Promise<StorefrontProductList> {
  const plan = planListingPages(state.page)
  const [firstPage, ...rest] = plan.pages
  const [first, others] = await Promise.all([
    getProductList(toApiQuery(state, firstPage, plan.pageSize)),
    loadRemainingPages(state, null, rest, plan.pageSize),
  ])
  return mergeListingPages(first, others, plan.visibleCount)
}

export async function loadCategoryListing(slug: string, state: ListingState): Promise<StorefrontCategoryLanding> {
  const plan = planListingPages(state.page)
  const [firstPage, ...rest] = plan.pages
  const [landing, others] = await Promise.all([
    getCategoryLanding(slug, toApiQuery(state, firstPage, plan.pageSize)),
    loadRemainingPages(state, slug, rest, plan.pageSize),
  ])
  return { ...landing, products: mergeListingPages(landing.products, others, plan.visibleCount) }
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
