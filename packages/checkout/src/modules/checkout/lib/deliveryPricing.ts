import type { AwilixContainer } from 'awilix'
import type { SalesAdjustmentDraft, SalesDocumentAmounts, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import type { SalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createMoney, snapshotMoney, zeroMoney, type Currency, type Money } from '@open-mercato/shared/lib/money'
import type { QuotedDeliveryOption } from './deliveryRateQuote'
import {
  evaluateCheckoutPromotions,
  type DeliveryEvaluationScope,
  type CheckoutPromotionsStatus,
  type DeliveryPromotionContext,
  type EvaluatedPromotion,
} from './promotionsDeliveryEvaluation'
import type { ReadableShippingMethod, StoredQuotedTotals, StoredShippingMethod } from './sessionView'

/** `cartService.getCheckoutPricingInput`'s answer (cart §3.1a rev 10.20), declared locally (D-R5-18). */
export type CheckoutPricingInput = {
  lines: Array<{ cartLineId: string; snapshot: SalesLineSnapshot }>
  adjustments: SalesAdjustmentDraft[]
  totals: Record<string, unknown>
  currencyCode: string
  updatedAt: Date | string
  promotion: DeliveryPromotionContext
}

type CheckoutPricingCartService = {
  getCheckoutPricingInput?(input: { cartId: string; tenantId: string; organizationId: string }): Promise<CheckoutPricingInput | null>
}

export type DeliveryPricingScope = DeliveryEvaluationScope

/** The option facts pricing needs: the net rate and the shipping tax rate (§5.3). */
export type PricedDeliveryOption = Pick<QuotedDeliveryOption, 'deliveryMethodCode' | 'cost' | 'taxRate'>

export type DeliveryPrice = {
  /** Gross shipping charge from `sales` (§5.4 `deliveryCost`). */
  costGross: Money
  /** Non-negative magnitude of the delivery promotion, zero when none applies. */
  deliveryDiscount: Money
  appliedPromotionIds: string[]
  /** §4.1 `quoted_totals`; `null` without the cart's pricing input. */
  quotedTotals: StoredQuotedTotals | null
  /** The `shipping` adjustment draft and, when a discount applies, the delivery-discount draft. */
  shippingAdjustment: SalesAdjustmentDraft
  deliveryDiscountAdjustment: SalesAdjustmentDraft | null
  /** `sales`' totals over the cart's lines and adjustments plus both drafts; `null` without the pricing input. */
  documentTotals: SalesDocumentAmounts | null
  /** Every promotion the delivery-context evaluation applied (D-CH4-3), and how the evaluation went. */
  appliedPromotions: EvaluatedPromotion[]
  promotionsStatus: CheckoutPromotionsStatus | null
}

const DELIVERY_DISCOUNT_ADJUSTMENT_CODE = 'delivery_discount'

/** The cart's pricing input, or `null` when `cart` (or a replacement without the read) does not offer it. */
export async function loadPricingInput(
  container: SoftResolver,
  scope: { tenantId: string; organizationId: string },
  cartId: string,
): Promise<CheckoutPricingInput | null> {
  const cartService = tryResolve<CheckoutPricingCartService>(container, 'cartService')
  if (!cartService || typeof cartService.getCheckoutPricingInput !== 'function') return null
  return (await cartService.getCheckoutPricingInput({ cartId, tenantId: scope.tenantId, organizationId: scope.organizationId })) ?? null
}

function resolveSalesCalculation(container: SoftResolver): SalesCalculationService {
  const service = tryResolve<SalesCalculationService>(container, 'salesCalculationService')
  if (!service || typeof service.calculateDocumentTotals !== 'function') {
    throw new CrudHttpError(503, {
      error: '[internal] salesCalculationService is not available',
      code: 'checkout_sessions_unavailable',
    })
  }
  return service
}

function readExactAmount(totals: Partial<SalesDocumentAmounts> | Record<string, unknown>, field: string): string | null {
  const record = totals as Record<string, unknown>
  const exact = record[`${field}Exact`]
  if (typeof exact === 'string' && isDecimalInput(exact)) return exact
  const value = record[field]
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && isDecimalInput(value)) return value
  return null
}

function taxMetadata(taxRate: string | null): Record<string, unknown> | null {
  return taxRate === null ? null : { taxRate }
}

function nextPosition(adjustments: SalesAdjustmentDraft[]): number {
  return adjustments.reduce((max, adjustment) => Math.max(max, adjustment.position ?? 0), 0) + 1
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

function totalsContext(scope: DeliveryPricingScope, currency: Currency) {
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    currencyCode: currency.code,
    amountDecimalPlaces: currency.decimalPlaces,
    metadata: { source: 'checkout', checkoutSessionId: scope.sessionId },
  }
}

/**
 * §5.3/§5.4/§4.1: every amount of one delivery option, computed by `sales` and `promotions`.
 * The shipping charge is a `kind: 'shipping'` adjustment with the net rate and the shipping tax
 * rate, so `sales` derives its gross; that gross is the promotions `deliveryCost`; the discount
 * goes back to `sales` as a `kind: 'discount'` adjustment with only its gross and the same tax
 * rate (#8425). The payable is `sales`' grand total gross over the cart's own lines and
 * adjustments plus both. Checkout adds nothing up (§7.2 "Money"); submit reuses this function.
 */
export async function priceDelivery(
  container: AwilixContainer,
  input: {
    pricingInput: CheckoutPricingInput | null
    option: PricedDeliveryOption
    currency: Currency
    scope: DeliveryPricingScope
    now?: Date
  },
): Promise<DeliveryPrice> {
  const { pricingInput, option, currency, scope } = input
  const now = input.now ?? new Date()
  const sales = resolveSalesCalculation(container)
  const metadata = taxMetadata(option.taxRate)
  const baseAdjustments = pricingInput?.adjustments ?? []
  const shippingAdjustment: SalesAdjustmentDraft = {
    scope: 'order',
    kind: 'shipping',
    code: option.deliveryMethodCode,
    amountNetExact: option.cost.amount.toFixed(),
    currencyCode: currency.code,
    metadata,
    position: nextPosition(baseAdjustments),
  }
  const shipping = await sales.calculateDocumentTotals({
    documentKind: 'order',
    lines: [],
    adjustments: [shippingAdjustment],
    context: totalsContext(scope, currency),
  })
  const costGross = createMoney(readExactAmount(shipping.totals, 'shippingGrossAmount') ?? option.cost.amount.toFixed(), currency)

  if (!pricingInput) {
    return {
      costGross,
      deliveryDiscount: zeroMoney(currency),
      appliedPromotionIds: [],
      quotedTotals: null,
      shippingAdjustment,
      deliveryDiscountAdjustment: null,
      documentTotals: null,
      appliedPromotions: [],
      promotionsStatus: null,
    }
  }

  const evaluatedAt = now.toISOString()
  const evaluation = await evaluateCheckoutPromotions(container, {
    scope,
    promotion: pricingInput.promotion,
    deliveryMethodCode: option.deliveryMethodCode,
    deliveryCostGross: costGross,
    evaluatedAt,
  })
  const discount = evaluation.deliveryDiscount
  const deliveryDiscount = discount?.amountGross ?? zeroMoney(currency)
  const appliedPromotionIds = discount?.promotionIds ?? []
  const adjustments: SalesAdjustmentDraft[] = [...baseAdjustments, shippingAdjustment]
  let deliveryDiscountAdjustment: SalesAdjustmentDraft | null = null
  if (discount) {
    deliveryDiscountAdjustment = {
      scope: 'order',
      kind: 'discount',
      code: DELIVERY_DISCOUNT_ADJUSTMENT_CODE,
      promotionId: appliedPromotionIds[0] ?? null,
      amountGrossExact: deliveryDiscount.amount.toFixed(),
      currencyCode: currency.code,
      metadata,
      position: (shippingAdjustment.position ?? 0) + 1,
    }
    adjustments.push(deliveryDiscountAdjustment)
  }
  const document = await sales.calculateDocumentTotals({
    documentKind: 'order',
    lines: pricingInput.lines.map((line) => line.snapshot),
    adjustments,
    context: totalsContext(scope, currency),
  })
  const goodsGross = createMoney(readExactAmount(pricingInput.totals, 'grandTotalGrossAmount') ?? '0', currency)
  const payableGross = createMoney(readExactAmount(document.totals, 'grandTotalGrossAmount') ?? '0', currency)

  return {
    costGross,
    deliveryDiscount,
    appliedPromotionIds,
    quotedTotals: {
      goodsGross: snapshotMoney(goodsGross),
      deliveryCost: snapshotMoney(costGross),
      deliveryDiscount: snapshotMoney(deliveryDiscount),
      payableGross: snapshotMoney(payableGross),
      currencyCode: currency.code,
      appliedPromotionIds,
      cartUpdatedAt: toIso(pricingInput.updatedAt),
      evaluatedAt,
    },
    shippingAdjustment,
    deliveryDiscountAdjustment,
    documentTotals: document.totals,
    appliedPromotions: evaluation.appliedPromotions,
    promotionsStatus: evaluation.status,
  }
}

/** The stored `shipping_method` (§4.1) for a selected option; the label is the one the buyer was shown. */
export function toStoredShippingMethod(
  option: QuotedDeliveryOption,
  label: string,
  quotedAt: Date,
): StoredShippingMethod {
  return {
    deliveryMethodCode: option.deliveryMethodCode,
    providerKey: option.providerKey,
    serviceCode: option.serviceCode,
    label,
    cost: snapshotMoney(option.cost),
    estimatedDays: option.estimatedDays,
    quotedAt: quotedAt.toISOString(),
    source: option.source,
    taxRate: option.taxRate,
  }
}

/** The stored method as a pricing option again, for the review-entry re-pricing (§5.2). */
export function toPricedOption(stored: ReadableShippingMethod, currency: Currency): PricedDeliveryOption {
  return {
    deliveryMethodCode: stored.deliveryMethodCode,
    cost: createMoney(typeof stored.cost === 'string' ? stored.cost : stored.cost.amount, currency),
    taxRate: stored.taxRate,
  }
}
