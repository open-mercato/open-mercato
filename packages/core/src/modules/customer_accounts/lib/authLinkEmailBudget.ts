import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { readEndpointRateLimitConfig, readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  resolveRateLimiterService,
  shouldBypassRateLimitInTestMode,
  type RateLimiterContainer,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'

export type CustomerAuthLinkEmailKind = 'password-reset' | 'magic-link' | 'signup'

export class CustomerAuthLinkEmailBudgetUnavailableError extends Error {
  readonly kind: CustomerAuthLinkEmailKind

  constructor(kind: CustomerAuthLinkEmailKind) {
    super(`[internal] Customer ${kind} email budget is unavailable`)
    this.name = 'CustomerAuthLinkEmailBudgetUnavailableError'
    this.kind = kind
  }
}

export function isCustomerAuthLinkEmailBudgetUnavailableError(
  error: unknown,
): error is CustomerAuthLinkEmailBudgetUnavailableError {
  return error instanceof CustomerAuthLinkEmailBudgetUnavailableError
    || (error instanceof Error && error.name === 'CustomerAuthLinkEmailBudgetUnavailableError')
}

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

export const customerSignupEmailBudgetConfig = readEndpointRateLimitConfig(
  'CUSTOMER_SIGNUP_EMAIL_RECIPIENT',
  {
    points: 5,
    duration: 3600,
    keyPrefix: 'customer-signup-email-recipient',
  },
)

const customerAuthLinkEmailBudgetConfigs: Record<CustomerAuthLinkEmailKind, RateLimitConfig> = {
  'password-reset': customerPasswordResetEmailBudgetConfig,
  'magic-link': customerMagicLinkEmailBudgetConfig,
  signup: customerSignupEmailBudgetConfig,
}

function shouldBypassAuthEmailBudgetInOptInIntegrationTest(
  req?: Request,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (req) {
    return shouldBypassRateLimitInTestMode(req, env, 'OM_TEST_AUTH_RATE_LIMIT_MODE')
  }
  if (env.NODE_ENV === 'production') return false
  if (!parseBooleanWithDefault(env.OM_INTEGRATION_TEST, false)) return false
  if (env.OM_TEST_MODE !== '1') return false
  return env.OM_TEST_AUTH_RATE_LIMIT_MODE === 'opt-in'
}

/**
 * Consume the per-tenant, per-recipient outbound email budget for portal password-reset,
 * magic-link, and sign-up flows, following the `startEmailBudget` defense-in-depth pattern.
 *
 * Returns `true` when delivery is allowed, `false` when the recipient budget is exhausted,
 * and throws `CustomerAuthLinkEmailBudgetUnavailableError` when a required shared backing
 * store or configured external provider is degraded or unavailable.
 */
export async function consumeCustomerAuthLinkEmailBudget(
  container: RateLimiterContainer | null | undefined,
  kind: CustomerAuthLinkEmailKind,
  scope: { email: string; tenantId?: string | null; req?: Request },
): Promise<boolean> {
  if (shouldBypassAuthEmailBudgetInOptInIntegrationTest(scope.req)) {
    return true
  }
  const rateLimiter = resolveRateLimiterService({ container: container ?? null })
  if (!rateLimiter) {
    const globalConfig = readRateLimitConfig()
    if (globalConfig.enabled && (globalConfig.strategy === 'redis' || Boolean(globalConfig.providerId))) {
      throw new CustomerAuthLinkEmailBudgetUnavailableError(kind)
    }
    return true
  }
  let requireShared = rateLimiter.sharedEnabled === true
  if (!requireShared) {
    const globalConfig = readRateLimitConfig()
    requireShared = !globalConfig.providerId && globalConfig.enabled && globalConfig.strategy === 'redis'
  }
  const config = customerAuthLinkEmailBudgetConfigs[kind]
  const recipientHash = hashForLookup(scope.email)
  const budgetKey = scope.tenantId ? `${scope.tenantId}:${recipientHash}` : recipientHash
  const result = await rateLimiter.consume(budgetKey, {
    ...config,
    requireShared,
  })
  if (result.degraded) {
    throw new CustomerAuthLinkEmailBudgetUnavailableError(kind)
  }
  return result.allowed
}
