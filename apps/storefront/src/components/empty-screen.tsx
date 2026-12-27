import Link from 'next/link'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import type { StorefrontProductListItem } from '@/lib/types'
import type { Translate } from '@/i18n'
import { ProductGrid, SectionHeader } from './product-tile'

/**
 * A screen with nothing of its own to show (empty cart, no favourites, unknown address) still has to sell:
 * one line saying what happened, one way back into the catalogue, then products to pick up from.
 */
export function EmptyScreen({ title, state, action, products, t }: {
  title: string
  state?: string
  action: { href: string; label: string }
  products: StorefrontProductListItem[]
  t: Translate
}) {
  return (
    <div className="pb-12">
      <section className="flex flex-col items-start gap-4 px-sf-gutter-sm pt-5 sm:px-sf-gutter-md lg:pt-6">
        <h1 className={state ? 'text-sf-display-s' : 'text-sf-title lg:text-sf-display-s'}>{title}</h1>
        {state ? <p className="text-sf-title">{state}</p> : null}
        <Button asChild size="lg"><Link href={action.href}>{action.label}</Link></Button>
      </section>
      {products.length ? (
        <section aria-label={t('listing.more')}>
          <SectionHeader title={t('listing.more')} />
          <ProductGrid products={products} label={t('listing.more')} t={t} />
        </section>
      ) : null}
    </div>
  )
}
