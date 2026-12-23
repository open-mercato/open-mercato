import { createHash } from 'node:crypto'
import { readEndpointRateLimitConfig, readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  resolveRateLimiterService,
  type RateLimiterContainer,
} from '@open-mercato/shared/lib/ratelimit/helpers'

export const staffResetEmailBudgetConfig = readEndpointRateLimitConfig('RESET_EMAIL_RECIPIENT', {
  points: 5,
  duration: 3600,
  keyPrefix: 'auth-reset-email-recipient',
})

/**
 * Consume the per-recipient outbound email budget for staff password reset emails,
 * following the `startEmailBudget` defense-in-depth pattern.
 *
 * Returns `true` when delivery is allowed, `false` when the recipient budget is exhausted,
 * and throws when a required shared backing store is degraded or unavailable.
 */
export async function consumeStaffResetEmailBudget(
  container: RateLimiterContainer | null | undefined,
  scope: { email: string },
): Promise<boolean> {
  const rateLimiter = resolveRateLimiterService({ container: container ?? null })
  let requireShared = rateLimiter?.sharedEnabled === true
  if (!requireShared) {
    const globalConfig = readRateLimitConfig()
    requireShared = !globalConfig.providerId && globalConfig.enabled && globalConfig.strategy === 'redis'
  }
  if (!rateLimiter) {
    if (requireShared) {
      throw new Error('[internal] Staff password reset email budget is unavailable')
    }
    return true
  }
  const recipientHash = createHash('sha256').update(scope.email.trim().toLowerCase()).digest('hex')
  const result = await rateLimiter.consume(recipientHash, {
    ...staffResetEmailBudgetConfig,
    requireShared,
  })
  if (result.degraded) {
    throw new Error('[internal] Staff password reset email budget is unavailable')
  }
  return result.allowed
}
