import type { Metadata } from 'next'
import { EmptyScreen } from '@/components/empty-screen'
import { PageContainer } from '@/components/page-container'
import { ProductGrid } from '@/components/product-tile'
import { getProductDetail, getStorefrontContext } from '@/lib/api'
import { toFavouriteTile } from '@/lib/favourites'
import { readFavourites } from '@/lib/favourites-server'
import { loadSuggestedProducts } from '@/lib/load-listing'
import { titledMetadata } from '@/lib/page-metadata'
import type { StorefrontProductListItem } from '@/lib/types'
import { createTranslator } from '@/i18n'

export function generateMetadata(): Promise<Metadata> {
  return titledMetadata((t) => t('favourites.title'), { robots: { index: false, follow: false } })
}

/** A saved product that is no longer sold is left out of the list. */
async function loadFavourites(keys: string[]): Promise<StorefrontProductListItem[]> {
  const products = await Promise.all(keys.map((key) => getProductDetail(key).then(toFavouriteTile, () => null)))
  return products.filter((product): product is StorefrontProductListItem => product !== null)
}

export default async function FavouritesPage() {
  const [context, keys] = await Promise.all([getStorefrontContext(), readFavourites()])
  const t = createTranslator(context.effectiveLocale)
  const products = await loadFavourites(keys)
  if (!products.length) {
    return <EmptyScreen title={t('favourites.title')} state={t('favourites.empty')} action={{ href: '/products', label: t('favourites.shop') }} products={await loadSuggestedProducts()} t={t} />
  }
  const count = products.length === 1 ? t('favourites.countOne') : t('favourites.count', { count: products.length })
  return (
    <div className="pb-12">
      <PageContainer className="flex flex-wrap items-baseline gap-x-4 gap-y-1 pb-4 pt-5 lg:pt-6">
        <h1 className="text-sf-display-s">{t('favourites.title')}</h1>
        <p aria-live="polite" className="text-sf-body text-muted-foreground">{count}</p>
      </PageContainer>
      <ProductGrid products={products} label={t('favourites.title')} t={t} />
    </div>
  )
}
