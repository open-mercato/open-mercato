import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'
import {
  defineEnterpriseRateLimitProviderRegistration,
  type EnterpriseRateLimitProviderRegistrationOptions,
} from '@open-mercato/enterprise-rate-limit-kit'

export const CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID = 'open-mercato/cloudflare-durable-objects' as const

export function cloudflareDurableObjectsRateLimitProviderRegistration(
  registration: EnterpriseRateLimitProviderRegistrationOptions,
): RateLimitProviderRegistration {
  return defineEnterpriseRateLimitProviderRegistration({
    id: CLOUDFLARE_DURABLE_OBJECTS_RATE_LIMIT_PROVIDER_ID,
    load: async (env) => {
      const { createCloudflareDurableObjectsRateLimitProvider } = await import('./provider')
      return createCloudflareDurableObjectsRateLimitProvider({ env })
    },
    settings: registration.settings,
    ...(registration.env !== undefined ? { env: registration.env } : {}),
  })
}
