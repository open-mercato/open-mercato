import type { MessageKey } from '@/i18n'
import type { StorefrontPrice, StorefrontProductListItem } from './types'

type TileBadgeVariant = 'sold-out' | 'promo' | 'low-stock' | 'info'

export type ProductBadge =
  | { kind: 'discount'; variant: TileBadgeVariant }
  | { kind: 'availability'; variant: TileBadgeVariant; labelKey: MessageKey }

export function productHref(product: Pick<StorefrontProductListItem, 'id' | 'handle'>): string {
  return `/products/${encodeURIComponent(product.handle ?? product.id)}`
}

/** How far `amount` is below `reference`, in whole percent; null when it is not below. */
export function percentBelow(amount: number, reference: number | null): number | null {
  if (!reference || reference <= 0) return null
  const percent = Math.round((1 - amount / reference) * 100)
  return percent > 0 ? percent : null
}

/** The reduction against the regular price and against the lowest price of the 30 days before it. */
export function priceReductions(price: StorefrontPrice | null): { regular: number | null; lowestPrior: number | null } {
  if (!price?.isPromotion) return { regular: null, lowestPrior: null }
  return { regular: percentBelow(price.amount, price.originalAmount), lowestPrior: percentBelow(price.amount, price.lowestPriorAmount) }
}

export function computeDiscountPercent(product: StorefrontProductListItem): number | null {
  return priceReductions(product.price).regular
}

export function resolveProductBadge(product: StorefrontProductListItem): ProductBadge | null {
  const { state } = product.availability
  if (state === 'out_of_stock') return { kind: 'availability', variant: 'sold-out', labelKey: 'availability.out_of_stock' }
  if (computeDiscountPercent(product) !== null) return { kind: 'discount', variant: 'promo' }
  if (state === 'low_stock') return { kind: 'availability', variant: 'low-stock', labelKey: 'availability.low_stock' }
  if (state === 'preorder') return { kind: 'availability', variant: 'info', labelKey: 'availability.preorder' }
  if (state === 'backorder') return { kind: 'availability', variant: 'info', labelKey: 'availability.backorder' }
  return null
}
