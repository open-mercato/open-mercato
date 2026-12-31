import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  readEndpointRateLimitConfig,
  readRateLimitConfig,
  readRateLimitEnabled,
} from '@open-mercato/shared/lib/ratelimit/config'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('checkout').child({ component: 'custom-email-text-budget' })

export const CHECKOUT_CUSTOM_EMAIL_TEXT_BUDGET_DEFAULTS = {
  points: 20,
  duration: 86400,
  keyPrefix: 'checkout-custom-email-text',
} as const

type RateLimiterContainer = {
  resolve: <T = unknown>(name: string) => T
  hasRegistration?: (name: string) => boolean
}

function readGlobalRateLimitConfigSafe(tenantId: string): ReturnType<typeof readRateLimitConfig> | null {
  try {
    return readRateLimitConfig()
  } catch (error) {
    reportTelemetryError(error, {
      module: 'checkout',
      code: 'checkout.custom_email_text_budget_config_failed',
    })
    logger.warn('Checkout custom email text budget configuration is invalid; falling back to built-in email copy', {
      tenantId,
      err: error,
    })
    return null
  }
}

function resolveOptionalRateLimiter(
  container: RateLimiterContainer,
): { service: RateLimiterService | null; error?: unknown } {
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration('rateLimiterService')) {
    return { service: null }
  }
  try {
    return { service: container.resolve<RateLimiterService | undefined>('rateLimiterService') ?? null }
  } catch (error) {
    return { service: null, error }
  }
}

export async function consumeCustomEmailTextBudget(
  container: RateLimiterContainer,
  scope: { tenantId: string },
): Promise<boolean> {
  const tenantId = typeof scope.tenantId === 'string' ? scope.tenantId.trim() : ''
  if (!tenantId) {
    return false
  }

  if (!readRateLimitEnabled()) {
    return true
  }

  const budget = readEndpointRateLimitConfig(
    'CHECKOUT_CUSTOM_EMAIL_TEXT',
    CHECKOUT_CUSTOM_EMAIL_TEXT_BUDGET_DEFAULTS,
  )

  const resolved = resolveOptionalRateLimiter(container)
  const rateLimiter = resolved.service
  if (!rateLimiter) {
    if (resolved.error !== undefined) {
      reportTelemetryError(resolved.error, {
        module: 'checkout',
        code: 'checkout.custom_email_text_budget_resolve_failed',
      })
    }
    logger.warn('Checkout custom email text budget limiter is unavailable; falling back to built-in email copy', {
      tenantId,
      ...(resolved.error !== undefined ? { err: resolved.error } : {}),
    })
    return false
  }

  let requireShared = rateLimiter.sharedEnabled === true
  let globalEnabled = true
  if (!requireShared) {
    const globalConfig = readGlobalRateLimitConfigSafe(tenantId)
    if (!globalConfig) return false
    globalEnabled = globalConfig.enabled
    requireShared = !globalConfig.providerId && globalConfig.enabled && globalConfig.strategy === 'redis'
  }

  if (budget.points <= 0) {
    return !globalEnabled
  }

  try {
    const result = await rateLimiter.consume(tenantId, { ...budget, requireShared })
    if (result.degraded) {
      logger.warn('Checkout custom email text budget limiter is degraded; falling back to built-in email copy', {
        tenantId,
      })
      return false
    }
    return result.allowed
  } catch (error) {
    reportTelemetryError(error, {
      module: 'checkout',
      code: 'checkout.custom_email_text_budget_consume_failed',
    })
    logger.warn('Checkout custom email text budget check failed; falling back to built-in email copy', {
      tenantId,
      err: error,
    })
    return false
  }
}
