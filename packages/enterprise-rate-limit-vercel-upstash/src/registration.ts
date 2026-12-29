import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'
import {
  defineEnterpriseRateLimitProviderRegistration,
  type EnterpriseRateLimitProviderRegistrationOptions,
} from '@open-mercato/enterprise-rate-limit-kit'

export const VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID = 'open-mercato/vercel-upstash' as const

export function vercelUpstashRateLimitProviderRegistration(
  registration: EnterpriseRateLimitProviderRegistrationOptions,
): RateLimitProviderRegistration {
  return defineEnterpriseRateLimitProviderRegistration({
    id: VERCEL_UPSTASH_RATE_LIMIT_PROVIDER_ID,
    load: async (env) => {
      const { createVercelUpstashRateLimitProvider } = await import('./provider')
      return createVercelUpstashRateLimitProvider({ env })
    },
    settings: registration.settings,
    ...(registration.env !== undefined ? { env: registration.env } : {}),
  })
}
