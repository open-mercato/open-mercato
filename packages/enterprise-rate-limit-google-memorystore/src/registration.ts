import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'
import {
  defineEnterpriseRateLimitProviderRegistration,
  type EnterpriseRateLimitProviderRegistrationOptions,
} from '@open-mercato/enterprise-rate-limit-kit'

export const GOOGLE_MEMORYSTORE_RATE_LIMIT_PROVIDER_ID = 'open-mercato/google-memorystore' as const

export function googleMemorystoreRateLimitProviderRegistration(
  registration: EnterpriseRateLimitProviderRegistrationOptions,
): RateLimitProviderRegistration {
  return defineEnterpriseRateLimitProviderRegistration({
    id: GOOGLE_MEMORYSTORE_RATE_LIMIT_PROVIDER_ID,
    load: async (env) => {
      const { createGoogleMemorystoreRateLimitProvider } = await import('./provider')
      return createGoogleMemorystoreRateLimitProvider({ env })
    },
    settings: registration.settings,
    ...(registration.env !== undefined ? { env: registration.env } : {}),
  })
}
