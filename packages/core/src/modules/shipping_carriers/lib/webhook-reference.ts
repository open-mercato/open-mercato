import type { RateLimiterContainer } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  buildWebhookReferenceKey,
  markEstablishedWebhookReference,
  type WebhookReferenceCache,
} from '../../integrations/lib/untrusted-webhook-admission'

export function buildShippingWebhookReferenceKeys(
  providerKey: string,
  carrierShipmentId: string | null | undefined,
): string[] {
  if (typeof carrierShipmentId !== 'string') return []
  const trimmed = carrierShipmentId.trim()
  if (trimmed.length === 0) return []
  const keys = new Set<string>([buildWebhookReferenceKey(providerKey, [trimmed])])
  if (carrierShipmentId !== trimmed) {
    keys.add(buildWebhookReferenceKey(providerKey, [carrierShipmentId]))
  }
  return Array.from(keys)
}

export async function markShippingWebhookReferenceEstablished(
  providerKey: string,
  carrierShipmentId: string | null | undefined,
  options?: {
    container?: RateLimiterContainer | null
    cache?: WebhookReferenceCache | null
    extraScopeKeys?: ReadonlyArray<string>
  },
): Promise<void> {
  const keys = new Set(buildShippingWebhookReferenceKeys(providerKey, carrierShipmentId))
  for (const extraKey of options?.extraScopeKeys ?? []) {
    if (extraKey) keys.add(extraKey)
  }
  await Promise.all(
    Array.from(keys).map((scopeKey) =>
      markEstablishedWebhookReference('shipping_carriers', scopeKey, {
        container: options?.container,
        cache: options?.cache,
        telemetryModule: 'shipping_carriers',
        telemetryCode: 'shipping_carriers.webhook_rate_limit_failed',
      }),
    ),
  )
}
