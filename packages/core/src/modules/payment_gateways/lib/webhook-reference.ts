import { z } from 'zod'
import type { RateLimiterContainer } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  buildWebhookReferenceKey,
  markEstablishedWebhookReference,
  type WebhookReferenceCache,
} from '../../integrations/lib/untrusted-webhook-admission'

const paymentIdHintSchema = z.guid()

export function normalizePaymentWebhookSessionIdHint(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function normalizePaymentWebhookPaymentIdHint(value: unknown): string | null {
  const parsed = paymentIdHintSchema.safeParse(value)
  return parsed.success ? parsed.data.toLowerCase() : null
}

export function buildPaymentWebhookReferenceKeys(
  providerKey: string,
  providerSessionId: string | null | undefined,
  paymentId: string | null | undefined,
): string[] {
  const sessionId = normalizePaymentWebhookSessionIdHint(providerSessionId)
  const normalizedPaymentId = normalizePaymentWebhookPaymentIdHint(paymentId)
  const keys = new Set<string>()
  if (sessionId) {
    keys.add(buildWebhookReferenceKey(providerKey, [sessionId, null]))
  }
  if (normalizedPaymentId) {
    keys.add(buildWebhookReferenceKey(providerKey, [null, normalizedPaymentId]))
  }
  if (sessionId && normalizedPaymentId) {
    keys.add(buildWebhookReferenceKey(providerKey, [sessionId, normalizedPaymentId]))
  }
  return Array.from(keys)
}

export async function markPaymentWebhookReferencesEstablished(
  providerKey: string,
  providerSessionId: string | null | undefined,
  paymentId: string | null | undefined,
  options?: {
    container?: RateLimiterContainer | null
    cache?: WebhookReferenceCache | null
    extraScopeKeys?: ReadonlyArray<string>
  },
): Promise<void> {
  const keys = new Set(buildPaymentWebhookReferenceKeys(providerKey, providerSessionId, paymentId))
  for (const extraKey of options?.extraScopeKeys ?? []) {
    if (extraKey) keys.add(extraKey)
  }
  await Promise.all(
    Array.from(keys).map((scopeKey) =>
      markEstablishedWebhookReference('payment_gateways', scopeKey, {
        container: options?.container,
        cache: options?.cache,
        telemetryModule: 'payment_gateways',
        telemetryCode: 'payment_gateways.webhook_rate_limit_failed',
      }),
    ),
  )
}
