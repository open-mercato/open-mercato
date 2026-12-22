import type { StorefrontFacets, StorefrontProductList, StorefrontSort } from './types'

export const LISTING_PAGE_SIZE = 24
const API_MAX_CHUNK = 96
const MAX_VISIBLE_PAGES = 40
const MAX_TAGS = 20
const MAX_OPTION_CODES = 20
const MAX_OPTION_VALUES = 50
const OPTION_PARAMETER = /^options\[([A-Za-z0-9_:-]{1,120})\]$/
const SORTS: readonly StorefrontSort[] = ['relevance', 'price_asc', 'price_desc', 'title_asc', 'title_desc', 'newest', 'featured']

export type ListingAvailability = 'in_stock' | 'available' | 'all'

export type ListingState = {
  search: string | null
  tagSlugs: string[]
  priceMin: number | null
  priceMax: number | null
  options: Record<string, string[]>
  availability: ListingAvailability
  sort: StorefrontSort | null
  page: number
}

export type ListingSearchParams = Record<string, string | string[] | undefined>

export const EMPTY_LISTING: ListingState = {
  search: null,
  tagSlugs: [],
  priceMin: null,
  priceMax: null,
  options: {},
  availability: 'all',
  sort: null,
  page: 1,
}

function firstValue(value: string | string[] | undefined): string | null {
  const single = Array.isArray(value) ? value[0] : value
  const trimmed = single?.trim()
  return trimmed ? trimmed : null
}

function splitList(value: string | null, limit: number): string[] {
  if (!value) return []
  return Array.from(new Set(value.split(',').map((entry) => entry.trim()).filter(Boolean))).slice(0, limit)
}

function parseAmount(value: string | null): number | null {
  if (value === null) return null
  const amount = Number(value)
  return Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000_000 ? amount : null
}

function parsePage(value: string | null): number {
  const page = Number(value)
  if (!Number.isInteger(page) || page < 1) return 1
  return Math.min(page, MAX_VISIBLE_PAGES)
}

export function parseListingState(params: ListingSearchParams): ListingState {
  const options: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(params)) {
    const match = OPTION_PARAMETER.exec(key)
    if (!match || match[1] === '__proto__' || Object.keys(options).length >= MAX_OPTION_CODES) continue
    const values = splitList(firstValue(value), MAX_OPTION_VALUES)
    if (values.length) options[match[1]] = values
  }
  const availability = firstValue(params.availability)
  const sort = firstValue(params.sort) as StorefrontSort | null
  let priceMin = parseAmount(firstValue(params.priceMin))
  let priceMax = parseAmount(firstValue(params.priceMax))
  if (priceMin !== null && priceMax !== null && priceMin > priceMax) {
    priceMin = null
    priceMax = null
  }
  return {
    search: firstValue(params.q)?.slice(0, 200) ?? null,
    tagSlugs: splitList(firstValue(params.tagSlugs), MAX_TAGS),
    priceMin,
    priceMax,
    options,
    availability: availability === 'in_stock' || availability === 'available' ? availability : 'all',
    sort: sort && SORTS.includes(sort) ? sort : null,
    page: parsePage(firstValue(params.page)),
  }
}

function appendFilters(target: URLSearchParams, state: ListingState) {
  if (state.tagSlugs.length) target.set('tagSlugs', state.tagSlugs.join(','))
  if (state.priceMin !== null) target.set('priceMin', String(state.priceMin))
  if (state.priceMax !== null) target.set('priceMax', String(state.priceMax))
  for (const [code, values] of Object.entries(state.options)) target.set(`options[${code}]`, values.join(','))
  if (state.availability !== 'all') target.set('availability', state.availability)
  if (state.sort) target.set('sort', state.sort)
}

export function toApiQuery(state: ListingState, page: number, pageSize: number): URLSearchParams {
  const query = new URLSearchParams()
  if (state.search) query.set('search', state.search)
  appendFilters(query, state)
  query.set('page', String(page))
  query.set('pageSize', String(pageSize))
  return query
}

export function toListingHref(pathname: string, state: ListingState): string {
  const query = new URLSearchParams()
  if (state.search) query.set('q', state.search)
  appendFilters(query, state)
  if (state.page > 1) query.set('page', String(state.page))
  const queryString = query.toString()
  return queryString ? `${pathname}?${queryString}` : pathname
}

export function countActiveFilters(state: ListingState): number {
  const optionCount = Object.values(state.options).reduce((sum, values) => sum + values.length, 0)
  const priceCount = state.priceMin !== null || state.priceMax !== null ? 1 : 0
  return optionCount + state.tagSlugs.length + priceCount + (state.availability === 'all' ? 0 : 1)
}

export function clearFilters(state: ListingState): ListingState {
  return { ...EMPTY_LISTING, search: state.search, sort: state.sort }
}

export function toggleOption(state: ListingState, code: string, value: string): ListingState {
  const current = state.options[code] ?? []
  const next = current.includes(value) ? current.filter((entry) => entry !== value) : [...current, value]
  const options = { ...state.options }
  if (next.length) options[code] = next
  else delete options[code]
  return { ...state, options, page: 1 }
}

export function toggleTag(state: ListingState, slug: string): ListingState {
  const tagSlugs = state.tagSlugs.includes(slug) ? state.tagSlugs.filter((entry) => entry !== slug) : [...state.tagSlugs, slug]
  return { ...state, tagSlugs, page: 1 }
}

export type ListingPagePlan = { pageSize: number; pages: number[]; visibleCount: number }

export function planListingPages(visiblePages: number): ListingPagePlan {
  const visibleCount = visiblePages * LISTING_PAGE_SIZE
  if (visibleCount <= API_MAX_CHUNK) return { pageSize: visibleCount, pages: [1], visibleCount }
  const chunks = Math.ceil(visibleCount / API_MAX_CHUNK)
  return { pageSize: API_MAX_CHUNK, pages: Array.from({ length: chunks }, (_, index) => index + 1), visibleCount }
}

export function mergeListingPages(first: StorefrontProductList, rest: StorefrontProductList[], visibleCount: number): StorefrontProductList {
  const items = [first, ...rest].flatMap((list) => list.items).slice(0, visibleCount)
  return { ...first, items }
}

export const PROMOTED_FILTERS = 3
export const TRACKED_AVAILABILITY: ReadonlyArray<string> = ['in_stock', 'low_stock', 'out_of_stock', 'preorder', 'backorder']

/** The API sends the option code as its label when the product has no option schema; a bare code gets a capital letter. */
export function facetLabel(code: string, label: string): string {
  const text = label.trim() || code
  if (text !== code) return text
  const words = code.replace(/[_-]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : code
}

/** A facet is worth showing when it can still narrow the list: two or more values with results, or a value already chosen. */
export function usefulOptionFacets(facets: StorefrontFacets, state: ListingState): StorefrontFacets['options'] {
  return facets.options.filter((option) => (state.options[option.code]?.length ?? 0) > 0 || option.values.filter((value) => value.count > 0).length >= 2)
}

export function usefulTags(facets: StorefrontFacets, state: ListingState): StorefrontFacets['tags'] {
  return state.tagSlugs.length > 0 || facets.tags.filter((tag) => tag.count > 0).length >= 2 ? facets.tags : []
}

/** The stock filter only makes sense when the store tracks stock for something on the page. */
export function tracksAvailability(facets: StorefrontFacets, state: ListingState): boolean {
  return state.availability !== 'all' || facets.availability.some((entry) => TRACKED_AVAILABILITY.includes(entry.state))
}

export type AppliedFilter = { key: string; label: string; next: ListingState }

/** One removable entry per chosen value, in the order the filters are listed; `next` is the state without it. */
export function appliedFilters(state: ListingState, facets: StorefrontFacets, labels: { price: (min: number | null, max: number | null) => string; inStock: string }): AppliedFilter[] {
  const entries: AppliedFilter[] = []
  for (const [code, values] of Object.entries(state.options)) {
    const facet = facets.options.find((option) => option.code === code)
    for (const value of values) {
      const chosen = facet?.values.find((entry) => entry.code === value)?.label ?? value
      entries.push({ key: `option:${code}:${value}`, label: `${facetLabel(code, facet?.label ?? code)}: ${chosen}`, next: toggleOption(state, code, value) })
    }
  }
  for (const slug of state.tagSlugs) {
    entries.push({ key: `tag:${slug}`, label: facets.tags.find((tag) => tag.slug === slug)?.label ?? slug, next: toggleTag(state, slug) })
  }
  if (state.priceMin !== null || state.priceMax !== null) {
    entries.push({ key: 'price', label: labels.price(state.priceMin, state.priceMax), next: { ...state, priceMin: null, priceMax: null, page: 1 } })
  }
  if (state.availability === 'in_stock') entries.push({ key: 'availability', label: labels.inStock, next: { ...state, availability: 'all', page: 1 } })
  return entries
}
