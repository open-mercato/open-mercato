import Stripe from 'stripe'
import { fromCentsExact } from './shared'
import type { VerifyWebhookInput, WebhookEvent } from '@open-mercato/shared/modules/payment_gateways/types'

/**
<<<<<<< HEAD
=======
 * Explicit allow-list of non-PII, non-secret scalar fields kept from verified Stripe
 * webhook objects (`PaymentIntent`, `Charge`, `Refund`, `Dispute`).
 * Excludes buyer PII (`billing_details`, `receipt_email`, `shipping`, `customer_details`,
 * `customer`, `payment_method_details`, `metadata`, `description`) and secrets (`client_secret`).
 */
export const STRIPE_SAFE_WEBHOOK_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'object',
  'status',
  'payment_intent',
  'charge',
  'latest_charge',
  'currency',
  'amount',
  'amount_received',
  'amount_capturable',
  'amount_captured',
  'amount_refunded',
  'captured',
  'refunded',
  'capture_method',
  'cancellation_reason',
  'reason',
  'created',
  'livemode',
  'failure_code',
])

export function sanitizeStripeWebhookData(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!STRIPE_SAFE_WEBHOOK_FIELDS.has(key)) continue
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      result[key] = value
    }
  }
  const received = result.amount_received ?? result.amount_captured
  if (result.amount_received !== undefined && result.status === 'succeeded' && received !== result.amount && typeof result.currency !== 'string') {
    result.anomaly = 'settlement_mismatch'
  } else if (received !== undefined && typeof result.currency === 'string') {
    if (typeof received === 'number' && Number.isSafeInteger(received) && received >= 0) {
      result.amountReceived = fromCentsExact(received, result.currency)
    } else {
      result.anomaly = 'settlement_mismatch'
    }
  }
  return result
}

/**
>>>>>>> a1aec6dbbb (fix(finance): preserve posted amounts, payment settlement and warehouse reservations (#14395) (#14396))
 * Transactions are stored under the PaymentIntent id (`createSession` returns it as the session
 * id). Charge, Refund and Dispute objects carry their own id plus `payment_intent`, so the
 * reference wins over the object id; a PaymentIntent object has no such field and falls back to
 * its own id.
 */
export function readStripeSessionIdHint(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null

  const data = payload.data
  if (data && typeof data === 'object') {
    const nestedObject = (data as Record<string, unknown>).object
    if (nestedObject && typeof nestedObject === 'object') {
      const nestedPaymentIntent = (nestedObject as Record<string, unknown>).payment_intent
      if (typeof nestedPaymentIntent === 'string' && nestedPaymentIntent.trim().length > 0) {
        return nestedPaymentIntent.trim()
      }

      const nestedId = (nestedObject as Record<string, unknown>).id
      if (typeof nestedId === 'string' && nestedId.trim().length > 0) return nestedId.trim()
    }
  }

  const id = payload.id
  if (typeof id === 'string' && id.trim().length > 0) return id.trim()
  return null
}

export async function verifyStripeWebhook(input: VerifyWebhookInput): Promise<WebhookEvent> {
  const stripe = new Stripe(input.credentials.secretKey as string)

  const signature = input.headers['stripe-signature'] as string
  if (!signature) {
    throw new Error('Missing stripe-signature header')
  }

  const event = stripe.webhooks.constructEvent(
    typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf-8'),
    signature,
    input.credentials.webhookSecret as string,
  )

  return {
    eventType: event.type,
    eventId: event.id,
    data: event.data.object as unknown as Record<string, unknown>,
    idempotencyKey: event.id,
    timestamp: new Date(event.created * 1000),
    ...(typeof event.api_version === 'string' ? { apiVersion: event.api_version } : {}),
  }
}
