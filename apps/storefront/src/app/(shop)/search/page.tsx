import type { Metadata } from 'next'
import { HeaderSearch } from '@/components/header-search'
import { ListingView } from '@/components/listing-view'
import { PageContainer } from '@/components/page-container'
import { ProductGrid, SectionHeader } from '@/components/product-tile'
import { getProductList, getStorefrontContext, getListingAudienceKey } from '@/lib/api'
import { handleListingError } from '@/lib/handle-listing-error'
import { EMPTY_LISTING, parseListingState, toApiQuery, type ListingSearchParams } from '@/lib/listing'
import { loadMoreProducts, loadProductListing } from '@/lib/load-listing'
import { titledMetadata } from '@/lib/page-metadata'
import { createTranslator } from '@/i18n'

const SUGGESTED_PRODUCTS = 4

export async function generateMetadata({ searchParams }: { searchParams: Promise<ListingSearchParams> }): Promise<Metadata> {
  const { search } = parseListingState(await searchParams)
  return titledMetadata((t) => (search ? t('search.resultsFor', { query: search }) : t('search.title')), { robots: { index: false, follow: true } })
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<ListingSearchParams> }) {
  const state = parseListingState(await searchParams)
  const context = await getStorefrontContext()
  const t = createTranslator(context.effectiveLocale)
  const title = state.search ? t('search.resultsFor', { query: state.search }) : t('search.title')
  if (!state.search) {
    const products = await getProductList(toApiQuery(EMPTY_LISTING, 1, SUGGESTED_PRODUCTS)).then((list) => list.items, () => [])
    return (
      <div className="pb-12">
        <PageContainer className="flex flex-col gap-5 pt-6 lg:pt-10">
          <h1 className="text-sf-display-s">{title}</h1>
          <HeaderSearch tone="default" className="lg:hidden" />
        </PageContainer>
        {products.length ? (
          <section aria-label={t('listing.more')}>
            <SectionHeader title={t('listing.more')} />
            <ProductGrid products={products} label={t('listing.more')} t={t} />
          </section>
        ) : null}
      </div>
    )
  }
  const list = await loadProductListing(state).catch((error: unknown) => handleListingError(error, '/search'))
  return (
    <ListingView
      locale={context.effectiveLocale}
      audienceKey={`${context.store.id}:${await getListingAudienceKey()}`}
      pathname="/search"
      state={state}
      list={list}
      heading={{ title }}
      requestedSort={state.sort}
      moreProducts={await loadMoreProducts(list, state)}
    />
  )
}
