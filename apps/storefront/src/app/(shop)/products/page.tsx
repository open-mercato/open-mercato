import type { Metadata } from 'next'
import { ListingView } from '@/components/listing-view'
import { getStorefrontContext, getListingAudienceKey } from '@/lib/api'
import { handleListingError } from '@/lib/handle-listing-error'
import { parseListingState, type ListingSearchParams } from '@/lib/listing'
import { loadMoreProducts, loadProductListing } from '@/lib/load-listing'
import { titledMetadata } from '@/lib/page-metadata'
import { createTranslator } from '@/i18n'

export function generateMetadata(): Promise<Metadata> {
  return titledMetadata((t) => t('listing.allProducts'))
}

export default async function ProductsPage({ searchParams }: { searchParams: Promise<ListingSearchParams> }) {
  const state = parseListingState(await searchParams)
  const context = await getStorefrontContext()
  const t = createTranslator(context.effectiveLocale)
  const list = await loadProductListing(state).catch((error: unknown) => handleListingError(error, '/products'))
  return (
    <ListingView
      locale={context.effectiveLocale}
      audienceKey={`${context.store.id}:${await getListingAudienceKey()}`}
      pathname="/products"
      state={state}
      list={list}
      heading={{ title: t('listing.allProducts') }}
      requestedSort={state.sort}
      moreProducts={await loadMoreProducts(list, state)}
    />
  )
}
