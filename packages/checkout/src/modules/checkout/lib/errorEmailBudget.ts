import { createHash } from 'node:crypto'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readEndpointRateLimitConfig, readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('checkout').child({ component: 'error-email-budget' })

function readErrorEmailBudgets() {
  return {
    recipient: readEndpointRateLimitConfig('CHECKOUT_ERROR_EMAIL_RECIPIENT', {
      points: 3,
      duration: 3600,
      keyPrefix: 'checkout-error-email-recipient',
    }),
    link: readEndpointRateLimitConfig('CHECKOUT_ERROR_EMAIL_LINK', {
      points: 100,
      duration: 3600,
      keyPrefix: 'checkout-error-email-link',
    }),
  }
}

export async function consumeErrorEmailBudget(
  container: { resolve: <T = unknown>(name: string) => T },
  scope: { email: string; linkId: string; tenantId: string; organizationId: string },
): Promise<boolean> {
  let rateLimiter: RateLimiterService
  try {
    rateLimiter = container.resolve<RateLimiterService>('rateLimiterService')
  } catch (error) {
    logger.warn('Checkout error email budget skipped: rateLimiterService unavailable', {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      linkId: scope.linkId,
    })
    reportTelemetryError(error, {
      module: 'checkout',
      code: 'checkout.error_email_budget_resolver_unavailable',
    })
    return true
  }

  const recipientHash = createHash('sha256').update(scope.email.trim().toLowerCase()).digest('hex')
  const scopeKey = `${scope.tenantId}:${scope.organizationId}`
  let requireShared = rateLimiter.sharedEnabled === true
  if (!requireShared) {
    try {
      const globalConfig = readRateLimitConfig()
      requireShared = !globalConfig.providerId && globalConfig.enabled && globalConfig.strategy === 'redis'
    } catch (error) {
      logger.warn('Checkout error email budget config read failed; allowing payment failure email', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        linkId: scope.linkId,
      })
      reportTelemetryError(error, {
        module: 'checkout',
        code: 'checkout.error_email_budget_config_failed',
      })
      return true
    }
  }

  const budgets = readErrorEmailBudgets()
  for (const [bucket, key, config] of [
    ['recipient', `${scopeKey}:${recipientHash}`, budgets.recipient],
    ['link', `${scopeKey}:${scope.linkId}`, budgets.link],
  ] as const) {
    let result: Awaited<ReturnType<RateLimiterService['consume']>>
    try {
      result = await rateLimiter.consume(key, { ...config, requireShared })
    } catch (error) {
      logger.warn('Checkout error email budget check failed; allowing payment failure email', {
        bucket,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        linkId: scope.linkId,
      })
      reportTelemetryError(error, {
        module: 'checkout',
        code: 'checkout.error_email_budget_consume_failed',
        attributes: { bucket },
      })
      return true
    }
    if (result.degraded) {
      logger.warn('Checkout error email budget degraded; allowing payment failure email', {
        bucket,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        linkId: scope.linkId,
      })
      return true
    }
    if (!result.allowed) return false
  }

  return true
}
