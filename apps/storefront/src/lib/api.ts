import { createHash } from 'node:crypto'
import { cache } from 'react'
import { cookies, headers } from 'next/headers'
import {
  SESSION_COOKIE,
  buildStorefrontRequest,
  isStorefrontApiError,
  readEnvironment,
  readStorefrontResponse,
  type IncomingRequest,
  type StorefrontRequestOptions,
} from './api-core'
import { FOOTER_PAGES } from './content-pages'
import type { StorefrontCategoryLanding, StorefrontCategoryTree, StorefrontContext, StorefrontPage, StorefrontPageList, StorefrontPageRef, StorefrontProductDetail, StorefrontProductList, StorefrontSuggestions } from './types'

export async function readIncoming(): Promise<IncomingRequest> {
  const [headerStore, cookieStore] = await Promise.all([headers(), cookies()])
  return {
    host: headerStore.get('x-forwarded-host') ?? headerStore.get('host'),
    acceptLanguage: headerStore.get('accept-language'),
    sessionToken: cookieStore.get(SESSION_COOKIE)?.value ?? null,
  }
}

export async function getListingAudienceKey(): Promise<string> {
  const { sessionToken } = await readIncoming()
  return createHash('sha256').update(sessionToken ?? 'anonymous').digest('hex')
}

export async function storefrontFetch<T>(path: string, options: StorefrontRequestOptions = {}): Promise<T> {
  const incoming = await readIncoming()
  const environment = readEnvironment()
  const { url, init } = buildStorefrontRequest(path, incoming, environment, options)
  try {
    return await readStorefrontResponse<T>(await fetch(url, init))
  } catch (error) {
    if (isStorefrontApiError(error) && error.status === 401 && incoming.sessionToken) {
      const anonymous = buildStorefrontRequest(path, { ...incoming, sessionToken: null }, environment, options)
      return readStorefrontResponse<T>(await fetch(anonymous.url, { ...anonymous.init, cache: 'no-store', next: undefined }))
    }
    throw error
  }
}

export const getStorefrontContext = cache(() =>
  storefrontFetch<StorefrontContext>('/context', { revalidate: 60, tags: ['storefront-context'] }),
)

export const getCategoryTree = cache(() =>
  storefrontFetch<StorefrontCategoryTree>('/categories', { revalidate: 300, tags: ['storefront-categories'] }),
)

export function getProductList(query: URLSearchParams) {
  return storefrontFetch<StorefrontProductList>('/products', { query, revalidate: 30, tags: ['storefront-products'] })
}

export function getCategoryLanding(slug: string, query: URLSearchParams) {
  return storefrontFetch<StorefrontCategoryLanding>(`/categories/${encodeURIComponent(slug)}`, {
    query,
    revalidate: 30,
    tags: ['storefront-products'],
  })
}

export const getProductDetail = cache((idOrHandle: string, variantId: string | null = null) => {
  const query = new URLSearchParams()
  if (variantId) query.set('variantId', variantId)
  return storefrontFetch<StorefrontProductDetail>(`/products/${encodeURIComponent(idOrHandle)}`, {
    query,
    revalidate: 60,
    tags: ['storefront-products'],
  })
})

export function getSuggestions(search: string, limit: number) {
  const query = new URLSearchParams({ q: search, limit: String(limit) })
  return storefrontFetch<StorefrontSuggestions>('/search/suggest', { query, revalidate: 30, tags: ['storefront-products'] })
}

/** Static pages read the same for every visitor, so they are fetched without the buyer's session and shared in the cache. */
async function pageFetch<T>(path: string, query?: URLSearchParams): Promise<T> {
  const incoming = await readIncoming()
  const { url, init } = buildStorefrontRequest(path, { ...incoming, sessionToken: null }, readEnvironment(), { query, revalidate: 300, tags: ['storefront-pages'] })
  return readStorefrontResponse<T>(await fetch(url, init))
}

/** Published static pages for the footer. A shop without the pages endpoint simply has none. */
export const getContentPages = cache(async (): Promise<StorefrontPageRef[]> => {
  try {
    const list = await pageFetch<StorefrontPageList>('/pages', new URLSearchParams({ limit: String(FOOTER_PAGES) }))
    return Array.isArray(list.items) ? list.items : []
  } catch (error) {
    if (!isStorefrontApiError(error) || error.status !== 404) console.error('[storefront] static pages failed', error)
    return []
  }
})

export const getContentPage = cache(async (slug: string): Promise<StorefrontPage | null> => {
  try {
    return await pageFetch<StorefrontPage>(`/pages/${encodeURIComponent(slug)}`)
  } catch (error) {
    if (isStorefrontApiError(error) && error.status === 404) return null
    throw error
  }
})
