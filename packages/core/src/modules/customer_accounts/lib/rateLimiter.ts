import { checkAuthRateLimit, resetAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'

export {
  customerLoginRateLimitConfig,
  customerLoginIpRateLimitConfig,
  customerSignupRateLimitConfig,
  customerSignupIpRateLimitConfig,
  customerPasswordResetRateLimitConfig,
  customerPasswordResetIpRateLimitConfig,
  customerMagicLinkRateLimitConfig,
  customerMagicLinkIpRateLimitConfig,
  customerInviteRateLimitConfig,
  customerInviteIpRateLimitConfig,
  domainResolveAllIpRateLimitConfig,
} from './rateLimitConfigs'

export { checkAuthRateLimit, resetAuthRateLimit }
