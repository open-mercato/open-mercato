import type { PaymentGatewayPresentationRequest } from '@open-mercato/shared/modules/payment_gateways/types'
import type Stripe from 'stripe'
import { decimalToNumber, decimalToString, divideDecimals, roundDecimal, toDecimal } from '@open-mercato/shared/lib/decimal'
import { ISO_4217_MINOR_UNITS } from '@open-mercato/shared/lib/isoCurrencyMinorUnits'

// Stripe zero-decimal currencies (https://docs.stripe.com/currencies).
// UGX and ISK are intentionally omitted: Stripe requires two-decimal minor-unit
// representation (trailing `00`) for backward compatibility.
const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
])

// Stripe three-decimal currencies (https://docs.stripe.com/currencies).
const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD',
  'JOD',
  'KWD',
  'OMR',
  'TND',
])

// Currencies that ISO 4217 defines as zero-decimal but Stripe represents with factor 100.
const TWO_DECIMAL_OVERRIDE_CURRENCIES = new Set([
  'ISK',
  'UGX',
])

const SUPPORTED_CURRENCY_DECIMALS: ReadonlyMap<string, 0 | 2 | 3> = (() => {
  const map = new Map<string, 0 | 2 | 3>()
  for (const code of ZERO_DECIMAL_CURRENCIES) map.set(code, 0)
  for (const code of THREE_DECIMAL_CURRENCIES) map.set(code, 3)
  for (const code of TWO_DECIMAL_OVERRIDE_CURRENCIES) map.set(code, 2)
  for (const [code, minorUnits] of Object.entries(ISO_4217_MINOR_UNITS)) {
    if (minorUnits === 2 && !map.has(code)) {
      map.set(code, 2)
    }
  }
  return map
})()

export const STRIPE_SUPPORTED_CURRENCIES: readonly string[] = Object.freeze(
  Array.from(SUPPORTED_CURRENCY_DECIMALS.keys()).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
)

function resolveCurrencyDecimals(currencyCode: string): 0 | 2 | 3 {
  if (typeof currencyCode !== 'string') {
    throw new Error(`Unsupported Stripe currency: ${String(currencyCode)}`)
  }
  const normalized = currencyCode.trim().toUpperCase()
  const decimals = SUPPORTED_CURRENCY_DECIMALS.get(normalized)
  if (decimals === undefined) {
    const label = normalized.length > 0 ? normalized.slice(0, 16) : '<empty>'
    throw new Error(`Unsupported Stripe currency: ${label}`)
  }
  return decimals
}

function minorUnitFactor(decimals: 0 | 2 | 3): 1 | 100 | 1000 {
  if (decimals === 0) return 1
  if (decimals === 3) return 1000
  return 100
}

/** Stripe minor units (rounded half-up) for an amount given as a number or an exact decimal string. */
export function toCents(amount: number | string, currencyCode: string): number {
  const decimals = resolveCurrencyDecimals(currencyCode)
  return decimalToNumber(roundDecimal(toDecimal(amount).times(minorUnitFactor(decimals)), 0))
}

export function fromCents(amount: number, currencyCode: string): number {
  return decimalToNumber(fromCentsExact(amount, currencyCode))
}

/** Exact decimal string for a Stripe minor-unit amount. */
export function fromCentsExact(amount: number, currencyCode: string): string {
  const decimals = resolveCurrencyDecimals(currencyCode)
  return decimalToString(divideDecimals(amount, minorUnitFactor(decimals), decimals))
}

export function stripeIdempotencyOptions(idempotencyKey?: string): { idempotencyKey: string } | undefined {
  return idempotencyKey ? { idempotencyKey } : undefined
}

export async function resolveStripeRefundStatus(
  stripe: Pick<Stripe, 'charges'>,
  refund: Stripe.Refund,
  capturedAmount?: number,
): Promise<'pending' | 'partially_refunded' | 'refunded'> {
  if (refund.status !== 'succeeded') return 'pending'
  const chargeId = typeof refund.charge === 'string' ? refund.charge : refund.charge?.id
  if (chargeId) {
    const charge = await stripe.charges.retrieve(chargeId)
    return charge.amount_refunded < charge.amount ? 'partially_refunded' : 'refunded'
  }
  return capturedAmount !== undefined && refund.amount < capturedAmount
    ? 'partially_refunded'
    : 'refunded'
}

export function buildStripeMetadata(input: {
  paymentId: string
  tenantId: string
  organizationId: string
  orderId?: string
}): Record<string, string> {
  const meta: Record<string, string> = {
    paymentId: input.paymentId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  }
  if (input.orderId) {
    meta.orderId = input.orderId
  }
  return meta
}

const STRIPE_PAYMENT_METHOD_ORDER = new Set([
  'card',
  'apple_pay',
  'google_pay',
  'link',
])

export type StripePaymentElementSettings = {
  layout?: 'tabs' | 'accordion'
  paymentMethodOrder?: string[]
  billingDetails?: 'auto' | 'never' | 'if_required'
}

export function resolveStripeRendererKey(request?: PaymentGatewayPresentationRequest): string {
  return request?.rendererKey === 'stripe.payment_element'
    ? request.rendererKey
    : 'stripe.payment_element'
}

export function normalizeStripePaymentElementSettings(
  settings: Record<string, unknown> | null | undefined,
): StripePaymentElementSettings | undefined {
  if (!settings) return undefined

  const layout = settings.layout === 'tabs' || settings.layout === 'accordion'
    ? settings.layout
    : undefined
  const billingDetails = settings.billingDetails === 'auto'
    || settings.billingDetails === 'never'
    || settings.billingDetails === 'if_required'
    ? settings.billingDetails
    : undefined
  const paymentMethodOrder = Array.isArray(settings.paymentMethodOrder)
    ? settings.paymentMethodOrder.filter(
        (value): value is string => typeof value === 'string' && STRIPE_PAYMENT_METHOD_ORDER.has(value),
      )
    : []

  if (!layout && !billingDetails && paymentMethodOrder.length === 0) {
    return undefined
  }

  return {
    ...(layout ? { layout } : {}),
    ...(billingDetails ? { billingDetails } : {}),
    ...(paymentMethodOrder.length > 0 ? { paymentMethodOrder } : {}),
  }
}
