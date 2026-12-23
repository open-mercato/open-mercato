import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { AspectRatio } from '@open-mercato/storefront-ui/primitives/aspect-ratio'
import { Badge } from '@open-mercato/storefront-ui/primitives/badge'
import { VisuallyHidden } from '@open-mercato/storefront-ui/primitives/visually-hidden'
import { readEnvironment, resolveMediaUrl } from '@/lib/api-core'
import { favouriteKey } from '@/lib/favourites'
import { computeDiscountPercent, productHref, resolveProductBadge } from '@/lib/product'
import type { StorefrontProductListItem } from '@/lib/types'
import type { Translate } from '@/i18n'
import { FavouriteButton } from './favourites'
import { TileOptions, TilePhoto, TilePhotoControls, TilePreviewFrame } from './tile-preview'

const EAGER_TILES = 4
const TILE_PHOTO_WIDTH = 800

function TilePrice({ product, t }: { product: StorefrontProductListItem; t: Translate }) {
  const { price, priceRange } = product
  if (!price) return null
  const hasRange = priceRange !== null && priceRange.min !== priceRange.max
  return (
    <p className="flex items-baseline gap-2 text-sf-body">
      {price.isPromotion && price.formattedOriginal ? (
        <>
          <VisuallyHidden>{t('price.sale')}</VisuallyHidden>
          <ins className="text-sf-sale no-underline">{price.formatted}</ins>
          <VisuallyHidden>{t('price.original')}</VisuallyHidden>
          <del className="text-sf-body-sm text-muted-foreground">{price.formattedOriginal}</del>
        </>
      ) : (
        <span>{hasRange ? t('price.from', { price: priceRange.formattedMin }) : price.formatted}</span>
      )}
    </p>
  )
}

export function ProductTile({ product, index, t }: { product: StorefrontProductListItem; index: number; t: Translate }) {
  const href = productHref(product)
  const mediaUrl = resolveMediaUrl(product.defaultMediaUrl, readEnvironment(), TILE_PHOTO_WIDTH)
  const badge = resolveProductBadge(product)
  const soldOut = product.availability.state === 'out_of_stock'
  const eager = index < EAGER_TILES
  const { price } = product
  return (
    <TilePreviewFrame productKey={favouriteKey(product)} className="group/tile flex min-w-0 flex-col">
      <div className="relative">
        <Link href={href} tabIndex={-1} aria-hidden="true" className="group block overflow-hidden">
          <AspectRatio ratio={4 / 5} className="bg-sf-surface">
            <TilePhoto src={mediaUrl} eager={eager} dimmed={soldOut} />
          </AspectRatio>
        </Link>
        <FavouriteButton productKey={favouriteKey(product)} name={product.title} className="absolute right-3 top-3 sm:right-4 sm:top-4" />
        {badge ? (
          <Badge variant={badge.variant} className="pointer-events-none absolute left-sf-gutter-sm top-3 sm:left-sf-gutter-md sm:top-4 2xl:left-4">
            {badge.kind === 'discount' ? `−${computeDiscountPercent(product)}%` : t(badge.labelKey)}
          </Badge>
        ) : null}
        <TilePhotoControls name={product.title} />
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 px-sf-gutter-sm pb-5 pt-3 sm:px-sf-gutter-md lg:pb-3 2xl:px-0 2xl:pb-6">
        <div className="grid min-w-0 gap-x-3 gap-y-0.5">
          <h3 className="truncate text-sf-body">
            <Link href={href} className="rounded-sf-badge outline-none hover:underline focus-visible:shadow-focus">{product.title}</Link>
          </h3>
          {product.subtitle ? <p className="truncate text-sf-body-sm text-muted-foreground">{product.subtitle}</p> : null}
          <TilePrice product={product} t={t} />
        </div>
        {price?.isPromotion && price.formattedLowestPrior ? (
          <p className="text-sf-body-xs text-muted-foreground">{t('price.lowestPrior', { price: price.formattedLowestPrior })}</p>
        ) : null}
        <TileOptions />
      </div>
    </TilePreviewFrame>
  )
}

/**
 * Photos touch and run to the screen edges up to `2xl`. On wider screens the page content is capped,
 * so the grid steps in to the gutter and the tiles get a gap: a photo wider than the title above it reads as a slip.
 */
export function ProductGrid({ products, label, t, idPrefix = 'product', indexOffset = 0 }: { products: StorefrontProductListItem[]; label: string; t: Translate; idPrefix?: string; indexOffset?: number }) {
  return (
    <ul aria-label={label} className="grid grid-cols-2 gap-x-0.5 lg:grid-cols-4 2xl:mx-sf-gutter-md 2xl:gap-x-6">
      {products.map((product, index) => (
        <li key={product.id} id={`${idPrefix}-${indexOffset + index}`} tabIndex={-1} className="min-w-0 outline-none focus-visible:shadow-focus">
          <ProductTile product={product} index={index} t={t} />
        </li>
      ))}
    </ul>
  )
}

export type SectionLink = { href: string; label: string; name: string }

export function SectionHeader({ title, link }: { title: string; link?: SectionLink }) {
  return (
    <div className="flex items-end justify-between gap-4 px-sf-gutter-sm pb-3 pt-8 sm:px-sf-gutter-md lg:pb-5 lg:pt-14">
      <h2 className="text-sf-title">{title}</h2>
      {link ? (
        <Link href={link.href} aria-label={link.name} className="flex shrink-0 items-center gap-1 rounded-sf-badge text-sf-body underline underline-offset-4 outline-none focus-visible:shadow-focus">
          {link.label}
          <ChevronRight aria-hidden="true" className="size-4" />
        </Link>
      ) : null}
    </div>
  )
}
