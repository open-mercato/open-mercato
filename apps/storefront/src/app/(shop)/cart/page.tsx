import type { Metadata } from 'next'
import Link from 'next/link'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { Separator } from '@open-mercato/storefront-ui/primitives/separator'
import { CartLines, PromoCode } from '@/components/cart-lines'
import { EmptyScreen } from '@/components/empty-screen'
import { PageContainer } from '@/components/page-container'
import { getProductDetail, getStorefrontContext } from '@/lib/api'
import { readEnvironment } from '@/lib/api-core'
import { readCart } from '@/lib/cart'
import { toCartLineModels, toCartSummary } from '@/lib/cart-view'
import { loadSuggestedProducts } from '@/lib/load-listing'
import type { StorefrontProductDetail } from '@/lib/types'
import { titledMetadata } from '@/lib/page-metadata'
import { createTranslator } from '@/i18n'

export function generateMetadata(): Promise<Metadata> {
  return titledMetadata((t) => t('cart.title'), { robots: { index: false, follow: false } })
}

async function loadProducts(productIds: string[]): Promise<Map<string, StorefrontProductDetail>> {
  const entries = await Promise.all(
    [...new Set(productIds)].map(async (productId) => [productId, await getProductDetail(productId).catch(() => null)] as const),
  )
  return new Map(entries.flatMap(([productId, product]) => (product ? [[productId, product] as const] : [])))
}

export default async function CartPage() {
  const [context, envelope] = await Promise.all([getStorefrontContext(), readCart()])
  const t = createTranslator(context.effectiveLocale)
  const cart = envelope?.cart ?? null

  if (!cart || cart.lines.length === 0) {
    return <EmptyScreen title={t('cart.empty')} action={{ href: '/products', label: t('cart.continue') }} products={await loadSuggestedProducts()} t={t} />
  }

  const locale = context.effectiveLocale
  const products = await loadProducts(cart.lines.map((line) => line.productId))
  const lines = toCartLineModels(cart, products, readEnvironment(), locale)
  const summary = toCartSummary(cart, locale)
  const applied = cart.promotions
    .filter((promotion) => promotion.code)
    .map((promotion) => ({ promotionId: promotion.promotionId, code: promotion.code ?? '', label: `${promotion.code}, ${promotion.promotionName}` }))
  const count = cart.itemCount === 1 ? t('cart.countOne') : t('cart.count', { count: cart.itemCount })

  return (
    <PageContainer width="content" className="flex flex-col gap-6 pb-16 pt-6 lg:gap-8 lg:pt-10">
      <div className="flex items-baseline gap-4">
        <h1 className="text-sf-display-s">{t('cart.title')}</h1>
        <p aria-live="polite" className="text-sf-body text-muted-foreground">{count}</p>
      </div>
      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_24rem] lg:gap-16">
        <div className="flex flex-col gap-5">
          <CartLines lines={lines} updatedAt={cart.updatedAt} label={t('cart.title')} />
        </div>
        <section aria-labelledby="cart-summary" className="flex flex-col gap-4 rounded-sf-sheet bg-sf-surface p-7 lg:sticky lg:top-24 lg:self-start">
          <h2 id="cart-summary" className="text-sf-title-sm">{t('cart.summary')}</h2>
          {summary.discount || summary.net ? (
            <>
              <dl className="flex flex-col gap-2.5 text-sf-body-sm">
                {summary.discount ? <div className="flex justify-between"><dt className="text-muted-foreground">{t('cart.subtotal')}</dt><dd className="tabular-nums">{summary.subtotal}</dd></div> : null}
                {summary.discount ? <div className="flex justify-between"><dt className="text-muted-foreground">{t('cart.discount')}</dt><dd className="tabular-nums text-sf-sale">{summary.discount}</dd></div> : null}
                {summary.net ? <div className="flex justify-between"><dt className="text-muted-foreground">{t('cart.vat')}</dt><dd className="tabular-nums">{summary.vat}</dd></div> : null}
              </dl>
              <Separator />
            </>
          ) : null}
          <div className="flex items-baseline justify-between">
            <span className="text-sf-body">{summary.net ? t('cart.totalNet') : t('cart.total')}</span>
            <span className="text-sf-title tabular-nums">{summary.total}</span>
          </div>
          {summary.net ? null : <p className="-mt-2 text-sf-body-xs text-muted-foreground">{t('cart.includingVat', { amount: summary.vat })}</p>}
          <PromoCode applied={applied} updatedAt={cart.updatedAt} />
          <Button size="lg" fullWidth disabled aria-describedby="checkout-status">{t('cart.checkout')}</Button>
          <p id="checkout-status" className="text-sf-body-xs text-muted-foreground">{t('cart.checkoutUnavailable')}</p>
        </section>
      </div>
    </PageContainer>
  )
}
