import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { BuyBox } from '@/components/buy-box'
import { FavouriteButton } from '@/components/favourites'
import { ProductGallery } from '@/components/product-gallery'
import { ProductGrid, SectionHeader } from '@/components/product-tile'
import { ShareButton } from '@/components/share-button'
import { getContentPages, getProductDetail, getStorefrontContext } from '@/lib/api'
import { isStorefrontApiError, readEnvironment, resolveMediaUrl } from '@/lib/api-core'
import { findPrivacyPage } from '@/lib/content-pages'
import { favouriteKey } from '@/lib/favourites'
import { readHighlights } from '@/lib/product-extras'
import type { StorefrontProductDetail } from '@/lib/types'
import { createTranslator } from '@/i18n'

type ProductPageProps = { params: Promise<{ handle: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }

const RELATED_PRODUCTS = 4
const GALLERY_PHOTO_WIDTH = 1600
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function loadProduct({ params, searchParams }: ProductPageProps): Promise<StorefrontProductDetail> {
  const { handle } = await params
  const requested = (await searchParams).variantId
  const variantId = typeof requested === 'string' && UUID.test(requested) ? requested : null
  try {
    return await getProductDetail(handle, variantId)
  } catch (error) {
    if (isStorefrontApiError(error) && (error.status === 404 || error.status === 400)) notFound()
    throw error
  }
}

export async function generateMetadata(props: ProductPageProps): Promise<Metadata> {
  try {
    const product = await loadProduct(props)
    return {
      title: product.seo.title ?? product.title,
      description: product.seo.description ?? product.subtitle ?? undefined,
      alternates: product.seo.canonicalUrl ? { canonical: product.seo.canonicalUrl } : undefined,
    }
  } catch {
    return {}
  }
}

export default async function ProductPage(props: ProductPageProps) {
  const [product, context] = await Promise.all([loadProduct(props), getStorefrontContext()])
  const t = createTranslator(context.effectiveLocale)
  const canNotifyAboutStock = context.capabilities?.stockNotifications === true
  const privacyPage = canNotifyAboutStock ? findPrivacyPage(await getContentPages()) : null
  const environment = readEnvironment()
  const images = product.media.flatMap((entry, index) => {
    if (entry.kind === 'video') {
      const url = resolveMediaUrl(entry.url, environment)
      return url ? [{ url, alt: entry.alt ?? t('product.video', { name: product.title }), kind: 'video' as const, posterUrl: resolveMediaUrl(entry.posterUrl ?? null, environment, GALLERY_PHOTO_WIDTH) }] : []
    }
    const url = resolveMediaUrl(entry.url, environment, GALLERY_PHOTO_WIDTH)
    return url ? [{ url, alt: entry.alt ?? (index === 0 ? product.title : '') }] : []
  })
  const breadcrumb = [
    { label: t('nav.home'), href: '/' },
    ...product.breadcrumb.map((entry) => (entry.slug ? { label: entry.name, href: `/categories/${entry.slug}` } : { label: entry.name })),
    { label: product.title },
  ]
  return (
    <>
      <div className="grid lg:grid-cols-[2fr_1fr] lg:items-start 2xl:pl-sf-gutter-md 2xl:pt-10">
        <ProductGallery
          images={images}
          label={t('product.photos')}
          highlights={readHighlights(product)}
          actions={(
            <>
              <FavouriteButton productKey={favouriteKey(product)} name={product.title} />
              <ShareButton name={product.title} />
            </>
          )}
        />
        <div className="px-sf-gutter-sm py-6 sm:px-sf-gutter-md lg:sticky lg:top-18 lg:p-10 2xl:pt-0">
          <BuyBox product={product} breadcrumb={breadcrumb} canNotifyAboutStock={canNotifyAboutStock} privacyPage={privacyPage} />
        </div>
      </div>
      {product.relatedProducts.length ? (
        <section aria-label={t('product.related')} className="pb-12 pt-2 lg:pt-4">
          <SectionHeader title={t('product.related')} />
          <ProductGrid products={product.relatedProducts.slice(0, RELATED_PRODUCTS)} label={t('product.related')} t={t} />
        </section>
      ) : null}
    </>
  )
}
