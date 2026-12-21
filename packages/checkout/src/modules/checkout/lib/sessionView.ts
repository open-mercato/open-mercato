import type { CheckoutSession, CheckoutSessionStatus, CheckoutSessionStep } from '../data/entities'
import type { CheckoutSessionAddress } from '../data/validators'
import { availableTransitions, completedSteps, requiredSteps } from './sessionSteps'

export type CheckoutShippingMethodSnapshot = {
  deliveryMethodCode: string
  providerKey: string | null
  serviceCode: string | null
  label: string
  cost: string
  currencyCode: string
  estimatedDays: number | null
  quotedAt: string
  source: 'carrier' | 'flat_rate'
}

export type CheckoutQuotedTotals = {
  goodsGross: string
  deliveryCost: string
  deliveryDiscount: string
  payableGross: string
  currencyCode: string
  appliedPromotionIds: string[]
  cartUpdatedAt: string
  evaluatedAt: string
}

/** §9.3 `CheckoutSessionView`: never `token_hash`, reservation or idempotency keys, `payment_intent_ref`, `failure_detail`. */
export type CheckoutSessionView = {
  id: string
  status: CheckoutSessionStatus
  step: CheckoutSessionStep
  channel: string
  cartId: string
  storeId: string | null
  linkId: string | null
  currencyCode: string
  locale: string | null
  customerId: string | null
  customerUserId: string | null
  email: string | null
  phone: string | null
  shippingAddress: CheckoutSessionAddress | null
  billingAddress: CheckoutSessionAddress | null
  billingSameAsShipping: boolean
  shippingMethod: CheckoutShippingMethodSnapshot | null
  quotedTotals: CheckoutQuotedTotals | null
  paymentMethodCode: string | null
  purchaseOrderNumber: string | null
  requiredSteps: CheckoutSessionStep[]
  completedSteps: CheckoutSessionStep[]
  availableTransitions: CheckoutSessionStep[]
  invalidation: { reason: 'address_changed' | 'cart_changed' } | null
  submitAttempt: number
  submitProgress: string | null
  outcomeKind: 'order' | 'quote' | null
  salesOrderId: string | null
  salesQuoteId: string | null
  failureCode: string | null
  termsAcceptedAt: string | null
  consentFlags: Record<string, boolean> | null
  expiresAt: string
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

/** PII (e-mail, phone, both addresses) only for the buyer's own session or a `checkout.viewPii` caller. */
export function toCheckoutSessionView(
  session: CheckoutSession,
  options: { includePii: boolean },
): CheckoutSessionView {
  const { includePii } = options
  return {
    id: session.id,
    status: session.status,
    step: session.step,
    channel: session.channel,
    cartId: session.cartId,
    storeId: session.storeId ?? null,
    linkId: session.linkId ?? null,
    currencyCode: session.currencyCode,
    locale: session.locale ?? null,
    customerId: session.customerId ?? null,
    customerUserId: session.customerUserId ?? null,
    email: includePii ? session.email ?? null : null,
    phone: includePii ? session.phone ?? null : null,
    shippingAddress: includePii ? (session.shippingAddress as CheckoutSessionAddress | null | undefined) ?? null : null,
    billingAddress: includePii ? (session.billingAddress as CheckoutSessionAddress | null | undefined) ?? null : null,
    billingSameAsShipping: session.billingSameAsShipping,
    shippingMethod: (session.shippingMethod as CheckoutShippingMethodSnapshot | null | undefined) ?? null,
    quotedTotals: (session.quotedTotals as CheckoutQuotedTotals | null | undefined) ?? null,
    paymentMethodCode: session.paymentMethodCode ?? null,
    purchaseOrderNumber: session.purchaseOrderNumber ?? null,
    requiredSteps: requiredSteps(),
    completedSteps: completedSteps(session),
    availableTransitions: availableTransitions(session),
    invalidation: null,
    submitAttempt: session.submitAttempt,
    submitProgress: session.submitProgress ?? null,
    outcomeKind: session.outcomeKind ?? null,
    salesOrderId: session.salesOrderId ?? null,
    salesQuoteId: session.salesQuoteId ?? null,
    failureCode: session.failureCode ?? null,
    termsAcceptedAt: toIso(session.termsAcceptedAt),
    consentFlags: session.consentFlags ?? null,
    expiresAt: toIso(session.expiresAt) ?? '',
    completedAt: toIso(session.completedAt),
    createdAt: toIso(session.createdAt) ?? '',
    updatedAt: toIso(session.updatedAt) ?? '',
  }
}
