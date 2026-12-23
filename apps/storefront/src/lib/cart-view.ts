import { resolveMediaUrl, type StorefrontEnvironment } from './api-core'
import { formatMoney } from './money'
import { resolveQuantityLimits, type QuantityLimits } from './product-detail'
import { productHref } from './product'
import type { CartLine, CartView, StorefrontProductDetail } from './types'

export type CartLineModel = {
  id: string
  name: string
  href: string | null
  imageUrl: string | null
  variantText: string | null
  quantity: number
  total: string
  unavailable: boolean
  limits: QuantityLimits
}

const DEFAULT_LIMITS: QuantityLimits = { min: 1, step: 1, max: null }

function variantText(line: CartLine, product: StorefrontProductDetail | null): string | null {
  const values = line.optionValues
  if (!values) return null
  const labels = Object.entries(values).map(([optionCode, choiceCode]) => {
    const option = product?.optionSchema?.options.find((entry) => entry.code === optionCode)
    return option?.choices?.find((choice) => choice.code === choiceCode)?.label ?? choiceCode
  })
  return labels.length ? labels.join(', ') : null
}

/** Cart lines carry no media, handle or formatted money, so each is joined with its product detail. */
export function toCartLineModels(cart: CartView, products: Map<string, StorefrontProductDetail>, environment: StorefrontEnvironment, locale: string): CartLineModel[] {
  return cart.lines.map((line) => {
    const product = products.get(line.productId) ?? null
    const total = cart.taxMode === 'net' ? line.lineTotals.netAmount : line.lineTotals.grossAmount
    return {
      id: line.id,
      name: product?.title ?? line.name,
      href: product ? productHref(product) : null,
      imageUrl: resolveMediaUrl(product?.defaultMediaUrl ?? null, environment, 240),
      variantText: variantText(line, product),
      quantity: Number(line.quantity),
      total: formatMoney(total, cart.currencyCode, locale),
      unavailable: !line.availabilityState.canFulfil,
      limits: product ? resolveQuantityLimits(product.quantityRules) : DEFAULT_LIMITS,
    }
  })
}

export type CartSummaryModel = {
  subtotal: string
  discount: string | null
  vat: string
  total: string
  net: boolean
}

export function toCartSummary(cart: CartView, locale: string): CartSummaryModel {
  const money = (amount: number) => formatMoney(amount, cart.currencyCode, locale)
  const net = cart.taxMode === 'net'
  const { totals } = cart
  return {
    subtotal: money(net ? totals.subtotalNetAmount : totals.subtotalGrossAmount),
    discount: totals.discountTotalAmount > 0 ? `−${money(totals.discountTotalAmount)}` : null,
    vat: money(totals.taxTotalAmount),
    total: money(net ? totals.grandTotalNetAmount : totals.grandTotalGrossAmount),
    net,
  }
}
