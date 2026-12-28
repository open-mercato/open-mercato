import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'
import {
  defineEnterpriseRateLimitProviderRegistration,
  type EnterpriseRateLimitProviderRegistrationOptions,
} from '@open-mercato/enterprise-rate-limit-kit'

export const AWS_ELASTICACHE_RATE_LIMIT_PROVIDER_ID = 'open-mercato/aws-elasticache' as const

/** Gated registration helper: never imports AWS SDK or ioredis while the Enterprise gate is closed. */
export function awsElastiCacheRateLimitProviderRegistration(
  registration: EnterpriseRateLimitProviderRegistrationOptions,
): RateLimitProviderRegistration {
  return defineEnterpriseRateLimitProviderRegistration({
    id: AWS_ELASTICACHE_RATE_LIMIT_PROVIDER_ID,
    load: async (env) => {
      const { createAwsElastiCacheRateLimitProvider } = await import('./provider')
      return createAwsElastiCacheRateLimitProvider({ env })
    },
    settings: registration.settings,
    ...(registration.env !== undefined ? { env: registration.env } : {}),
  })
}
