import Stripe from 'stripe'
import type { VerifyWebhookInput, WebhookEvent } from '@open-mercato/shared/modules/payment_gateways/types'

export function readStripeSessionIdHint(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null

  const data = payload.data
  if (data && typeof data === 'object') {
    const nestedObject = (data as Record<string, unknown>).object
    if (nestedObject && typeof nestedObject === 'object') {
      const nestedId = (nestedObject as Record<string, unknown>).id
      if (typeof nestedId === 'string' && nestedId.trim().length > 0) return nestedId.trim()

      const nestedPaymentIntent = (nestedObject as Record<string, unknown>).payment_intent
      if (typeof nestedPaymentIntent === 'string' && nestedPaymentIntent.trim().length > 0) {
        return nestedPaymentIntent.trim()
      }
    }
  }

  const id = payload.id
  if (typeof id === 'string' && id.trim().length > 0) return id.trim()
  return null
}

function readHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const lower = name.toLowerCase()
  const value = headers[name] ?? headers[lower] ?? Object.entries(headers).find(([key]) => key.toLowerCase() === lower)?.[1]
  if (Array.isArray(value)) return value[0]
  return value
}

function resolveWebhookSecret(credentials: Record<string, unknown>): string | null {
  const secret = credentials.webhookSecret
  if (typeof secret === 'string' && secret.trim().length > 0) return secret.trim()
  return null
}

export async function verifyStripeWebhook(input: VerifyWebhookInput): Promise<WebhookEvent> {
  const webhookSecret = resolveWebhookSecret(input.credentials)
  if (!webhookSecret) {
    throw new Error('Missing Stripe webhook signing secret')
  }

  const signature = readHeader(input.headers, 'stripe-signature')
  if (!signature || signature.trim().length === 0) {
    throw new Error('Missing stripe-signature header')
  }

  const event = Stripe.webhooks.constructEvent(
    typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf-8'),
    signature,
    webhookSecret,
  )

  return {
    eventType: event.type,
    eventId: event.id,
    data: event.data.object as unknown as Record<string, unknown>,
    idempotencyKey: event.id,
    timestamp: new Date(event.created * 1000),
  }
}
