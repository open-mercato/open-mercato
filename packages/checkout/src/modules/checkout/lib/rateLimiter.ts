import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readEndpointRateLimitConfig, readRateLimitEnabled } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkRateLimit,
  getClientIp,
  RATE_LIMIT_FALLBACK_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('checkout')

type CheckoutQuotaResource = {
  id: string
  tenantId: string
  organizationId: string
}

function buildResourceQuotaKey(namespace: string, resource: CheckoutQuotaResource | null): string {
  if (!resource) return `${namespace}:${RATE_LIMIT_FALLBACK_KEY}`
  const digest = createHash('sha256')
    .update(JSON.stringify([resource.tenantId, resource.organizationId, resource.id]))
    .digest('hex')
  return `${namespace}:link:${digest}`
}

export function buildCheckoutRateLimitKey(
  req: Request,
  rateLimiter: RateLimiterService,
  namespace: string,
): string {
  const clientKey = getClientIp(req, rateLimiter.trustProxyDepth) ?? RATE_LIMIT_FALLBACK_KEY
  return `${namespace}:${clientKey}`
}

/**
 * `fail-closed` rejects with 503 when the limiter cannot decide, for endpoints where an
 * unenforced limit is worse than a rejected request. `fail-open` lets the request through
 * and only logs, for read-only endpoints.
 */
export type CheckoutRateLimitPosture = 'fail-open' | 'fail-closed'

type RateLimiterContainer = {
  resolve: (name: string) => unknown
  hasRegistration?: (name: string) => boolean
}

/**
 * `rateLimiterService` is registered conditionally — `getCachedRateLimiterService()` returns
 * null when the rate-limit configuration itself is invalid, and then the DI key never exists.
 * That is a deployment-time misconfiguration rather than a transient outage, so it is kept
 * distinct from a limiter that is registered but cannot decide.
 */
function resolveOptionalRateLimiter(container: RateLimiterContainer): RateLimiterService | null {
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration('rateLimiterService')) {
    return null
  }
  try {
    return (container.resolve('rateLimiterService') as RateLimiterService | undefined) ?? null
  } catch {
    return null
  }
}

async function resolveUnavailableMessage(): Promise<string> {
  const translations = await resolveTranslations().catch(() => null)
  return (
    translations?.translate?.(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
    ?? translations?.t?.(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
    ?? RATE_LIMIT_UNAVAILABLE_FALLBACK
  )
}

async function localizeUnavailable(
  response: NextResponse | null,
  unavailableMessage?: string,
): Promise<NextResponse | null> {
  if (response?.status !== 503) return response
  return NextResponse.json({ error: unavailableMessage ?? await resolveUnavailableMessage() }, { status: 503 })
}

/**
 * Run the checkout rate-limit guard for one request and return the response that should be
 * sent instead of handling it, or null to continue.
 *
 * Three outcomes are deliberately distinguished:
 * - the limiter is not configured at all → logged as a configuration error; a `fail-closed`
 *   route rejects with 503 (an unenforced limit on a resource-creating or payment route is
 *   worse than a rejected request), a `fail-open` read skips the check. Rate limiting disabled
 *   on purpose (`RATE_LIMIT_ENABLED=false`) is not treated as a misconfiguration and always
 *   skips the check, whatever the posture.
 * - the limiter is configured but could not decide (degraded, or the check threw) → 503 under
 *   `fail-closed`, a logged warning under `fail-open`
 * - the limiter decided the quota is exhausted → the 429 from `checkRateLimit`
 *
 * Every 503 carries `RATE_LIMIT_UNAVAILABLE_KEY` resolved for the request locale, falling back
 * to the English message when the translation lookup fails.
 */
export async function enforceCheckoutRateLimit(options: {
  req: Request
  container: RateLimiterContainer
  config: RateLimitConfig
  namespace: string
  errorMessage: string
  /** Localized 503 body message when `posture === 'fail-closed'`; resolves `RATE_LIMIT_UNAVAILABLE_KEY` when omitted. */
  unavailableMessage?: string
  posture: CheckoutRateLimitPosture
  checkoutSlug?: string
  resolveResource?: () => Promise<CheckoutQuotaResource | null>
  /** The bucket key itself, e.g. a per-session key; skips the IP, slug and resource keys. */
  keyOverride?: string
  /** The bucket key when no client IP is known and no resource resolves, instead of one shared fallback bucket. */
  noClientIpKey?: string
}): Promise<NextResponse | null> {
  const {
    req,
    container,
    config,
    namespace,
    errorMessage,
    unavailableMessage: rawUnavailableMessage,
    posture,
    checkoutSlug,
    resolveResource,
    keyOverride,
    noClientIpKey,
  } = options
  const unavailableMessage = rawUnavailableMessage?.trim() || undefined
  if (keyOverride !== undefined && checkoutSlug !== undefined) {
    throw new Error('[internal] enforceCheckoutRateLimit: keyOverride cannot be combined with checkoutSlug')
  }
  try {
    const rateLimiter = resolveOptionalRateLimiter(container)
    if (!rateLimiter) {
      if (posture === 'fail-closed' && readRateLimitEnabled()) {
        logger.error('Rate limiter service is not registered — check RATE_LIMIT_* configuration; rejecting fail-closed checkout request', {
          namespace,
          posture,
        })
        return NextResponse.json({ error: unavailableMessage ?? await resolveUnavailableMessage() }, { status: 503 })
      }
      logger.error('Rate limiter service is not registered — check RATE_LIMIT_* configuration; serving fail-open checkout request without rate limiting', {
        namespace,
        posture,
      })
      return null
    }
    const checkOptions = posture === 'fail-closed'
      ? { failClosed: true, ...(unavailableMessage ? { unavailableMessage } : {}) }
      : { failClosed: false }
    if (keyOverride !== undefined) {
      return localizeUnavailable(await checkRateLimit(rateLimiter, config, keyOverride, errorMessage, checkOptions), unavailableMessage)
    }
    const clientIp = getClientIp(req, rateLimiter.trustProxyDepth)
    if (checkoutSlug !== undefined) {
      if (clientIp) {
        const ipLimit = await checkRateLimit(rateLimiter, config, `${namespace}:ip:${clientIp}`, errorMessage, checkOptions)
        if (ipLimit) return localizeUnavailable(ipLimit, unavailableMessage)
      }
      const linkKey = resolveResource
        ? buildResourceQuotaKey(namespace, await resolveResource())
        : `${namespace}:link:${createHash('sha256').update(checkoutSlug).digest('hex')}`
      return localizeUnavailable(await checkRateLimit(rateLimiter, config, linkKey, errorMessage, checkOptions), unavailableMessage)
    }
    const resource = clientIp ? null : await resolveResource?.() ?? null
    const key = clientIp
      ? `${namespace}:${clientIp}`
      : !resource && noClientIpKey !== undefined
        ? noClientIpKey
        : buildResourceQuotaKey(namespace, resource)
    return localizeUnavailable(await checkRateLimit(rateLimiter, config, key, errorMessage, checkOptions), unavailableMessage)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'checkout', code: 'checkout.rate_limit_failed' })
    if (posture === 'fail-closed') {
      logger.error('Checkout rate limit check failed, rejecting request', { err: error, namespace })
      return NextResponse.json({ error: unavailableMessage ?? await resolveUnavailableMessage() }, { status: 503 })
    }
    logger.warn('Checkout rate limit check failed, allowing request', { err: error, namespace })
    return null
  }
}

export const checkoutPublicViewRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_PUBLIC_VIEW', {
  points: 60,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'checkout-public-view',
})

export const checkoutStatusRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_STATUS', {
  points: 120,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'checkout-status',
})

export const checkoutSubmitRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_SUBMIT', {
  points: 10,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'checkout-submit',
})

export const checkoutPasswordRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_PASSWORD', {
  points: 5,
  duration: 60,
  blockDuration: 120,
  keyPrefix: 'checkout-password',
})

export const checkoutSessionCreateRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_SESSION_CREATE', {
  points: 20,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'checkout-session-create',
})

export const checkoutSessionMutateSessionRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_SESSION_MUTATE_SESSION', {
  points: 60,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'checkout-session-mutate-session',
})

export const checkoutSessionMutateIpRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_SESSION_MUTATE_IP', {
  points: 120,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'checkout-session-mutate-ip',
})

export const checkoutSessionOtherGetRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_SESSION_OTHER_GET', {
  points: 120,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'checkout-session-other-get',
})

/** A per-session bucket key (§13): keyed by the token hash, never the token. */
export const checkoutDeliveryOptionsRateLimitConfig = readEndpointRateLimitConfig('CHECKOUT_DELIVERY_OPTIONS', {
  points: 30,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'checkout-delivery-options',
})

export function buildCheckoutSessionScopedRateLimitKey(namespace: string, tokenHash: string): string {
  return `${namespace}:session:${tokenHash}`
}

/** A per-cart bucket for session create when no client IP is known; keyed by the cart token's hash, never the token. */
export function buildCheckoutCartScopedRateLimitKey(namespace: string, cartToken: string): string {
  return `${namespace}:cart:${createHash('sha256').update(cartToken).digest('hex')}`
}

/** A per-link bucket for session create when no client IP is known; keyed by the slug's hash. */
export function buildCheckoutLinkScopedRateLimitKey(namespace: string, slug: string): string {
  return `${namespace}:link:${createHash('sha256').update(slug).digest('hex')}`
}
