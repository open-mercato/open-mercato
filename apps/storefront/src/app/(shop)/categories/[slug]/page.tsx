import type { Metadata } from 'next'
import { ListingView } from '@/components/listing-view'
import { getStorefrontContext, getListingAudienceKey } from '@/lib/api'
import { handleListingError } from '@/lib/handle-listing-error'
import { parseListingState, type ListingSearchParams } from '@/lib/listing'
import { loadCategoryListing, loadMoreProducts } from '@/lib/load-listing'
import { createTranslator } from '@/i18n'

type CategoryPageProps = { params: Promise<{ slug: string }>; searchParams: Promise<ListingSearchParams> }

export async function generateMetadata({ params, searchParams }: CategoryPageProps): Promise<Metadata> {
  const { slug } = await params
  const state = parseListingState(await searchParams)
  try {
    const { category } = await loadCategoryListing(slug, state)
    return {
      title: category.seo.title ?? category.name,
      description: category.seo.description ?? category.description ?? undefined,
      alternates: category.seo.canonicalUrl ? { canonical: category.seo.canonicalUrl } : undefined,
    }
  } catch {
    return {}
  }
}

export default async function CategoryPage({ params, searchParams }: CategoryPageProps) {
  const { slug } = await params
  const pathname = `/categories/${slug}`
  const state = parseListingState(await searchParams)
  const context = await getStorefrontContext()
  const t = createTranslator(context.effectiveLocale)
  const landing = await loadCategoryListing(slug, state).catch((error: unknown) => handleListingError(error, pathname))
  const { category, products } = landing
  const breadcrumb = [
    { label: t('nav.home'), href: '/' },
    ...category.breadcrumb.map((entry, index) =>
      index === category.breadcrumb.length - 1 || !entry.slug
        ? { label: entry.name }
        : { label: entry.name, href: `/categories/${entry.slug}` },
    ),
  ]
  const note = context.buyer.isAuthenticated && context.buyer.companyName
    ? t('listing.pricesFor', { company: context.buyer.companyName })
    : null
  const subcategories = category.children
    .filter((child) => child.slug)
    .map((child) => ({ id: child.id, label: child.name, href: `/categories/${child.slug}`, count: child.productCount }))
  return (
    <ListingView
      locale={context.effectiveLocale}
      audienceKey={`${context.store.id}:${await getListingAudienceKey()}`}
      pathname={pathname}
      state={state}
      list={products}
      heading={{ title: category.name, description: category.description, note, breadcrumb, subcategories }}
      categorySlug={slug}
      requestedSort={state.sort}
      moreProducts={await loadMoreProducts(products, state, true)}
    />
  )
}
