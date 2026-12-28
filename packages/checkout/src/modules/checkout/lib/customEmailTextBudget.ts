import { createLogger } from '@open-mercato/shared/lib/logger'
import { readEndpointRateLimitConfig, readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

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
    getTelemetryRuntime()?.reportError(error, {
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

function resolveOptionalRateLimiter(container: RateLimiterContainer, tenantId: string): RateLimiterService | null {
  if (typeof container.hasRegistration === 'function' && !container.hasRegistration('rateLimiterService')) {
    return null
  }
  try {
    return container.resolve<RateLimiterService | undefined>('rateLimiterService') ?? null
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'checkout',
      code: 'checkout.custom_email_text_budget_resolve_failed',
    })
    logger.warn('Checkout custom email text budget limiter is not registered; falling back to built-in email copy', {
      tenantId,
      err: error,
    })
    return null
  }
}

export async function consumeCustomEmailTextBudget(
  container: RateLimiterContainer,
  scope: { tenantId: string },
): Promise<boolean> {
  const budget = readEndpointRateLimitConfig(
    'CHECKOUT_CUSTOM_EMAIL_TEXT',
    CHECKOUT_CUSTOM_EMAIL_TEXT_BUDGET_DEFAULTS,
  )

  const rateLimiter = resolveOptionalRateLimiter(container, scope.tenantId)
  if (!rateLimiter) {
    const globalConfig = readGlobalRateLimitConfigSafe(scope.tenantId)
    if (globalConfig && !globalConfig.enabled) return true
    logger.warn('Checkout custom email text budget limiter is unavailable; falling back to built-in email copy', {
      tenantId: scope.tenantId,
    })
    return false
  }

  let requireShared = rateLimiter.sharedEnabled === true
  let globalEnabled = true
  if (!requireShared) {
    const globalConfig = readGlobalRateLimitConfigSafe(scope.tenantId)
    if (!globalConfig) return false
    globalEnabled = globalConfig.enabled
    requireShared = !globalConfig.providerId && globalConfig.enabled && globalConfig.strategy === 'redis'
  }

  if (budget.points <= 0) {
    return !globalEnabled
  }

  try {
    const result = await rateLimiter.consume(scope.tenantId, { ...budget, requireShared })
    if (result.degraded) {
      logger.warn('Checkout custom email text budget limiter is degraded; falling back to built-in email copy', {
        tenantId: scope.tenantId,
      })
      return false
    }
    return result.allowed
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'checkout',
      code: 'checkout.custom_email_text_budget_consume_failed',
    })
    logger.warn('Checkout custom email text budget check failed; falling back to built-in email copy', {
      tenantId: scope.tenantId,
      err: error,
    })
    return false
  }
}
