import { asValue, type AwilixContainer } from 'awilix'
import { isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { absMoney, createMoney, isZeroMoney, minMoney, sumMoney, type Money } from '@open-mercato/shared/lib/money'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('checkout')

/** The slice of `promotions`' `EvaluateInput` checkout sends, declared locally (D-R5-18, no package dependency). */
export type DeliveryPromotionItem = {
  lineId: string
  productId: string
  variantId: string | null
  quantity: string
  unitPriceNet: string
  unitPriceGross: string
  priceIsPromotional: boolean
}

export type DeliveryPromotionBuyer = { customerId: string | null; customerIds: string[]; customerGroupIds: string[] }

export type DeliveryPromotionCode = { id: string; type: 'static' | 'dynamic' }

export type DeliveryPromotionContext = {
  items: DeliveryPromotionItem[]
  buyer: DeliveryPromotionBuyer
  codes: DeliveryPromotionCode[]
}

type DeliveryPromotionEffect = { type: string; deliveryMethodCode?: unknown; amountGross?: unknown }

/** One `promotions` `AppliedPromotion` as `evaluate` answers it; `promotions.usage.register` takes it as is. */
export type CheckoutPromotionsStatus = 'evaluated' | 'unavailable' | 'failed'


export type EvaluatedPromotion = { promotionId: string; promotionName: string; effects: Array<Record<string, unknown> & { type: string }> }

type DeliveryPromotionsService = {
  evaluate(input: {
    items: DeliveryPromotionItem[]
    currency: string
    evaluatedAt: string
    buyer: DeliveryPromotionBuyer
    customerOrderCount: number | null
    cartWeight: string | null
    codes: DeliveryPromotionCode[]
    deliveryMethodCode: string
    deliveryCost: Money
  }): Promise<{ appliedPromotions: Array<{ promotionId: string; promotionName?: string; effects: DeliveryPromotionEffect[] }> }>
}

export type DeliveryEvaluationScope = { tenantId: string; organizationId: string; sessionId: string }

export type DeliveryDiscountEvaluation = { promotionIds: string[]; amountGross: Money }

export type DeliveryDiscountInput = {
  scope: DeliveryEvaluationScope
  promotion: DeliveryPromotionContext
  deliveryMethodCode: string
  deliveryCostGross: Money
  evaluatedAt: string
}

function readDiscountMagnitude(effect: DeliveryPromotionEffect, deliveryCostGross: Money): Money | null {
  if (typeof effect.amountGross !== 'string' || !isDecimalInput(effect.amountGross)) return null
  return absMoney(createMoney(effect.amountGross, deliveryCostGross.currency))
}

/**
 * §5.4 / §7.5 (D-CH4-3): one `promotionsService.evaluate` with the delivery context. It yields
 * the `DELIVERY_DISCOUNT` of the selected method, as a non-negative gross magnitude no larger
 * than the gross delivery cost, and every applied promotion with its effects, which submit
 * registers as usage. `promotionsService` reads its tenant scope from `auth`, so it is resolved
 * from a child scope that carries the buyer's tenant and organization; the request container
 * never gains an `auth` registration. Without `promotions` the status is `unavailable`; a failed
 * evaluation (reported) is `failed` with no discount, so no discount is shown rather than one
 * that was never evaluated.
 */
export async function evaluateCheckoutPromotions(
  container: AwilixContainer,
  input: DeliveryDiscountInput,
): Promise<{ deliveryDiscount: DeliveryDiscountEvaluation | null; appliedPromotions: EvaluatedPromotion[]; status: CheckoutPromotionsStatus }> {
  const { scope, promotion, deliveryMethodCode, deliveryCostGross } = input
  try {
    const child = container.createScope()
    child.register({ auth: asValue({ tenantId: scope.tenantId, orgId: scope.organizationId }) })
    const promotionsService = tryResolve<DeliveryPromotionsService>(child, 'promotionsService')
    if (!promotionsService || typeof promotionsService.evaluate !== 'function') {
      return { deliveryDiscount: null, appliedPromotions: [], status: 'unavailable' }
    }
    const result = await promotionsService.evaluate({
      items: promotion.items,
      currency: deliveryCostGross.currency.code,
      evaluatedAt: input.evaluatedAt,
      buyer: promotion.buyer,
      customerOrderCount: null,
      cartWeight: null,
      codes: promotion.codes,
      deliveryMethodCode,
      deliveryCost: deliveryCostGross,
    })
    const appliedPromotions: EvaluatedPromotion[] = []
    const promotionIds: string[] = []
    const amounts: Money[] = []
    for (const applied of result?.appliedPromotions ?? []) {
      appliedPromotions.push({
        promotionId: applied.promotionId,
        promotionName: applied.promotionName ?? '',
        effects: (applied.effects ?? []) as EvaluatedPromotion['effects'],
      })
      for (const effect of applied.effects ?? []) {
        if (effect.type !== 'DELIVERY_DISCOUNT' || effect.deliveryMethodCode !== deliveryMethodCode) continue
        const amount = readDiscountMagnitude(effect, deliveryCostGross)
        if (!amount) continue
        amounts.push(amount)
        if (!promotionIds.includes(applied.promotionId)) promotionIds.push(applied.promotionId)
      }
    }
    if (amounts.length === 0) return { deliveryDiscount: null, appliedPromotions, status: 'evaluated' }
    const amountGross = minMoney(sumMoney(deliveryCostGross.currency, amounts), deliveryCostGross)
    if (isZeroMoney(amountGross)) return { deliveryDiscount: null, appliedPromotions, status: 'evaluated' }
    return { deliveryDiscount: { promotionIds, amountGross }, appliedPromotions, status: 'evaluated' }
  } catch (error) {
    reportTelemetryError(error, {
      module: 'checkout',
      code: 'checkout.delivery_promotion_evaluation_failed',
      attributes: { sessionId: scope.sessionId, deliveryMethodCode },
    })
    logger.warn('[internal] the delivery promotion evaluation failed; no delivery discount is shown', {
      err: error,
      sessionId: scope.sessionId,
    })
    return { deliveryDiscount: null, appliedPromotions: [], status: 'failed' }
  }
}

/** §5.4: the delivery discount of {@link evaluateCheckoutPromotions}, or `null` when none applies. */
export async function evaluateDeliveryDiscount(
  container: AwilixContainer,
  input: DeliveryDiscountInput,
): Promise<DeliveryDiscountEvaluation | null> {
  return (await evaluateCheckoutPromotions(container, input)).deliveryDiscount
}
