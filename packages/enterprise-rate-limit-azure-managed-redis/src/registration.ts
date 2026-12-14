import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'
import {
  defineEnterpriseRateLimitProviderRegistration,
  type EnterpriseRateLimitProviderRegistrationOptions,
} from '@open-mercato/enterprise-rate-limit-kit'

export const AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID = 'open-mercato/azure-managed-redis' as const

export function azureManagedRedisRateLimitProviderRegistration(
  registration: EnterpriseRateLimitProviderRegistrationOptions,
): RateLimitProviderRegistration {
  return defineEnterpriseRateLimitProviderRegistration({
    id: AZURE_MANAGED_REDIS_RATE_LIMIT_PROVIDER_ID,
    load: async (env) => {
      const { createAzureManagedRedisRateLimitProvider } = await import('./provider')
      return createAzureManagedRedisRateLimitProvider({ env })
    },
    settings: registration.settings,
    ...(registration.env !== undefined ? { env: registration.env } : {}),
  })
}
