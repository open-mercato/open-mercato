import { checkAuthRateLimit, resetAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'

export {
  customerLoginRateLimitConfig,
  customerLoginIpRateLimitConfig,
  customerSignupRateLimitConfig,
  customerSignupIpRateLimitConfig,
  customerPasswordResetRateLimitConfig,
  customerPasswordResetIpRateLimitConfig,
  customerPasswordResetRecipientRateLimitConfig,
  customerMagicLinkRateLimitConfig,
  customerMagicLinkIpRateLimitConfig,
  customerMagicLinkRecipientRateLimitConfig,
  customerInviteRateLimitConfig,
  customerInviteIpRateLimitConfig,
  domainResolveAllIpRateLimitConfig,
} from './rateLimitConfigs'

export { checkAuthRateLimit, resetAuthRateLimit }
