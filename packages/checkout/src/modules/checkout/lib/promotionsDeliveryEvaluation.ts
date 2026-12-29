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
  }): Promise<{ appliedPromotions: Array<{ promotionId: string; effects: DeliveryPromotionEffect[] }> }>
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
 * §5.4: the `DELIVERY_DISCOUNT` of the selected method, as a non-negative gross magnitude no larger
 * than the gross delivery cost. `promotionsService` reads its tenant scope from `auth`, so it is
 * resolved from a child scope that carries the buyer's tenant and organization; the request
 * container never gains an `auth` registration. No `promotions`, no matching effect, or a failed
 * evaluation (reported) is `null`: no discount is shown rather than one that was never evaluated.
 * Cart-stage effects are already in the cart totals and are ignored here.
 */
export async function evaluateDeliveryDiscount(
  container: AwilixContainer,
  input: DeliveryDiscountInput,
): Promise<DeliveryDiscountEvaluation | null> {
  const { scope, promotion, deliveryMethodCode, deliveryCostGross } = input
  try {
    const child = container.createScope()
    child.register({ auth: asValue({ tenantId: scope.tenantId, orgId: scope.organizationId }) })
    const promotionsService = tryResolve<DeliveryPromotionsService>(child, 'promotionsService')
    if (!promotionsService || typeof promotionsService.evaluate !== 'function') return null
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
    const promotionIds: string[] = []
    const amounts: Money[] = []
    for (const applied of result?.appliedPromotions ?? []) {
      for (const effect of applied.effects ?? []) {
        if (effect.type !== 'DELIVERY_DISCOUNT' || effect.deliveryMethodCode !== deliveryMethodCode) continue
        const amount = readDiscountMagnitude(effect, deliveryCostGross)
        if (!amount) continue
        amounts.push(amount)
        if (!promotionIds.includes(applied.promotionId)) promotionIds.push(applied.promotionId)
      }
    }
    if (amounts.length === 0) return null
    const amountGross = minMoney(sumMoney(deliveryCostGross.currency, amounts), deliveryCostGross)
    if (isZeroMoney(amountGross)) return null
    return { promotionIds, amountGross }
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
    return null
  }
}
