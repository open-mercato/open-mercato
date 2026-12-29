import Link from 'next/link'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { readEnvironment, resolveMediaUrl } from '@/lib/api-core'
import { productHref } from '@/lib/product'
import type { StorefrontProductListItem } from '@/lib/types'
import type { Translate } from '@/i18n'
import { PAGE_WIDTH } from './page-container'

/**
 * Phones get the photo edge to edge with the title in it. From `lg` up the photo keeps half of the band,
 * because a portrait product photo stretched across a wide screen is cropped to a blur.
 */
export function HomeHero({ product, t }: { product: StorefrontProductListItem; t: Translate }) {
  const mediaUrl = resolveMediaUrl(product.defaultMediaUrl, readEnvironment(), 1600)
  if (!mediaUrl) return null
  return (
    <section aria-labelledby="home-hero-title" className="relative flex h-140 flex-col justify-end bg-primary lg:h-150">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={mediaUrl} alt="" fetchPriority="high" decoding="async" className="absolute inset-0 size-full object-cover lg:left-1/2 lg:w-1/2" />
      <div aria-hidden="true" className="absolute inset-0 bg-linear-to-b from-foreground/45 via-transparent via-30% to-transparent" />
      <div aria-hidden="true" className="absolute inset-0 bg-linear-to-t from-foreground/65 to-transparent to-55% lg:hidden" />
      <div className={`${PAGE_WIDTH} relative`}>
        <div className="flex flex-col items-start gap-5 px-sf-gutter-sm pb-6 text-primary-foreground sm:px-sf-gutter-md lg:w-1/2 lg:pb-10">
          <div className="flex flex-col gap-1.5 lg:gap-2">
            <h2 id="home-hero-title" className="text-sf-display-s lg:text-sf-display-m">{product.title}</h2>
            {product.subtitle ? <p className="text-sf-body text-primary-foreground/80 lg:text-sf-body-lg">{product.subtitle}</p> : null}
          </div>
          <Button asChild size="lg" variant="outline"><Link href={productHref(product)}>{t('home.heroCta')}</Link></Button>
        </div>
      </div>
    </section>
  )
}
