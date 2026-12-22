import { z } from 'zod'
import { isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { moneySnapshotSchema, restoreMoney, serializeMoney, type MoneyInput, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import type { CheckoutSession, CheckoutSessionInvalidationReason, CheckoutSessionStatus, CheckoutSessionStep } from '../data/entities'
import type { CheckoutSessionAddress } from '../data/validators'
import { availableTransitions, completedSteps, requiredSteps } from './sessionSteps'

/** The stored `shipping_method` (§4.1): net `cost` as a `MoneySnapshot`; `taxRate` is kept for re-pricing and never shown. */
export const storedShippingMethodSchema = z.object({
  deliveryMethodCode: z.string().min(1),
  providerKey: z.string().nullable(),
  serviceCode: z.string().nullable(),
  label: z.string(),
  cost: moneySnapshotSchema,
  estimatedDays: z.number().nullable(),
  quotedAt: z.string(),
  source: z.enum(['carrier', 'flat_rate']),
  taxRate: z.string().nullable(),
})

export type StoredShippingMethod = z.infer<typeof storedShippingMethodSchema>

/** The stored `quoted_totals` (§4.1): every amount a `MoneySnapshot` computed by `sales` or `promotions`. */
export const storedQuotedTotalsSchema = z.object({
  goodsGross: moneySnapshotSchema,
  deliveryCost: moneySnapshotSchema,
  deliveryDiscount: moneySnapshotSchema,
  payableGross: moneySnapshotSchema,
  currencyCode: z.string(),
  appliedPromotionIds: z.array(z.string()),
  cartUpdatedAt: z.string(),
  evaluatedAt: z.string(),
})

export type StoredQuotedTotals = z.infer<typeof storedQuotedTotalsSchema>

const legacyAmountSchema = z.string().refine(isDecimalInput)
const legacyShippingMethodSchema = storedShippingMethodSchema.extend({
  cost: legacyAmountSchema,
  currencyCode: z.string().min(1),
  taxRate: z.string().nullable().default(null),
})
const legacyQuotedTotalsSchema = storedQuotedTotalsSchema.extend({
  goodsGross: legacyAmountSchema,
  deliveryCost: legacyAmountSchema,
  deliveryDiscount: legacyAmountSchema,
  payableGross: legacyAmountSchema,
})

export type ReadableShippingMethod = StoredShippingMethod | z.infer<typeof legacyShippingMethodSchema>
export type ReadableQuotedTotals = StoredQuotedTotals | z.infer<typeof legacyQuotedTotalsSchema>

export function readStoredShippingMethod(value: unknown): ReadableShippingMethod | null {
  const parsed = z.union([storedShippingMethodSchema, legacyShippingMethodSchema]).safeParse(value)
  return parsed.success ? parsed.data : null
}

export function readStoredQuotedTotals(value: unknown): ReadableQuotedTotals | null {
  const parsed = z.union([storedQuotedTotalsSchema, legacyQuotedTotalsSchema]).safeParse(value)
  return parsed.success ? parsed.data : null
}

export type CheckoutShippingMethodSnapshot = {
  deliveryMethodCode: string
  providerKey: string | null
  serviceCode: string | null
  label: string
  /** @deprecated Use costMoney; earliest-removal=0.13.0. */
  cost: string
  costMoney?: MoneyInput
  currencyCode: string
  estimatedDays: number | null
  quotedAt: string
  source: 'carrier' | 'flat_rate'
}

export type CheckoutQuotedTotals = {
  /** @deprecated Use goodsGrossMoney; earliest-removal=0.13.0. */
  goodsGross: string
  goodsGrossMoney?: MoneyInput
  /** @deprecated Use deliveryCostMoney; earliest-removal=0.13.0. */
  deliveryCost: string
  deliveryCostMoney?: MoneyInput
  /** @deprecated Use deliveryDiscountMoney; earliest-removal=0.13.0. */
  deliveryDiscount: string
  deliveryDiscountMoney?: MoneyInput
  /** @deprecated Use payableGrossMoney; earliest-removal=0.13.0. */
  payableGross: string
  payableGrossMoney?: MoneyInput
  currencyCode: string
  appliedPromotionIds: string[]
  cartUpdatedAt: string
  evaluatedAt: string
}

function serializeSnapshot(snapshot: MoneySnapshot): MoneyInput {
  return serializeMoney(restoreMoney(snapshot))
}

function toShippingMethodView(value: unknown): CheckoutShippingMethodSnapshot | null {
  const stored = readStoredShippingMethod(value)
  if (!stored) return null
  return {
    deliveryMethodCode: stored.deliveryMethodCode,
    providerKey: stored.providerKey,
    serviceCode: stored.serviceCode,
    label: stored.label,
    cost: typeof stored.cost === 'string' ? stored.cost : serializeSnapshot(stored.cost).amount,
    ...(typeof stored.cost === 'string' ? {} : { costMoney: serializeSnapshot(stored.cost) }),
    currencyCode: 'currencyCode' in stored ? stored.currencyCode : stored.cost.currencyCode,
    estimatedDays: stored.estimatedDays,
    quotedAt: stored.quotedAt,
    source: stored.source,
  }
}

function toQuotedTotalsView(value: unknown): CheckoutQuotedTotals | null {
  const stored = readStoredQuotedTotals(value)
  if (!stored) return null
  return {
    goodsGross: typeof stored.goodsGross === 'string' ? stored.goodsGross : serializeSnapshot(stored.goodsGross).amount,
    ...(typeof stored.goodsGross === 'string' ? {} : { goodsGrossMoney: serializeSnapshot(stored.goodsGross) }),
    deliveryCost: typeof stored.deliveryCost === 'string' ? stored.deliveryCost : serializeSnapshot(stored.deliveryCost).amount,
    ...(typeof stored.deliveryCost === 'string' ? {} : { deliveryCostMoney: serializeSnapshot(stored.deliveryCost) }),
    deliveryDiscount: typeof stored.deliveryDiscount === 'string' ? stored.deliveryDiscount : serializeSnapshot(stored.deliveryDiscount).amount,
    ...(typeof stored.deliveryDiscount === 'string' ? {} : { deliveryDiscountMoney: serializeSnapshot(stored.deliveryDiscount) }),
    payableGross: typeof stored.payableGross === 'string' ? stored.payableGross : serializeSnapshot(stored.payableGross).amount,
    ...(typeof stored.payableGross === 'string' ? {} : { payableGrossMoney: serializeSnapshot(stored.payableGross) }),
    currencyCode: stored.currencyCode,
    appliedPromotionIds: [...stored.appliedPromotionIds],
    cartUpdatedAt: stored.cartUpdatedAt,
    evaluatedAt: stored.evaluatedAt,
  }
}

const INVALIDATION_REASONS = new Set<CheckoutSessionInvalidationReason>(['address_changed', 'cart_changed'])

function toInvalidationView(value: string | null | undefined): { reason: CheckoutSessionInvalidationReason } | null {
  if (!value || !INVALIDATION_REASONS.has(value as CheckoutSessionInvalidationReason)) return null
  return { reason: value as CheckoutSessionInvalidationReason }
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
  invalidation: { reason: CheckoutSessionInvalidationReason } | null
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
    shippingMethod: toShippingMethodView(session.shippingMethod),
    quotedTotals: toQuotedTotalsView(session.quotedTotals),
    paymentMethodCode: session.paymentMethodCode ?? null,
    purchaseOrderNumber: session.purchaseOrderNumber ?? null,
    requiredSteps: requiredSteps(),
    completedSteps: completedSteps(session),
    availableTransitions: availableTransitions(session),
    invalidation: toInvalidationView(session.invalidationReason),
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
