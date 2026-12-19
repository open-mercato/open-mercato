import { runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CHECKOUT_DELIVERY_RATE_CACHE_TTL_MS } from './constants'
import type { QuotedDeliveryOption } from './deliveryRateQuote'

const logger = createLogger('checkout')

export type DeliveryRateCacheScope = { tenantId: string; organizationId: string; sessionId: string }

export function buildDeliveryRateCacheKey(scope: DeliveryRateCacheScope, addressHash: string | null, cartHash: string): string {
  return `checkout:delivery-rates:${scope.tenantId}:${scope.organizationId}:${scope.sessionId}:${addressHash ?? 'none'}:${cartHash}`
}

export function buildDeliveryRateCacheTag(tenantId: string): string {
  return `checkout:delivery-rates:${tenantId}`
}

function resolveCache(container: SoftResolver, sessionId: string): CacheStrategy | null {
  try {
    return tryResolve<CacheStrategy>(container, 'cache') ?? null
  } catch (error) {
    reportTelemetryError(error, { module: 'checkout', code: 'checkout.delivery_cache_unavailable', attributes: { sessionId } })
    logger.warn('[internal] the cache service could not be resolved; delivery rates are recomputed', { err: error, sessionId })
    return null
  }
}

function isCachedOptionList(value: unknown): value is QuotedDeliveryOption[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => entry !== null && typeof entry === 'object' && typeof (entry as { cost?: unknown }).cost === 'string')
}

/**
 * §5.3: quotes are cached for five minutes per `(address hash, cart hash)` of one session. The
 * cache is best effort: a read or write failure is logged and the quote is recomputed, never
 * thrown. A refusal (`422 delivery_unavailable`) is thrown by `compute` and never cached.
 */
export async function getOrComputeDeliveryOptions(
  container: SoftResolver,
  scope: DeliveryRateCacheScope,
  addressHash: string | null,
  cartHash: string,
  compute: () => Promise<QuotedDeliveryOption[]>,
): Promise<QuotedDeliveryOption[]> {
  const cache = resolveCache(container, scope.sessionId)
  const key = buildDeliveryRateCacheKey(scope, addressHash, cartHash)

  if (cache) {
    try {
      const cached = await runWithCacheTenant(scope.tenantId, () => cache.get(key))
      if (isCachedOptionList(cached)) return cached
    } catch (error) {
      reportTelemetryError(error, { module: 'checkout', code: 'checkout.delivery_cache_read_failed', attributes: { sessionId: scope.sessionId } })
      logger.warn('[internal] the delivery rate cache read failed; recomputing', { err: error, sessionId: scope.sessionId })
    }
  }

  const options = await compute()

  if (cache) {
    try {
      await runWithCacheTenant(scope.tenantId, () =>
        cache.set(key, options, { ttl: CHECKOUT_DELIVERY_RATE_CACHE_TTL_MS, tags: [buildDeliveryRateCacheTag(scope.tenantId)] }),
      )
    } catch (error) {
      reportTelemetryError(error, { module: 'checkout', code: 'checkout.delivery_cache_write_failed', attributes: { sessionId: scope.sessionId } })
      logger.warn('[internal] the delivery rate cache write failed', { err: error, sessionId: scope.sessionId })
    }
  }

  return options
}
