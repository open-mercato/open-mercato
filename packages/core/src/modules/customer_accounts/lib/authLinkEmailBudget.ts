import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { readEndpointRateLimitConfig, readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  resolveRateLimiterService,
  type RateLimiterContainer,
} from '@open-mercato/shared/lib/ratelimit/helpers'

export type CustomerAuthLinkEmailKind = 'password-reset' | 'magic-link'

export const customerPasswordResetEmailBudgetConfig = readEndpointRateLimitConfig(
  'CUSTOMER_PASSWORD_RESET_EMAIL_RECIPIENT',
  {
    points: 5,
    duration: 3600,
    keyPrefix: 'customer-password-reset-email-recipient',
  },
)

export const customerMagicLinkEmailBudgetConfig = readEndpointRateLimitConfig(
  'CUSTOMER_MAGIC_LINK_EMAIL_RECIPIENT',
  {
    points: 5,
    duration: 3600,
    keyPrefix: 'customer-magic-link-email-recipient',
  },
)

function shouldBypassAuthEmailBudgetInOptInIntegrationTest(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.NODE_ENV === 'production') return false
  if (!parseBooleanWithDefault(env.OM_INTEGRATION_TEST, false)) return false
  if (env.OM_TEST_MODE !== '1') return false
  return env.OM_TEST_AUTH_RATE_LIMIT_MODE === 'opt-in'
}

/**
 * Consume the per-tenant, per-recipient outbound email budget for portal password-reset
 * and magic-link workers, following the `startEmailBudget` defense-in-depth pattern.
 *
 * Returns `true` when delivery is allowed, `false` when the recipient budget is exhausted,
 * and throws when a required shared backing store or configured external provider is
 * degraded or unavailable.
 */
export async function consumeCustomerAuthLinkEmailBudget(
  container: RateLimiterContainer | null | undefined,
  kind: CustomerAuthLinkEmailKind,
  scope: { email: string; tenantId?: string | null },
): Promise<boolean> {
  if (shouldBypassAuthEmailBudgetInOptInIntegrationTest()) {
    return true
  }
  const rateLimiter = resolveRateLimiterService({ container: container ?? null })
  if (!rateLimiter) {
    const globalConfig = readRateLimitConfig()
    if (globalConfig.enabled && (globalConfig.strategy === 'redis' || Boolean(globalConfig.providerId))) {
      throw new Error(`[internal] Customer ${kind} email budget is unavailable`)
    }
    return true
  }
  let requireShared = rateLimiter.sharedEnabled === true
  if (!requireShared) {
    const globalConfig = readRateLimitConfig()
    requireShared = !globalConfig.providerId && globalConfig.enabled && globalConfig.strategy === 'redis'
  }
  const config = kind === 'password-reset'
    ? customerPasswordResetEmailBudgetConfig
    : customerMagicLinkEmailBudgetConfig
  const recipientHash = hashForLookup(scope.email)
  const budgetKey = scope.tenantId ? `${scope.tenantId}:${recipientHash}` : recipientHash
  const result = await rateLimiter.consume(budgetKey, {
    ...config,
    requireShared,
  })
  if (result.degraded) {
    throw new Error(`[internal] Customer ${kind} email budget is unavailable`)
  }
  return result.allowed
}
