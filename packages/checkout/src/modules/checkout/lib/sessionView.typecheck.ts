import type { CheckoutQuotedTotals, CheckoutShippingMethodSnapshot } from './sessionView'

type LegacyShippingMethod = Omit<CheckoutShippingMethodSnapshot, 'cost' | 'costMoney'> & { cost: string }
type LegacyQuotedTotals = Omit<CheckoutQuotedTotals, 'goodsGross' | 'deliveryCost' | 'deliveryDiscount' | 'payableGross' | 'goodsGrossMoney' | 'deliveryCostMoney' | 'deliveryDiscountMoney' | 'payableGrossMoney'> & {
  goodsGross: string
  deliveryCost: string
  deliveryDiscount: string
  payableGross: string
}

function consumeLegacyShippingMethod(legacy: LegacyShippingMethod): string {
  const current: CheckoutShippingMethodSnapshot = legacy
  return current.cost
}

function consumeLegacyQuotedTotals(legacy: LegacyQuotedTotals): string {
  const current: CheckoutQuotedTotals = legacy
  return current.payableGross
}

void consumeLegacyShippingMethod
void consumeLegacyQuotedTotals
