'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Check } from 'lucide-react'
import { Accordion } from '@open-mercato/storefront-ui/primitives/accordion'
import { Alert } from '@open-mercato/storefront-ui/primitives/alert'
import { Badge } from '@open-mercato/storefront-ui/primitives/badge'
import { Breadcrumbs } from '@open-mercato/storefront-ui/primitives/breadcrumbs'
import { Button } from '@open-mercato/storefront-ui/primitives/button'
import { Input } from '@open-mercato/storefront-ui/primitives/input'
import { RadioGroup } from '@open-mercato/storefront-ui/primitives/radio-group'
import { Toast } from '@open-mercato/storefront-ui/primitives/toast'
import { VisuallyHidden } from '@open-mercato/storefront-ui/primitives/visually-hidden'
import { addToCart, type CartActionFailure } from '@/app/actions/cart'
import { findTier, initialSelection, isChoiceAvailable, resolveQuantityLimits, resolveVariant, selectChoice, selectableOptions, type QuantityLimits } from '@/lib/product-detail'
import type { StorefrontAvailability, StorefrontPrice, StorefrontPriceTier, StorefrontProductDetail } from '@/lib/types'
import type { PageLink } from '@/lib/content-pages'
import type { MessageKey, Translate } from '@/i18n'
import { priceReductions } from '@/lib/product'
import { readAttributes, readRating, readReviews, readSafety } from '@/lib/product-extras'
import { Stars } from './product-rating'
import { ReviewList, SafetyDetails } from './product-sections'
import { StockNotice } from './stock-notice'
import { useLocale, useT } from './translations'

const FAILURE_KEYS: Record<CartActionFailure, MessageKey> = {
  invalid: 'cart.error.unknown',
  unknown: 'cart.error.unknown',
  cart_missing: 'cart.error.unknown',
  cart_changed: 'cart.error.changed',
  cart_locked: 'cart.error.locked',
  cart_busy: 'cart.error.busy',
  code_unavailable: 'cart.error.unknown',
  product_not_priceable: 'cart.error.notPriceable',
  product_unavailable: 'cart.error.unavailable',
  quantity_below_minimum: 'cart.error.quantity',
  quantity_invalid_increment: 'cart.error.quantity',
}

function formatScore(score: number, locale: string): string {
  return new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(score)
}

function formatLineTotal(amount: number, currencyCode: string, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency: currencyCode }).format(amount)
}

/** True once the element has scrolled out of view; used to bring the purchase action back on phones. */
function useOffScreen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [offScreen, setOffScreen] = React.useState(false)
  React.useEffect(() => {
    const element = ref.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setOffScreen(!entry.isIntersecting && entry.boundingClientRect.top < 0))
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return offScreen
}

function Reduction({ percent, t }: { percent: number; t: Translate }) {
  return (
    <span className="text-sf-body-sm text-sf-sale">
      <span aria-hidden="true">{`−${percent}%`}</span>
      <VisuallyHidden>{t('price.reduction', { percent })}</VisuallyHidden>
    </span>
  )
}

function DetailPrice({ price, t }: { price: StorefrontPrice; t: Translate }) {
  const reductions = priceReductions(price)
  return (
    <div className="flex flex-col gap-0.5">
      <p className="flex flex-wrap items-baseline gap-x-2 text-sf-title">
        {price.isPromotion && price.formattedOriginal ? (
          <>
            <VisuallyHidden>{t('price.sale')}</VisuallyHidden>
            <ins className="text-sf-sale no-underline">{price.formatted}</ins>
            <VisuallyHidden>{t('price.original')}</VisuallyHidden>
            <del className="text-sf-body text-muted-foreground">{price.formattedOriginal}</del>
            {reductions.regular ? <Reduction percent={reductions.regular} t={t} /> : null}
          </>
        ) : (
          <span>{price.formatted}</span>
        )}
        {price.displayMode === 'net' ? <span className="text-sf-body-xs text-muted-foreground">{t('price.excludingVat')}</span> : null}
      </p>
      {price.isPromotion && price.formattedLowestPrior ? (
        <p className="flex flex-wrap items-baseline gap-x-2 text-sf-body-xs text-muted-foreground">
          {t('price.lowestPrior', { price: price.formattedLowestPrior })}
          {reductions.lowestPrior ? <Reduction percent={reductions.lowestPrior} t={t} /> : null}
        </p>
      ) : null}
    </div>
  )
}

function TierTable({ tiers, quantity, t }: { tiers: StorefrontPriceTier[]; quantity: number; t: Translate }) {
  const current = findTier(tiers, quantity)
  return (
    <table className="w-full overflow-hidden rounded-sf-field border border-border text-left text-sf-body-sm">
      <caption className="bg-sf-surface px-4 py-3 text-left">{t('product.tiers')}</caption>
      <tbody>
        {tiers.map((tier) => (
          <tr key={tier.minQuantity} className="border-t border-border" aria-current={tier === current ? 'true' : undefined}>
            <th scope="row" className="px-4 py-3 font-normal">
              {tier.maxQuantity === null ? t('product.tierFrom', { min: tier.minQuantity }) : t('product.tierRange', { min: tier.minQuantity, max: tier.maxQuantity })}
            </th>
            <td className="px-2 py-3">{tier === current ? <Badge variant="default">{t('product.tierCurrent')}</Badge> : null}</td>
            <td className="px-4 py-3 text-right tabular-nums">{tier.formatted}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function quantityRuleText(limits: QuantityLimits, t: Translate): string | null {
  if (limits.step > 1 && limits.min > limits.step) return t('product.rule.both', { step: limits.step, min: limits.min })
  if (limits.step > 1) return t('product.rule.step', { step: limits.step })
  if (limits.min > 1) return t('product.rule.min', { min: limits.min })
  return null
}

function availabilityText(availability: StorefrontAvailability, locale: string, t: Translate): string | null {
  if (availability.state === 'not_tracked') return null
  if (availability.state === 'preorder' && availability.releaseAt) {
    return t('availability.releaseAt', { date: new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(availability.releaseAt)) })
  }
  if ((availability.state === 'backorder' || availability.state === 'in_stock') && availability.leadTimeDays) {
    return t('availability.leadTime', { days: availability.leadTimeDays })
  }
  return t(`availability.${availability.state}` as MessageKey)
}

export type BuyBoxProps = {
  product: StorefrontProductDetail
  breadcrumb: Array<{ label: string; href?: string }>
  /** The shop can write to a shopper when a sold-out product returns. */
  canNotifyAboutStock?: boolean
  privacyPage?: PageLink | null
}

export function BuyBox({ product, breadcrumb, canNotifyAboutStock = false, privacyPage = null }: BuyBoxProps) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const { toast } = Toast.useToast()
  const [pending, startTransition] = React.useTransition()

  const options = React.useMemo(() => selectableOptions(product), [product])
  const [selection, setSelection] = React.useState(() => initialSelection(product))
  const variant = resolveVariant(product.variants, options, selection)
  const needsVariant = product.variants.length > 0 && !variant
  const price = variant ? variant.price : product.variants.length ? null : product.price
  const availability = variant?.availability ?? product.availability
  const tiers = variant ? variant.priceTiers : product.priceTiers
  const limits = React.useMemo(() => resolveQuantityLimits(product.quantityRules), [product.quantityRules])
  const [quantity, setQuantity] = React.useState(limits.min)
  const ruleText = quantityRuleText(limits, t)
  const stockText = availabilityText(availability, locale, t)
  const canBuy = !needsVariant && price !== null && availability.canFulfil
  const unavailable = !needsVariant && !availability.canFulfil
  const hasAlternative = product.variants.some((entry) => entry.id !== variant?.id && entry.availability.canFulfil)
  const buttonLabel = needsVariant ? t('product.chooseOptions') : t('cart.add')
  const rating = readRating(product)
  const reviews = readReviews(product)
  const safety = readSafety(product)
  const [section, setSection] = React.useState(product.description ? 'description' : '')
  const reviewsRef = React.useRef<HTMLDivElement>(null)
  const showReviews = () => {
    setSection('reviews')
    reviewsRef.current?.scrollIntoView({ block: 'nearest' })
  }
  const unitAmount = findTier(tiers, quantity)?.amount ?? price?.amount ?? null
  const lineTotal = price && unitAmount !== null && quantity > 1 ? formatLineTotal((Math.round(unitAmount * 100) / 100) * quantity, price.currencyCode, locale) : null
  const addButtonRef = React.useRef<HTMLButtonElement>(null)
  const buttonOffScreen = useOffScreen(addButtonRef)

  const weightValue = variant?.weightValue ?? product.weightValue
  const weightUnit = variant?.weightUnit ?? product.weightUnit
  const detailRows = [
    { label: t('product.sku'), value: variant?.sku ?? product.sku },
    { label: t('product.weight'), value: weightValue ? `${weightValue} ${weightUnit ?? ''}`.trim() : null },
    ...readAttributes(product),
  ].filter((row): row is { label: string; value: string } => Boolean(row.value))

  const add = () => {
    startTransition(async () => {
      const result = await addToCart({ productId: product.id, variantId: variant?.id ?? null, quantity })
      if (result.ok) {
        toast({ title: t('cart.added', { name: product.title }), status: 'success', action: { label: t('cart.view'), onClick: () => router.push('/cart') } })
        router.refresh()
        return
      }
      const nearest = result.nearestValid ? Number(result.nearestValid) : Number.NaN
      if (Number.isFinite(nearest) && nearest > 0) setQuantity(nearest)
      toast({ title: t(FAILURE_KEYS[result.reason]), status: 'error' })
    })
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        {breadcrumb.length > 1 ? <Breadcrumbs label={t('nav.breadcrumb')} backLabel={t('nav.backTo')} items={breadcrumb} showCurrent={false} linkComponent={Link} /> : null}
        {product.brand?.name ? <p className="text-sf-body-sm text-muted-foreground">{product.brand.name}</p> : null}
        <h1 className="text-sf-display-s">{product.title}</h1>
        {product.subtitle ? <p className="text-sf-body lg:text-sf-body-lg text-muted-foreground">{product.subtitle}</p> : null}
        {rating ? (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 text-sf-body-sm">
            <Stars score={rating.average} label={t('product.rating', { value: formatScore(rating.average, locale) })} />
            <span aria-hidden="true">{formatScore(rating.average, locale)}</span>
            {reviews.length ? (
              <Button variant="link" size="sm" className="h-auto px-0" onClick={showReviews}>{t('product.reviews', { count: rating.count })}</Button>
            ) : (
              <span className="text-muted-foreground">{t('product.reviews', { count: rating.count })}</span>
            )}
          </p>
        ) : null}
      </div>
      {price ? <DetailPrice price={price} t={t} /> : null}
      {options.map((option) => (
        <div key={option.code} className="flex flex-col gap-2.5">
          <p className="text-sf-body-sm">
            <span id={`option-${option.code}`}>{option.label}</span>
            {selection[option.code] ? <span aria-hidden="true" className="text-muted-foreground">{`: ${option.choices?.find((choice) => choice.code === selection[option.code])?.label ?? selection[option.code]}`}</span> : null}
          </p>
          <RadioGroup
            variant="chip"
            aria-labelledby={`option-${option.code}`}
            value={selection[option.code] ?? ''}
            onValueChange={(value) => setSelection((current) => selectChoice(product.variants, options, current, option.code, value))}
          >
            {(option.choices ?? []).map((choice) => {
              const soldOut = !isChoiceAvailable(product.variants, options, selection, option.code, choice.code)
              return (
                <RadioGroup.Item
                  key={choice.code}
                  value={choice.code}
                  label={choice.label ?? choice.code}
                  unavailable={soldOut ? (canNotifyAboutStock ? 'selectable' : true) : false}
                  description={soldOut ? t('product.option.unavailable') : undefined}
                />
              )
            })}
          </RadioGroup>
        </div>
      ))}
      {tiers.length > 1 ? <TierTable tiers={tiers} quantity={quantity} t={t} /> : null}
      {ruleText ? <Alert status="neutral">{ruleText}</Alert> : null}
      {unavailable ? (
        <StockNotice productId={product.id} variantId={variant?.id ?? null} canNotify={canNotifyAboutStock} hasAlternative={hasAlternative} privacyPage={privacyPage} />
      ) : (
      <div className="flex gap-2">
        <Input.Stepper
          size="lg"
          value={quantity}
          onValueChange={setQuantity}
          min={limits.min}
          step={limits.step}
          max={limits.max ?? undefined}
          disabled={!canBuy}
          labels={{ decrease: t('cart.quantity.decrease'), increase: t('cart.quantity.increase'), value: t('cart.quantity.label') }}
        />
        <Button ref={addButtonRef} size="lg" className="flex-1" disabled={!canBuy} loading={pending} onClick={add} trailing={canBuy ? lineTotal ?? undefined : undefined}>
          {buttonLabel}
        </Button>
      </div>
      )}
      {stockText && availability.canFulfil ? (
        <p className="flex items-center gap-2 text-sf-body-sm"><Check aria-hidden="true" className="size-4.5 shrink-0" />{stockText}</p>
      ) : null}
      {buttonOffScreen && canBuy ? (
        <div className="fixed inset-x-0 bottom-0 z-sticky flex items-center gap-3 border-t border-border bg-background px-sf-gutter-sm py-3 lg:hidden">
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sf-body">{product.title}</span>
            {price ? <span className="text-sf-body-sm text-muted-foreground">{lineTotal ?? price.formatted}</span> : null}
          </div>
          <Button className="shrink-0" loading={pending} onClick={add}>{buttonLabel}</Button>
        </div>
      ) : null}
      {product.description || detailRows.length || reviews.length || safety ? (
        <Accordion type="single" collapsible value={section} onValueChange={setSection}>
          {product.description ? (
            <Accordion.Item value="description">
              <Accordion.Trigger>{t('product.description')}</Accordion.Trigger>
              <Accordion.Content>
                <div className="flex flex-col gap-3 [&_a]:underline [&_a]:underline-offset-4 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5" dangerouslySetInnerHTML={{ __html: product.description }} />
              </Accordion.Content>
            </Accordion.Item>
          ) : null}
          {detailRows.length ? (
            <Accordion.Item value="details">
              <Accordion.Trigger>{t('product.details')}</Accordion.Trigger>
              <Accordion.Content>
                <dl className="flex flex-col">
                  {detailRows.map((row) => (
                    <div key={row.label} className="flex items-baseline justify-between gap-6 border-b border-border py-2.5 last:border-b-0">
                      <dt className="text-muted-foreground">{row.label}</dt>
                      <dd className="text-right text-foreground">{row.value}</dd>
                    </div>
                  ))}
                </dl>
              </Accordion.Content>
            </Accordion.Item>
          ) : null}
          {reviews.length ? (
            <Accordion.Item ref={reviewsRef} value="reviews" className="scroll-mt-24 lg:scroll-mt-40">
              <Accordion.Trigger>{t('product.reviews', { count: rating?.count ?? reviews.length })}</Accordion.Trigger>
              <Accordion.Content>
                <ReviewList reviews={reviews} locale={locale} t={t} />
              </Accordion.Content>
            </Accordion.Item>
          ) : null}
          {safety ? (
            <Accordion.Item value="safety">
              <Accordion.Trigger>{t('product.safety')}</Accordion.Trigger>
              <Accordion.Content>
                <SafetyDetails safety={safety} t={t} />
              </Accordion.Content>
            </Accordion.Item>
          ) : null}
        </Accordion>
      ) : null}
    </div>
  )
}
